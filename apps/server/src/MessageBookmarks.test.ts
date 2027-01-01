import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Redacted from "effect/Redacted";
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
      const { proof } = first;
      assert.equal((yield* execute(phone, { type: "list", proof })).type, "locked");
      assert.equal(
        (yield* execute(phone, { type: "unlock", key: Redacted.make("invalid") })).type,
        "locked",
      );
      const block = "    private_code()\n    next()";
      const code = "~~~ts\n" + block + "\n~~~";
      const body = "first\n\n" + code + "\n\nsecond\n\n" + code;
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
      assert.deepEqual(yield* execute(phone, read), {
        type: "content",
        text: block,
        index: 2,
        kind: "code",
        version: source.version,
      });
      const [record] = yield* sql`SELECT * FROM message_bookmarks`;
      assert.isFalse(Object.values(record!).join(" ").includes("private_code"));
      const list = yield* execute(phone, { type: "list", proof: second.proof });
      if (list.type !== "list") return assert.fail("list failed");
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
      yield* sql`INSERT INTO message_bookmark_restrictions SELECT owner,project_id FROM message_bookmarks`;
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
      yield* sql`DELETE FROM message_bookmark_restrictions`;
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
