import {
  VerificationSpec,
  type VerificationApproveSpecInput,
  type VerificationApproveSpecResult,
  type VerificationError,
  type VerificationRevokeSpecInput,
  type VerificationRevokeSpecResult,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { approvalIdentity, approvalFailure } from "./VerificationCommandApprovals.ts";

const encodeSpec = Schema.encodeEffect(Schema.fromJsonString(VerificationSpec));

export class VerificationCommandApprovalWrites extends Context.Service<
  VerificationCommandApprovalWrites,
  {
    readonly approve: (
      input: VerificationApproveSpecInput,
    ) => Effect.Effect<VerificationApproveSpecResult, VerificationError>;
    readonly revoke: (
      input: VerificationRevokeSpecInput,
    ) => Effect.Effect<VerificationRevokeSpecResult, VerificationError>;
  }
>()("t3/verification/VerificationCommandApprovalWrites") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return VerificationCommandApprovalWrites.of({
    approve: Effect.fn("VerificationCommandApprovalWrites.approve")(function* (input) {
      const { frozenSpec, ...identity } = yield* approvalIdentity(input);
      const approvedAt = DateTime.formatIso(yield* DateTime.now);
      yield* sql`
        INSERT INTO verification_command_approvals (project_id, repo_identities_hash, digest_version, spec_hash, spec_json, approved_at)
        VALUES (${identity.projectId}, ${identity.repoIdentitiesHash}, ${identity.digestVersion}, ${identity.specHash}, ${yield* encodeSpec(frozenSpec).pipe(Effect.mapError(approvalFailure))}, ${approvedAt})
        ON CONFLICT(project_id, repo_identities_hash, digest_version, spec_hash) DO UPDATE SET
          spec_json = excluded.spec_json, approved_at = excluded.approved_at, revoked_at = NULL
      `.pipe(Effect.mapError(approvalFailure));
      return { ...identity, approvedAt };
    }),
    revoke: Effect.fn("VerificationCommandApprovalWrites.revoke")(function* ({
      projectId,
      repoIdentitiesHash,
      digestVersion,
      specHash,
    }) {
      const revokedAt = DateTime.formatIso(yield* DateTime.now);
      yield* sql`
        UPDATE verification_command_approvals SET revoked_at = ${revokedAt}
        WHERE project_id = ${projectId}
          AND repo_identities_hash = ${repoIdentitiesHash}
          AND digest_version = ${digestVersion}
          AND spec_hash = ${specHash}
          AND revoked_at IS NULL
      `.pipe(Effect.mapError(approvalFailure));
      return { revokedAt };
    }),
  });
});
export const layer = Layer.effect(VerificationCommandApprovalWrites, make);
