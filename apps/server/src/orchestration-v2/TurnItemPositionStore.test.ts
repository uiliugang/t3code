import { assert, it } from "@effect/vitest";
import { RunId, ThreadId, TurnItemId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";

const layerTest = TurnItemPositionStore.layer.pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

it.effect("reuses an item's position without attempting another allocation insert", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const positions = yield* TurnItemPositionStore.TurnItemPositionStoreV2;
    const input = {
      threadId: ThreadId.make("thread:position-reuse"),
      turnItemId: TurnItemId.make("item:streaming"),
      runId: null,
    };
    const first = yield* positions.allocate(input);
    assert.equal(first, 1);

    // BEFORE INSERT runs even when ON CONFLICT would discard the allocation.
    yield* sql`
      CREATE TEMP TRIGGER reject_redundant_position_insert
      BEFORE INSERT ON orchestration_v2_turn_item_positions
      WHEN EXISTS (
        SELECT 1 FROM orchestration_v2_turn_item_positions
        WHERE thread_id = NEW.thread_id AND turn_item_id = NEW.turn_item_id
      )
      BEGIN
        SELECT RAISE(ABORT, 'Existing item positions must be reused');
      END
    `;

    const next = yield* positions.allocate({
      ...input,
      turnItemId: TurnItemId.make("item:next"),
    });
    assert.equal(next, first + 1);
    assert.equal(yield* positions.allocate(input), first);
    assert.equal(
      yield* positions.allocate({
        ...input,
        runId: RunId.make("run:moved"),
        runOrdinal: 2,
      }),
      2_000_001,
    );
    assert.equal(
      yield* positions.allocate({ ...input, threadId: ThreadId.make("thread:other") }),
      1,
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("anchors a run-scoped receipt after the run's items instead of before Turn 1", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const positions = yield* TurnItemPositionStore.TurnItemPositionStoreV2;
    const threadId = ThreadId.make("thread:receipt-anchor");
    const runId = RunId.make("run:1");

    yield* sql`
      INSERT INTO orchestration_v2_projection_runs (
        run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at,
        completed_at, payload_json
      ) VALUES (
        ${runId}, ${threadId}, 1, 'codex', NULL, 'completed', '2026-03-29T00:00:00.000Z',
        '2026-03-29T00:00:10.000Z', '{}'
      )
    `;

    const turnItemOrdinal = yield* positions.allocate({
      threadId,
      turnItemId: TurnItemId.make("item:turn-1"),
      runId,
    });
    assert.equal(turnItemOrdinal, 1_000_001);

    // A run-less receipt claims the reserved pre-Turn-1 range and leads the timeline.
    const runlessReceipt = yield* positions.allocate({
      threadId: ThreadId.make("thread:receipt-runless"),
      turnItemId: TurnItemId.make("turn-item:bot-mention:msg:no-runs"),
      runId: null,
    });
    assert.equal(runlessReceipt, 1);

    const receiptOrdinal = yield* positions.allocate({
      threadId,
      turnItemId: TurnItemId.make("turn-item:bot-mention:msg:1"),
      runId,
    });
    assert.isAbove(receiptOrdinal, turnItemOrdinal);

    const nextRunOrdinal = yield* positions.allocate({
      threadId,
      turnItemId: TurnItemId.make("item:turn-2"),
      runId: RunId.make("run:2"),
      runOrdinal: 2,
    });
    assert.isAbove(nextRunOrdinal, receiptOrdinal);
  }).pipe(Effect.provide(layerTest)),
);
