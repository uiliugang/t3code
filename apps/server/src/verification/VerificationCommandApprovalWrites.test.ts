import { expect, it } from "@effect/vitest";
import { DEFAULT_VERIFICATION_BUDGET, ProjectId, type VerificationSpec } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import migration from "../persistence/Migrations/230_VerificationRuns.ts";
import * as Reads from "./VerificationCommandApprovals.ts";
import * as Writes from "./VerificationCommandApprovalWrites.ts";

const host = () =>
  Layer.merge(Reads.layer, Writes.layer).pipe(
    Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
  );

it.effect("approves only the normalized command and repository mapping until revoked", () =>
  Effect.gen(function* () {
    yield* migration;
    const reads = yield* Reads.VerificationCommandApprovals;
    const writes = yield* Writes.VerificationCommandApprovalWrites;
    const projectId = ProjectId.make("app");
    const api = { repoKey: "api", repoIdentity: { kind: "remote", canonicalId: "A" } } as const;
    const web = { repoKey: "web", repoIdentity: { kind: "remote", canonicalId: "B" } } as const;
    const check = {
      id: "test",
      repoKey: "api",
      name: "Test",
      command: "vp test",
      timeoutSeconds: 10,
    };
    const spec: VerificationSpec = {
      digestVersion: 1,
      repositories: [api, web],
      checks: [check],
      protectedPaths: [],
      protectBaselineTests: true,
      baselineTestPresetVersion: 1,
      requireChanges: true,
      budget: DEFAULT_VERIFICATION_BUDGET,
    };
    const approved = (changes: Partial<VerificationSpec> = {}) =>
      reads.isApproved({ projectId, spec: { ...spec, ...changes } });
    expect(yield* approved()).toBe(false);
    const identity = yield* writes.approve({ projectId, spec });
    yield* Effect.gen(function* () {
      yield* migration;
      const otherReads = yield* Reads.VerificationCommandApprovals;
      const otherWrites = yield* Writes.VerificationCommandApprovalWrites;
      expect(yield* otherReads.listApprovedForProject(projectId)).toEqual([]);
      expect(yield* otherReads.isApproved({ projectId, spec })).toBe(false);
      yield* otherWrites.approve({ projectId, spec });
      yield* otherWrites.revoke(identity);
      expect(yield* otherReads.isApproved({ projectId, spec })).toBe(false);
      expect(yield* approved()).toBe(true);
    }).pipe(Effect.provide(Layer.fresh(host())));
    expect(
      yield* approved({ checks: [{ ...check, name: "Renamed" }], repositories: [web, api] }),
    ).toBe(true);
    expect(
      yield* approved({
        repositories: [
          { ...api, repoIdentity: web.repoIdentity },
          { ...web, repoIdentity: api.repoIdentity },
        ],
      }),
    ).toBe(false);
    expect(yield* approved({ checks: [{ ...check, command: "vp build" }] })).toBe(false);
    expect(yield* reads.isApproved({ projectId: ProjectId.make("other"), spec })).toBe(false);
    yield* writes.revoke({ ...identity, repoIdentitiesHash: "0".repeat(64) });
    expect(yield* approved()).toBe(true);
    yield* writes.revoke(identity);
    expect(yield* approved()).toBe(false);
    expect(yield* reads.listApprovedForProject(projectId)).toEqual([]);
    yield* writes.approve({ projectId, spec });
    expect(yield* approved()).toBe(true);
    expect((yield* reads.listApprovedForProject(projectId)).map((row) => row.specHash)).toEqual([
      identity.specHash,
    ]);
  }).pipe(Effect.provide(host())),
);
