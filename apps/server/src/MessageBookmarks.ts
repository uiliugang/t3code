import {
  AuthAccessWriteScope,
  AuthOrchestrationReadScope,
  type AuthSessionId,
  type MessageBookmark,
  type MessageBookmarkInput,
  type MessageBookmarkResult,
  MessageBookmarkError,
  type MessageId,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import { bookmarkBlocks } from "@t3tools/shared/bookmarkBlocks";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Synchronous fingerprints keep block resolution inside the projection read transaction.
import * as NodeCrypto from "node:crypto";
import * as SessionStore from "./auth/SessionStore.ts";
import * as AuthSessions from "./persistence/AuthSessions.ts";

const encodeVersions = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const digest = (value: string) => NodeCrypto.createHash("sha256").update(value).digest("hex");
const secret = () => NodeCrypto.randomBytes(32).toString("base64url");
const unavailable = { type: "unavailable" } as const;
const locked = { type: "locked" } as const;
type Row = Pick<
  MessageBookmark,
  "id" | "revision" | "title" | "note" | "tags" | "kind" | "createdAt"
> & {
  projectId: ProjectId;
  threadId: ThreadId;
  messageId: MessageId;
  project: string;
  thread: string;
  digest: string;
  occurrence: number;
  copies: number;
  body: string | null;
};

function resolve(row: Row, withCitationHash = false) {
  if (!row.body) return null;
  if (row.kind === "message") return { text: row.body, index: 0, citationStart: 0 };
  const matches = bookmarkBlocks(row.body, withCitationHash).filter(
    (block) => block.kind === row.kind && digest(block.text) === row.digest,
  );
  // If one identical block disappears, the survivor cannot prove which occurrence it was.
  return matches.length === row.copies ? (matches[row.occurrence] ?? null) : null;
}

export class MessageBookmarks extends Context.Service<
  MessageBookmarks,
  {
    readonly execute: (
      session: AuthSessionId,
      input: MessageBookmarkInput,
    ) => Effect.Effect<MessageBookmarkResult, MessageBookmarkError>;
  }
>()("t3/MessageBookmarks") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const sessions = yield* SessionStore.SessionStore;
  const grants = yield* AuthSessions.AuthSessionRepository;

  const run = Effect.fnUntraced(function* (session: AuthSessionId, input: MessageBookmarkInput) {
    if (!(yield* sessions.isSessionActive(session))) {
      yield* sql`DELETE FROM message_bookmark_logins WHERE session = ${session}`;
      return locked;
    }
    if (input.type === "setProjectAccess") {
      const grant = yield* grants.getById({ sessionId: session });
      if (
        Option.isNone(grant) ||
        !grant.value.scopes.includes(AuthAccessWriteScope) ||
        !grant.value.scopes.includes(AuthOrchestrationReadScope)
      )
        return unavailable;
      const { ownerId, projectId } = input;
      const [target] = yield* sql`SELECT 1 FROM message_bookmark_owners o
        JOIN projection_projects p ON p.project_id = ${projectId}
        WHERE o.owner = ${ownerId} AND p.deleted_at IS NULL`;
      if (!target) return unavailable;
      if (input.readable) {
        yield* sql`DELETE FROM message_bookmark_restrictions
          WHERE owner = ${ownerId} AND project_id = ${projectId}`;
      } else {
        yield* sql`INSERT INTO message_bookmark_restrictions (owner, project_id)
          VALUES (${ownerId}, ${projectId}) ON CONFLICT DO NOTHING`;
      }
      return { type: "ok" } as const;
    }
    if (input.type === "register") {
      const key = secret();
      yield* sql`INSERT INTO message_bookmark_owners VALUES (${digest(key)})`;
      return { type: "registered", key: Redacted.make(key) } as const;
    }
    if (input.type === "unlock") {
      const proof = secret();
      const [login] = yield* sql<{ owner: string }>`
        INSERT INTO message_bookmark_logins (proof, session, owner)
        SELECT ${digest(proof)}, ${session}, owner FROM message_bookmark_owners
        WHERE owner = ${digest(Redacted.value(input.key))} RETURNING owner
      `;
      return login
        ? ({ type: "unlocked", proof: Redacted.make(proof), ownerId: login.owner } as const)
        : locked;
    }
    const proof = digest(Redacted.value(input.proof));
    const [login] = yield* sql<{ owner: string }>`
      SELECT owner FROM message_bookmark_logins WHERE session = ${session} AND proof = ${proof}
    `;
    if (!login) return locked;
    const { owner } = login;
    if (input.type === "lock") {
      yield* sql`DELETE FROM message_bookmark_logins WHERE session = ${session} AND owner = ${owner}`;
      return locked;
    }
    if (input.type === "remove" || input.type === "edit") {
      const match = sql`WHERE owner = ${owner} AND id = ${input.id} AND revision = ${input.revision}`;
      const changed =
        input.type === "remove"
          ? yield* sql`DELETE FROM message_bookmarks ${match} RETURNING 1`
          : yield* sql`UPDATE message_bookmarks SET revision = revision + 1,
            title = ${input.title}, note = ${input.note}, tags = ${input.tags} ${match} RETURNING 1`;
      if (changed.length) return { type: "ok" } as const;
      const exists =
        yield* sql`SELECT 1 FROM message_bookmarks WHERE owner = ${owner} AND id = ${input.id}`;
      return exists.length ? ({ type: "conflict" } as const) : ({ type: "removed" } as const);
    }
    const readable = sql`m.streaming = 0 AND m.role IN ('user','assistant')
      AND t.deleted_at IS NULL AND p.deleted_at IS NULL AND p.project_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM message_bookmark_restrictions r
        WHERE r.owner = ${owner} AND r.project_id = p.project_id)`;
    if (input.type === "inspect" || input.type === "create" || input.type === "verify") {
      const [source] = yield* sql<{ projectId: ProjectId; body: string }>`
        SELECT p.project_id AS projectId, json_extract(m.payload_json, '$.text') AS body
        FROM orchestration_v2_projection_messages m
        JOIN orchestration_v2_projection_threads t ON t.thread_id = m.thread_id
        JOIN projection_projects p ON p.project_id = t.project_id
        WHERE m.thread_id = ${input.threadId} AND m.message_id = ${input.messageId} AND ${readable}
      `;
      if (!source?.body?.trim()) return unavailable;
      const version = digest(source.body);
      if (input.type === "inspect")
        return { type: "content", text: source.body, version, kind: "message", index: 0 } as const;
      if (version !== input.version) return unavailable;
      if (input.type === "verify") return { type: "ok" } as const;
      let fingerprint = "";
      let occurrence = 0;
      let copies = 1;
      if (input.kind !== "message") {
        const blocks = bookmarkBlocks(source.body).filter((block) => block.kind === input.kind);
        const block = blocks.find((candidate) => candidate.index === input.index);
        if (!block) return unavailable;
        const matching = blocks.filter((candidate) => candidate.text === block.text);
        fingerprint = digest(block.text);
        occurrence = matching.indexOf(block);
        copies = matching.length;
      }
      const created = yield* Clock.currentTimeMillis;
      const [saved] = yield* sql<{ id: string }>`
        INSERT INTO message_bookmarks
          (id, owner, project_id, thread_id, message_id, kind, digest, occurrence, copies, created, title, note, tags)
        VALUES (${NodeCrypto.randomUUID()}, ${owner}, ${source.projectId}, ${input.threadId},
          ${input.messageId}, ${input.kind}, ${fingerprint}, ${occurrence}, ${copies},
          ${created}, ${input.title}, ${input.note}, ${input.tags})
        ON CONFLICT(owner, project_id, thread_id, message_id, kind, digest, occurrence, copies)
        DO UPDATE SET id = message_bookmarks.id RETURNING id
      `;
      return { type: "saved", id: saved!.id } as const;
    }
    const from = sql`
      FROM message_bookmarks b
      LEFT JOIN orchestration_v2_projection_messages m ON m.message_id = b.message_id AND m.thread_id = b.thread_id
      LEFT JOIN orchestration_v2_projection_threads t ON t.thread_id = m.thread_id AND t.project_id = b.project_id
      LEFT JOIN projection_projects p ON p.project_id = t.project_id
      WHERE b.owner = ${owner} ${input.type === "read" ? sql`AND b.id = ${input.id}` : sql``}
      ORDER BY b.created DESC, b.rowid DESC
    `;
    let cursor = "";
    if (input.type === "list") {
      const versions = yield* sql<{
        id: string;
        revision: number;
        readable: number;
        updatedAt: string | null;
        project: string | null;
        thread: string | null;
      }>`
        SELECT b.id, b.revision, (${readable}) AS readable,
          m.updated_at AS updatedAt, p.title AS project, t.title AS thread ${from}
      `;
      // Restricted sources must not influence the cursor: it is returned to the client.
      cursor = digest(
        yield* encodeVersions(
          versions.map((version) =>
            version.readable ? version : { id: version.id, revision: version.revision },
          ),
        ),
      );
      if (input.cursor === cursor) return { type: "unchanged" } as const;
    }
    const rows = yield* sql<Row>`
      SELECT b.id, b.revision, b.title, b.note, b.tags, b.kind, b.created AS createdAt,
        b.project_id AS projectId, b.thread_id AS threadId, b.message_id AS messageId,
        p.title AS project, t.title AS thread, b.digest, b.occurrence, b.copies,
        CASE WHEN ${readable} THEN json_extract(m.payload_json, '$.text') END AS body
      ${from}
    `;
    if (input.type === "read") {
      const row = rows[0];
      if (!row?.body) return unavailable;
      const block = resolve(row, row.kind === "code");
      return block
        ? ({
            type: "content",
            version: digest(row.body),
            kind: row.kind,
            index: block.index,
            text: block.text,
            citationStart: block.citationStart,
            ...("bookmarkTextHash" in block && block.bookmarkTextHash
              ? { bookmarkTextHash: block.bookmarkTextHash }
              : {}),
          } as const)
        : unavailable;
    }
    const items = rows.map((row): MessageBookmark => {
      const block = resolve(row);
      const {
        id,
        revision,
        title,
        note,
        tags,
        kind,
        createdAt,
        project,
        thread,
        projectId,
        threadId,
        messageId,
      } = row;
      return {
        id,
        revision,
        title,
        note,
        tags,
        kind,
        createdAt,
        index: block?.index ?? 0,
        lost: Boolean(row.body && !block),
        source:
          block && row.body
            ? { project, thread, projectId, threadId, messageId, version: digest(row.body) }
            : null,
      };
    });
    return { type: "list", ownerId: owner, items, cursor } as const;
  });
  const execute = Effect.fn("MessageBookmarks.execute")(function* (
    session: AuthSessionId,
    input: MessageBookmarkInput,
  ) {
    return yield* sql.withTransaction(run(session, input)).pipe(
      Effect.tapError((cause) => Effect.logDebug("Bookmark operation failed", cause._tag)),
      Effect.mapError(() => new MessageBookmarkError({})),
    );
  });
  return MessageBookmarks.of({ execute });
});
export const layer = Layer.effect(MessageBookmarks, make).pipe(Layer.provide(AuthSessions.layer));
