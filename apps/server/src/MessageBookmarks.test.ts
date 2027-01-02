import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  AuthAccessWriteScope,
  AuthOrchestrationReadScope,
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
  WS_METHODS,
  WsRpcGroup,
} from "@t3tools/contracts";
import { findAssistantCitationText } from "@t3tools/shared/assistantCitations";
import { bookmarkPassage } from "@t3tools/shared/bookmarkBlocks";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Redacted from "effect/Redacted";
import * as RpcTest from "effect/rpc/RpcTest";
import * as RpcAuthorization from "./auth/RpcAuthorization.ts";
import * as SessionStore from "./auth/SessionStore.ts";
import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import * as ServerConfig from "./config.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import * as SqlitePersistence from "./persistence/Sqlite.ts";
import * as MessageBookmarks from "./MessageBookmarks.ts";

const services = MessageBookmarks.layer.pipe(
  Layer.provideMerge(SessionStore.layer),
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(
    Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(EnvironmentId.make("bookmarks")),
    }),
  ),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-bookmarks-" })),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

it.effect(
  "verifies the owner on every device, never snapshots code, and preserves private notes after access loss",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sessions = yield* SessionStore.SessionStore;
      const { execute } = yield* MessageBookmarks.MessageBookmarks;
      const session = (yield* sessions.issue({ subject: "one-time-token" })).sessionId;
      const phone = (yield* sessions.issue({ subject: "one-time-token" })).sessionId;
      const key = yield* execute(session, { type: "register" });
      assert.isTrue(key.type === "registered");
      if (key.type !== "registered") return;
      const first = yield* execute(session, { type: "unlock", key: key.key });
      const second = yield* execute(phone, { type: "unlock", key: key.key });
      if (first.type !== "unlocked" || second.type !== "unlocked")
        return assert.fail("unlock failed");
      const { proof, ownerId } = first;
      if (!ownerId) return assert.fail("missing bookmark owner");
      assert.equal(second.ownerId, ownerId);
      assert.equal((yield* execute(phone, { type: "list", proof })).type, "locked");
      assert.equal(
        (yield* execute(phone, { type: "unlock", key: Redacted.make("invalid") })).type,
        "locked",
      );
      const block = "    private_code()\n    next()";
      const code = "~~~ts\n" + block + "\n~~~";
      const firstParagraph = "long introduction ".repeat(200).trim();
      const before = firstParagraph + "\n\n" + code + "\n\nsecond\n\n";
      const body = before + code + "\n\nlast";
      yield* sql`INSERT INTO projection_projects(project_id,title,workspace_root,scripts_json,created_at,updated_at)
    VALUES ('p','Private','/project','[]','0','0')`;
      yield* sql`INSERT INTO orchestration_v2_projection_threads(thread_id,project_id,title,default_provider,provider_instance_id,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
    VALUES ('t','p','Thread','test','test','test','test','0','0','{}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_messages(message_id,thread_id,role,streaming,created_at,updated_at,payload_json)
    VALUES ('m','t','assistant',0,'0','0',json_object('text',${body}))`;
      const target = { threadId: ThreadId.make("t"), messageId: MessageId.make("m") };
      const source = yield* execute(session, { type: "inspect", proof, ...target });
      if (source.type !== "content") return assert.fail("missing message");
      const create = {
        type: "create",
        ...target,
        version: source.version,
        proof,
        kind: "code",
        index: 2,
        title: "",
        note: "note",
        tags: "",
      } as const;
      const saved = yield* execute(session, create);
      if (saved.type !== "saved") return assert.fail("save failed");
      const id = saved.id;
      assert.deepEqual(
        yield* execute(phone, { ...create, proof: second.proof, note: "retry" }),
        saved,
      );
      const read = { type: "read", id, proof: second.proof } as const;
      const citation = yield* execute(phone, read);
      if (citation.type !== "content" || !citation.bookmarkTextHash)
        return assert.fail("missing bookmark text hash");
      const start = firstParagraph.length + " private_code() next() second".length;
      const end = start + " private_code() next()".length;
      assert.deepEqual(
        findAssistantCitationText([firstParagraph, block, "second", block, "last"].join("\n"), {
          start,
          end,
          text: citation.text,
          prefix: "",
          suffix: "",
          bookmarkTextHash: citation.bookmarkTextHash,
        }),
        { start, end },
      );
      assert.deepEqual(citation, {
        type: "content",
        text: block,
        citationStart: start,
        bookmarkTextHash: citation.bookmarkTextHash,
        index: 2,
        kind: "code",
        version: source.version,
      });
      const position = { kind: "code", index: 2, version: source.version } as const;
      assert.deepEqual(bookmarkPassage(body, position), {
        before,
        selected: code,
        after: "\n\nlast",
      });
      assert.equal(bookmarkPassage(before, position), null);
      const [record] = yield* sql`SELECT * FROM message_bookmarks`;
      assert.isFalse(Object.values(record!).join(" ").includes("private_code"));
      const list = yield* execute(phone, { type: "list", proof: second.proof });
      if (list.type !== "list") return assert.fail("list failed");
      assert.equal(list.ownerId, ownerId);
      assert.equal(list.items.length, 1);
      assert.equal(list.items[0]?.note, "note");
      assert.equal(list.items[0]?.source?.project, "Private");
      assert.equal(
        (yield* execute(session, { type: "list", proof, cursor: list.cursor })).type,
        "unchanged",
      );
      const other = yield* execute(phone, { type: "register" });
      if (other.type !== "registered") return assert.fail("register failed");
      const foreign = yield* execute(phone, { type: "unlock", key: other.key });
      if (foreign.type !== "unlocked") return assert.fail("unlock failed");
      assert.equal((yield* execute(phone, { ...read, proof: foreign.proof })).type, "unavailable");
      assert.equal(
        (yield* execute(phone, { type: "remove", id, revision: 1, proof: foreign.proof })).type,
        "removed",
      );
      const access = {
        type: "setProjectAccess",
        ownerId,
        projectId: ProjectId.make("p"),
        readable: false,
      } as const;
      const group = WsRpcGroup.omit(
        ...[...WsRpcGroup.requests.keys()].filter(
          (
            tag,
          ): tag is Exclude<
            keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES,
            typeof WS_METHODS.messageBookmarks
          > => tag !== WS_METHODS.messageBookmarks,
        ),
      );
      const manager = yield* sessions.issue({
        scopes: [AuthOrchestrationReadScope, AuthAccessWriteScope],
      });
      const handler = group.toLayerHandler(WS_METHODS.messageBookmarks, (input) =>
        execute(manager.sessionId, input),
      );
      const reader = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(Layer.merge(handler, RpcAuthorization.layer([AuthOrchestrationReadScope]))),
      );
      const rejected = yield* reader[WS_METHODS.messageBookmarks](access).pipe(Effect.flip);
      assert.equal(rejected._tag, "EnvironmentAuthorizationError");
      const admin = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(Layer.merge(handler, RpcAuthorization.layer(manager.scopes))),
      );
      const manage = admin[WS_METHODS.messageBookmarks];
      assert.equal((yield* manage(access)).type, "ok");
      assert.equal((yield* manage(access)).type, "ok");
      const narrow = yield* sessions.issue({ scopes: [AuthOrchestrationReadScope] });
      assert.equal(
        (yield* execute(narrow.sessionId, { ...access, readable: true })).type,
        "unavailable",
      );
      assert.equal((yield* execute(session, create)).type, "unavailable");
      assert.equal(
        (yield* execute(phone, { type: "inspect", ...target, proof: foreign.proof })).type,
        "content",
      );
      yield* sql`INSERT INTO projection_projects(project_id,title,workspace_root,scripts_json,created_at,updated_at)
        VALUES ('q','Other','/other','[]','0','0')`;
      yield* sql`INSERT INTO orchestration_v2_projection_threads(thread_id,project_id,title,default_provider,provider_instance_id,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
        VALUES ('u','q','Other','test','test','test','test','0','0','{}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_messages(message_id,thread_id,role,streaming,created_at,updated_at,payload_json)
        VALUES ('n','u','assistant',0,'0','0',json_object('text',${body}))`;
      assert.equal(
        (yield* execute(session, {
          type: "inspect",
          threadId: ThreadId.make("u"),
          messageId: MessageId.make("n"),
          proof,
        })).type,
        "content",
      );
      const denied = yield* execute(session, { type: "list", proof, cursor: list.cursor });
      if (denied.type !== "list") return assert.fail("access change ignored");
      assert.isNull(denied.items[0]?.source);
      assert.equal((yield* execute(phone, read)).type, "unavailable");
      const edit = {
        type: "edit",
        proof,
        id,
        title: "",
        note: "changed",
        tags: "",
        revision: 1,
      } as const;
      assert.equal((yield* execute(session, edit)).type, "ok");
      assert.equal((yield* execute(phone, { ...edit, proof: second.proof })).type, "conflict");
      assert.equal((yield* manage({ ...access, readable: true })).type, "ok");
      assert.equal((yield* execute(phone, read)).type, "content");
      const whole = yield* execute(session, { ...create, kind: "message", index: 0 });
      if (whole.type !== "saved") return assert.fail("whole message missing");
      const paragraph = yield* execute(session, { ...create, kind: "paragraph", index: 2 });
      if (paragraph.type !== "saved") return assert.fail("second paragraph missing");
      assert.deepEqual(yield* execute(phone, { ...read, id: paragraph.id }), {
        type: "content",
        kind: "paragraph",
        index: 2,
        version: source.version,
        text: "second",
        citationStart: firstParagraph.length + " private_code() next() ".length,
      });
      yield* sql`UPDATE orchestration_v2_projection_messages SET payload_json=json_object('text',${code}),updated_at='1'`;
      assert.equal((yield* execute(phone, read)).type, "unavailable");
      const current = yield* execute(phone, { ...read, id: whole.id });
      if (current.type !== "content") return assert.fail("whole message lost");
      assert.equal(current.text, code);
      assert.equal(
        (yield* execute(phone, {
          type: "verify",
          proof: second.proof,
          ...target,
          version: source.version,
        })).type,
        "unavailable",
      );
      yield* sql`DELETE FROM orchestration_v2_projection_messages`;
      const missing = yield* execute(session, { type: "list", proof });
      if (missing.type !== "list") return assert.fail("missing list");
      assert.equal(missing.items.find((item) => item.id === id)?.note, "changed");
      assert.isNull(missing.items[0]?.source);
      assert.equal(
        (yield* execute(session, { type: "remove", id, proof, revision: 2 })).type,
        "ok",
      );
      assert.equal((yield* execute(phone, { ...edit, proof: second.proof })).type, "removed");
      yield* sessions.revoke(session);
      assert.equal((yield* execute(session, { type: "list", proof })).type, "locked");
    }).pipe(Effect.provide(services)),
);

it.effect(
  "refreshes source titles, hides restricted names from cursors, and revokes a session's own proofs",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sessions = yield* SessionStore.SessionStore;
      const { execute } = yield* MessageBookmarks.MessageBookmarks;
      const web = (yield* sessions.issue({ subject: "one-time-token" })).sessionId;
      const phone = (yield* sessions.issue({ subject: "one-time-token" })).sessionId;
      const key = yield* execute(web, { type: "register" });
      if (key.type !== "registered") return assert.fail("register failed");
      const webLogin = yield* execute(web, { type: "unlock", key: key.key });
      const phoneLogin = yield* execute(phone, { type: "unlock", key: key.key });
      if (webLogin.type !== "unlocked" || phoneLogin.type !== "unlocked")
        return assert.fail("unlock failed");
      const proof = webLogin.proof;
      const phoneProof = phoneLogin.proof;
      const body = "alpha\n\n~~~ts\none()\n~~~";
      yield* sql`INSERT INTO projection_projects(project_id,title,workspace_root,scripts_json,created_at,updated_at)
    VALUES ('p','Alpha','/project','[]','0','0')`;
      yield* sql`INSERT INTO orchestration_v2_projection_threads(thread_id,project_id,title,default_provider,provider_instance_id,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
    VALUES ('t','p','T1','test','test','test','test','0','0','{}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_messages(message_id,thread_id,role,streaming,created_at,updated_at,payload_json)
    VALUES ('m','t','assistant',0,'0','0',json_object('text',${body}))`;
      const target = { threadId: ThreadId.make("t"), messageId: MessageId.make("m") };
      const source = yield* execute(web, { type: "inspect", proof, ...target });
      if (source.type !== "content") return assert.fail("missing source");
      const saved = yield* execute(web, {
        type: "create",
        proof,
        ...target,
        version: source.version,
        kind: "message",
        index: 0,
        title: "发布核对",
        note: "上线前核对超时",
        tags: "值班",
      });
      if (saved.type !== "saved") return assert.fail("save failed");

      const initial = yield* execute(web, { type: "list", proof });
      if (initial.type !== "list") return assert.fail("initial list failed");
      assert.equal(initial.items[0]?.source?.project, "Alpha");
      assert.equal(
        (yield* execute(web, { type: "list", proof, cursor: initial.cursor })).type,
        "unchanged",
      );
      yield* sql`UPDATE projection_projects SET title = 'Beta' WHERE project_id = 'p'`;
      const renamedProject = yield* execute(web, { type: "list", proof, cursor: initial.cursor });
      if (renamedProject.type !== "list") return assert.fail("project rename ignored");
      assert.equal(renamedProject.items[0]?.source?.project, "Beta");
      yield* sql`UPDATE orchestration_v2_projection_threads SET title = 'T2' WHERE thread_id = 't'`;
      const renamedThread = yield* execute(web, {
        type: "list",
        proof,
        cursor: renamedProject.cursor,
      });
      if (renamedThread.type !== "list") return assert.fail("thread rename ignored");
      assert.equal(renamedThread.items[0]?.source?.thread, "T2");

      if (!webLogin.ownerId) return assert.fail("missing bookmark owner");
      const access = {
        type: "setProjectAccess",
        ownerId: webLogin.ownerId,
        projectId: ProjectId.make("p"),
        readable: false,
      } as const;
      assert.equal((yield* execute(web, access)).type, "ok");
      const restricted = yield* execute(web, {
        type: "list",
        proof,
        cursor: renamedThread.cursor,
      });
      if (restricted.type !== "list") return assert.fail("revocation ignored");
      assert.isNull(restricted.items[0]?.source);
      assert.equal(restricted.items[0]?.title, "发布核对");
      assert.equal(
        (yield* execute(web, { type: "read", proof, id: saved.id })).type,
        "unavailable",
      );
      assert.equal(
        (yield* execute(web, { type: "inspect", proof, ...target })).type,
        "unavailable",
      );
      assert.equal(
        (yield* execute(web, { type: "verify", proof, ...target, version: source.version })).type,
        "unavailable",
      );
      yield* sql`UPDATE projection_projects SET title = 'HiddenProject' WHERE project_id = 'p'`;
      yield* sql`UPDATE orchestration_v2_projection_threads SET title = 'HiddenThread' WHERE thread_id = 't'`;
      yield* sql`UPDATE orchestration_v2_projection_messages SET payload_json=json_object('text','hidden change'),updated_at='9' WHERE message_id='m'`;
      assert.equal(
        (yield* execute(web, { type: "list", proof, cursor: restricted.cursor })).type,
        "unchanged",
      );

      const edited = yield* execute(web, {
        type: "edit",
        proof,
        id: saved.id,
        revision: 1,
        title: "回滚检查",
        note: "上线前核对超时",
        tags: "值班",
      });
      assert.equal(edited.type, "ok");
      const editedList = yield* execute(web, { type: "list", proof, cursor: restricted.cursor });
      if (editedList.type !== "list") return assert.fail("title edit ignored");
      assert.equal(editedList.items[0]?.title, "回滚检查");
      assert.isNull(editedList.items[0]?.source);

      assert.equal((yield* execute(web, { ...access, readable: true })).type, "ok");
      const restored = yield* execute(web, { type: "list", proof, cursor: editedList.cursor });
      if (restored.type !== "list") return assert.fail("restored access ignored");
      assert.equal(restored.items[0]?.source?.project, "HiddenProject");
      assert.equal(restored.items[0]?.source?.thread, "HiddenThread");
      const read = yield* execute(web, { type: "read", proof, id: saved.id });
      if (read.type !== "content") return assert.fail("restored read failed");
      assert.equal(read.text, "hidden change");

      const extra = yield* execute(phone, { type: "unlock", key: key.key });
      if (extra.type !== "unlocked") return assert.fail("re-unlock failed");
      const otherKey = yield* execute(phone, { type: "register" });
      if (otherKey.type !== "registered") return assert.fail("register second owner failed");
      const foreign = yield* execute(phone, { type: "unlock", key: otherKey.key });
      if (foreign.type !== "unlocked") return assert.fail("second unlock failed");
      assert.equal((yield* execute(phone, { type: "lock", proof: phoneProof })).type, "locked");
      assert.equal((yield* execute(phone, { type: "list", proof: phoneProof })).type, "locked");
      assert.equal((yield* execute(phone, { type: "list", proof: extra.proof })).type, "locked");
      assert.equal((yield* execute(phone, { type: "list", proof: foreign.proof })).type, "list");
      assert.equal((yield* execute(web, { type: "list", proof })).type, "list");

      const expiring = yield* execute(phone, { type: "unlock", key: key.key });
      if (expiring.type !== "unlocked") return assert.fail("unlock before revocation failed");
      yield* sessions.revoke(phone);
      assert.equal((yield* execute(phone, { type: "list", proof: expiring.proof })).type, "locked");
      const [remaining] = yield* sql<{
        count: number;
      }>`SELECT COUNT(*) AS count FROM message_bookmark_logins WHERE session = ${phone}`;
      assert.equal(Number(remaining?.count), 0);
    }).pipe(Effect.provide(services)),
);
