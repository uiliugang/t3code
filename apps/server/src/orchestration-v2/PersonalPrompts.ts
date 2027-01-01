import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type AuthSessionId,
  type MessageId,
  type OrchestrationV2Command,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ThreadLaunchInput,
  PersonalPromptError,
  type PersonalPromptRead,
  type PersonalPromptResult,
  type PersonalPromptRow,
  type PersonalPromptWrite,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
} from "@t3tools/contracts";
import { derive } from "@t3tools/provider-core/server/IdAllocator";
import { collectAssistantCitations } from "@t3tools/shared/assistantCitations";
import { upgradeLegacyContextMessage } from "@t3tools/shared/composerContextLegacy";
import {
  collectComposerContextReferences,
  isAttachmentOnlyBootstrapPrompt,
} from "@t3tools/shared/composerContextReferences";
import { collectComposerInlineTokens } from "@t3tools/shared/composerInlineTokens";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { hasThreadLinks, replaceThreadLinks } from "@t3tools/shared/threadLinks";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import type { AuthenticatedSession } from "../auth/EnvironmentAuth.ts";

// Only the authenticated UI transport supplies this context, never guest, MCP or agent dispatch.
interface PromptAuthor {
  sessionId: AuthSessionId;
  commandId: string;
  messageId: MessageId | undefined;
  text: string;
}
export const Author = Context.Reference<PromptAuthor | undefined>("t3/personal-prompts/Author", {
  defaultValue: () => undefined,
});

export function author(
  session: AuthenticatedSession,
  input: OrchestrationV2Command | OrchestrationV2ThreadLaunchInput,
): PromptAuthor | undefined {
  // An outbox can drain under a different login. The echoed id only rules sends out;
  // the authenticated socket and its live server-side grant determine ownership.
  if (!("composerSessionId" in input) || input.composerSessionId !== session.sessionId) return;
  const base = { sessionId: session.sessionId, commandId: input.commandId };
  if (!("type" in input)) {
    if (
      !input.initialMessage ||
      (input.creationSource && !["web", "mobile"].includes(input.creationSource))
    )
      return;
    return { ...base, messageId: input.initialMessage.messageId, text: input.initialMessage.text };
  }
  if (input.type === "queued-run.edit") return { ...base, messageId: undefined, text: input.text };
  if (
    input.type !== "message.dispatch" ||
    input.guestMessageId ||
    input.notification ||
    input.senderThreadId ||
    input.linkedSender ||
    input.scheduledTaskId ||
    input.idleCompaction ||
    input.delegatedCompletion ||
    input.sourcePlanRef ||
    input.restartContinuationOfRunId ||
    input.usageLimitContinuationOfRunId ||
    input.manualContinuationOfRunId ||
    input.steerFollowUpOfRunId ||
    input.createdBy !== "user" ||
    !["web", "mobile"].includes(input.creationSource)
  )
    return;
  return { ...base, messageId: input.messageId, text: input.text };
}

// An ordinary pairing identifies only its session. A device key, a session label or the
// current environment owner cannot establish account continuity across logins.
const ownerOf = (sql: SqlClient.SqlClient, sessionId: AuthSessionId) => sql`
  SELECT CASE
    WHEN subject IN ('cloud-connect', 'connect-noise-v1', 'one-time-token')
      AND proof_key_thumbprint IS NOT NULL AND connect_account IS NOT NULL
      THEN 'account:' || connect_account
    WHEN subject IN ('desktop-bootstrap','one-time-token','administrative-bootstrap')
      THEN 'session:' || session_id
  END AS owner
  FROM auth_sessions
  WHERE session_id = ${sessionId} AND revoked_at IS NULL AND expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now')
    AND EXISTS (SELECT 1 FROM json_each(scopes) WHERE value = ${AuthOrchestrationReadScope})
`;

function reusableBody(source: string) {
  if (/[\\/]secrets[\\/]files[\\/]|<invoked_skill\b/i.test(source)) return "";
  const text = upgradeLegacyContextMessage(source).text;
  const ranges = [
    ...collectComposerContextReferences(text),
    ...collectAssistantCitations(text),
    ...collectComposerInlineTokens(`${text} `).filter((token) => token.type === "mention"),
  ].sort((a, b) => a.start - b.start);
  let cursor = 0;
  let body = "";
  for (const range of ranges) {
    if (range.start >= cursor) body += text.slice(cursor, range.start);
    cursor = Math.max(cursor, range.end);
    if (text[cursor] === " ") cursor++;
    else if (body.endsWith(" ")) body = body.slice(0, -1);
  }
  body = replaceThreadLinks(body + text.slice(cursor), () => "");
  if (body !== text) body = body.trimEnd();
  if (
    !body.trim() ||
    isAttachmentOnlyBootstrapPrompt(body.trim()) ||
    body.startsWith("PLEASE IMPLEMENT THIS PLAN:\n") ||
    hasThreadLinks(body) ||
    /t3-(?:context|citation|thread):|(?:t3-[a-z-]+|file|attachment|sandbox):\/\/|<(?:terminal_context|element_context|preview_annotation|assistant_citations|t3_context|review_comment)\b/i.test(
      body,
    )
  )
    return "";
  return body;
}

export const makeRecorder = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const crypto = yield* Digest.Digest;
  return Effect.fn("PersonalPrompts.record")(function* (
    sender: PromptAuthor,
    message: OrchestrationV2ConversationMessage,
  ) {
    if (
      message.role !== "user" ||
      message.createdBy !== "user" ||
      !["web", "mobile"].includes(message.creationSource) ||
      message.scheduledTaskId ||
      message.context?.guest ||
      message.senderThreadId ||
      message.linkedSender ||
      message.notification ||
      message.idleCompaction ||
      message.delegatedCompletion ||
      message.workflowScript ||
      (sender.messageId !== undefined && sender.messageId !== message.id) ||
      message.text !== sender.text ||
      message.text.length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS
    )
      return;
    const original = message.text.replace(/^Ultrathink:\n/, "");
    const body = reusableBody(original);
    if (!body) return;
    const digest = yield* crypto.digestHex(
      Digest.sha256,
      new TextEncoder().encode(body.replace(/\r\n?/g, "\n")),
    );
    const omitted =
      body !== original || message.attachments.length > 0 || !!message.context?.records.length;
    yield* sql`INSERT INTO personal_prompts (message_id, thread_id, item_id, owner, digest, body, omitted)
    SELECT ${message.id}, ${message.threadId}, ${derive.userTurnItem({ messageId: message.id })},
      owner, ${digest}, ${body}, ${omitted ? 1 : 0}
    FROM (${ownerOf(sql, sender.sessionId)}) WHERE owner IS NOT NULL
    ON CONFLICT(message_id) DO NOTHING`;
  });
});

const empty: PersonalPromptResult = { rows: [], more: false, body: null, unavailable: false };
const unavailable = { ...empty, unavailable: true };
const pageSize = 40;

export class PersonalPrompts extends Context.Service<
  PersonalPrompts,
  {
    readonly access: (
      session: AuthenticatedSession,
      input: PersonalPromptRead | PersonalPromptWrite,
    ) => Effect.Effect<PersonalPromptResult, PersonalPromptError>;
  }
>()("t3/orchestration-v2/PersonalPrompts") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const access = Effect.fn("PersonalPrompts.access")(
    function* (session: AuthenticatedSession, input: PersonalPromptRead | PersonalPromptWrite) {
      if (
        session.sessionId !== input.sessionId ||
        !session.scopes.includes(AuthOrchestrationReadScope)
      )
        return unavailable;
      if ("change" in input && !session.scopes.includes(AuthOrchestrationOperateScope))
        return unavailable;
      const [identity] = yield* sql<{
        owner: string | null;
      }>`SELECT owner FROM (${ownerOf(sql, session.sessionId)})`;
      const owner = identity?.owner;
      if (!owner) return unavailable;
      // The read scope is environment-wide. The live projections, not a stale shell or
      // the favorite copy, determine whether the source is still readable.
      const eligible = sql`
      FROM personal_prompts p
      JOIN orchestration_v2_projection_threads threads ON threads.thread_id = p.thread_id
      JOIN projection_projects projects ON projects.project_id = threads.project_id
      JOIN orchestration_v2_projection_messages m ON m.message_id = p.message_id AND m.thread_id = p.thread_id
      JOIN orchestration_v2_projection_runs r ON r.run_id = m.run_id AND r.thread_id = p.thread_id
      JOIN orchestration_v2_projection_turn_items i ON i.turn_item_id = p.item_id AND i.run_id = m.run_id
        AND i.thread_id = p.thread_id
      LEFT JOIN personal_prompt_favorites f ON f.owner = p.owner AND f.digest = p.digest
      WHERE p.owner = ${owner} AND p.delivered_at IS NOT NULL AND projects.deleted_at IS NULL
        AND threads.deleted_at IS NULL
        AND json_extract(threads.payload_json, '$.handoff.state') IS NOT 'departed'
        AND m.role = 'user' AND i.type = 'user_message' AND i.status = 'completed'
        AND json_extract(i.payload_json, '$.messageId') = p.message_id
        AND r.status NOT IN ('rolled_back','cancelled','preparing','queued')
        AND EXISTS (
          SELECT 1 FROM orchestration_v2_projection_provider_turns pt
          WHERE pt.run_attempt_id = json_extract(r.payload_json, '$.activeAttemptId')
            AND pt.thread_id = p.thread_id AND json_extract(pt.payload_json, '$.promptDropped') IS NOT 1
        )
        AND json_extract(m.payload_json, '$.createdBy') = 'user'
        AND json_extract(m.payload_json, '$.creationSource') IN ('web','mobile')
        AND json_extract(m.payload_json, '$.context.guest') IS NULL
        AND json_extract(m.payload_json, '$.scheduledTaskId') IS NULL
        AND json_extract(m.payload_json, '$.senderThreadId') IS NULL
        AND json_extract(m.payload_json, '$.linkedSender') IS NULL
        AND json_extract(m.payload_json, '$.notification') IS NULL
    `;
      // A newer send may win the history row, but only the original source grants
      // access to the edited copy. Never substitute the latest row for that source.
      const readableFavorite = sql`${eligible} AND f.source_id = p.message_id`;
      const request = "request" in input ? input.request : { ...input, type: "write" as const };
      if (request.type === "search") {
        const { favorites, query, projectId, offset } = request;
        const text = favorites ? sql`f.body` : sql`p.body`;
        const rows = yield* sql<
          Omit<PersonalPromptRow, "omitted" | "favorite"> & { omitted: number; favorite: number }
        >`
        WITH hits AS (
          SELECT p.message_id AS messageId, threads.project_id AS projectId, projects.title AS project, p.digest, p.omitted,
            ${favorites ? sql`f.revision` : sql`NULL`} AS revision,
            ${favorites ? sql`f.used_at` : sql`p.delivered_at`} AS time,
            ${favorites ? sql`f.name` : sql`''`} AS name,
            substr(${text},max(1,instr(lower(${text}),lower(${query}))-12),180) AS snippet,
            row_number() OVER (PARTITION BY p.digest ORDER BY p.delivered_at DESC,p.rowid DESC) AS position
          ${favorites ? readableFavorite : eligible}
          ${projectId === null ? sql`` : sql`AND threads.project_id = ${projectId}`}
          AND (instr(lower(${text}), lower(${query})) > 0
            ${favorites ? sql`OR instr(lower(f.name),lower(${query})) > 0` : sql``})
        )
        SELECT messageId,projectId,project,digest,omitted,revision,time,name,snippet,
          ${
            favorites
              ? sql`1`
              : sql`EXISTS (
            SELECT 1 ${readableFavorite} AND p.digest = hits.digest
          )`
          } AS favorite
        FROM hits
        WHERE position = 1 ORDER BY time DESC, messageId DESC LIMIT ${pageSize + 1} OFFSET ${offset}`;
        return {
          ...empty,
          more: rows.length > pageSize,
          rows: rows.slice(0, pageSize).map((row) => ({
            ...row,
            omitted: !!row.omitted,
            favorite: !!row.favorite,
          })),
        };
      }
      const { digest, messageId, revision } = request;
      const [source] = yield* sql<{
        body: string;
        name: string;
        revision: string | null;
      }>`SELECT ${revision === null ? sql`p.body, '' AS name, NULL AS revision` : sql`f.body, f.name, f.revision`}
      ${revision === null ? eligible : readableFavorite}
      AND p.message_id = ${messageId} AND p.digest = ${digest} AND threads.project_id = ${request.projectId}`;
      if (!source) return unavailable;
      if (source.revision !== revision) {
        if (
          (request.type === "write" && request.change.type !== "edit") ||
          source.revision === null
        )
          return unavailable;
        return {
          ...empty,
          conflict: { revision: source.revision, name: source.name, body: source.body },
        };
      }
      if (request.type !== "write") return { ...empty, body: source.body };
      const { change } = request;
      const now = DateTime.formatIso(yield* DateTime.now);
      const target = sql`owner = ${owner} AND digest = ${digest} AND source_id = ${messageId} AND revision = ${revision}`;
      if (change.type === "insert") {
        if (revision !== null)
          yield* sql`UPDATE personal_prompt_favorites SET used_at = ${now} WHERE ${target}`;
        return { ...empty, body: source.body };
      }
      if (change.type === "add" && revision === null) {
        // Re-favoriting a still-readable prompt is idempotent. A revoked copy
        // cannot be relinked: start fresh from the newly authorized text.
        yield* sql`INSERT INTO personal_prompt_favorites(owner,digest,source_id,name,body,revision,used_at)
        VALUES (${owner},${digest},${messageId},'',${source.body},${yield* random.uuidV4()},${now})
        ON CONFLICT(owner,digest) DO UPDATE SET
          source_id = excluded.source_id, name = excluded.name, body = excluded.body,
          revision = excluded.revision, used_at = excluded.used_at
        WHERE NOT EXISTS (SELECT 1 ${readableFavorite} AND p.digest = ${digest})`;
      } else if (change.type === "remove" && revision !== null) {
        yield* sql`DELETE FROM personal_prompt_favorites WHERE ${target}`;
      } else if (change.type === "edit" && revision !== null) {
        if (
          !change.body.trim() ||
          reusableBody(change.body) !== change.body ||
          (change.name.trim() && reusableBody(change.name) !== change.name)
        )
          return yield* new PersonalPromptError({});
        yield* sql`UPDATE personal_prompt_favorites SET name = ${change.name}, body = ${change.body},
        revision = ${yield* random.uuidV4()} WHERE ${target}`;
      } else return unavailable;
      return empty;
    },
    (effect, _session, input) => {
      const operation = sql.withTransaction(effect);
      return ("request" in input ? operation.pipe(NodeSqliteClient.readOnly) : operation).pipe(
        // Database errors may carry bound private text. Only expose the reason category.
        Effect.mapError((cause) =>
          cause._tag === "PersonalPromptError"
            ? cause
            : new PersonalPromptError({ cause: cause.reason._tag }),
        ),
      );
    },
  );
  return PersonalPrompts.of({ access });
});

export const layer = Layer.effect(PersonalPrompts, make);
