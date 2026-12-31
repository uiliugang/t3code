import {
  type ProjectId,
  VerificationApprovedSpec,
  type VerificationApproveSpecInput,
  VerificationError,
  VerificationSpec,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { computeRepoIdentitiesHash, computeSpecHash, normalizeVerificationSpec } from "./hash.ts";

export const isVerificationError = Schema.is(VerificationError);
const ApprovedRow = Schema.Struct({
  projectId: VerificationApprovedSpec.fields.projectId,
  repoIdentitiesHash: VerificationApprovedSpec.fields.repoIdentitiesHash,
  digestVersion: VerificationApprovedSpec.fields.digestVersion,
  specHash: VerificationApprovedSpec.fields.specHash,
  spec: Schema.fromJsonString(VerificationSpec),
  approvedAt: VerificationApprovedSpec.fields.approvedAt,
}).pipe(
  Schema.encodeKeys({
    projectId: "project_id",
    repoIdentitiesHash: "repo_identities_hash",
    digestVersion: "digest_version",
    specHash: "spec_hash",
    spec: "spec_json",
    approvedAt: "approved_at",
  }),
);
const decodeApprovedRow = Schema.decodeUnknownEffect(ApprovedRow);
export const approvalIdentity = Effect.fn("VerificationCommandApprovals.identity")(
  ({ projectId, spec }: VerificationApproveSpecInput) =>
    Effect.try({
      try: () => {
        const frozenSpec = normalizeVerificationSpec(spec);
        return {
          projectId,
          frozenSpec,
          digestVersion: frozenSpec.digestVersion,
          repoIdentitiesHash: computeRepoIdentitiesHash(frozenSpec.repositories),
          specHash: computeSpecHash({ projectId, spec: frozenSpec }),
        };
      },
      catch: (cause) =>
        isVerificationError(cause)
          ? cause
          : new VerificationError({
              code: "invalid_request",
              message: "Invalid verification spec.",
              cause,
            }),
    }),
);

export const approvalFailure = (cause: unknown) =>
  new VerificationError({
    code: "persistence",
    message: "Could not access verification approvals.",
    cause,
  });

export class VerificationCommandApprovals extends Context.Service<
  VerificationCommandApprovals,
  {
    readonly isApproved: (
      input: VerificationApproveSpecInput,
    ) => Effect.Effect<boolean, VerificationError>;
    readonly listApprovedForProject: (
      projectId: ProjectId,
    ) => Effect.Effect<ReadonlyArray<VerificationApprovedSpec>, VerificationError>;
  }
>()("t3/verification/VerificationCommandApprovals") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return VerificationCommandApprovals.of({
    isApproved: Effect.fn("VerificationCommandApprovals.isApproved")(function* (input) {
      const { projectId, repoIdentitiesHash, digestVersion, specHash } =
        yield* approvalIdentity(input);
      const rows = yield* sql`
        SELECT 1 FROM verification_command_approvals
        WHERE project_id = ${projectId} AND repo_identities_hash = ${repoIdentitiesHash}
          AND digest_version = ${digestVersion} AND spec_hash = ${specHash} AND revoked_at IS NULL
      `.pipe(Effect.mapError(approvalFailure));
      return rows.length > 0;
    }),
    listApprovedForProject: Effect.fn("VerificationCommandApprovals.listApprovedForProject")(
      function* (projectId) {
        const rows = yield* sql`
          SELECT project_id, repo_identities_hash, digest_version, spec_hash, spec_json, approved_at
          FROM verification_command_approvals
          WHERE project_id = ${projectId} AND revoked_at IS NULL
          ORDER BY approved_at DESC
          LIMIT 20
        `;
        return yield* Effect.forEach(rows, (row) => decodeApprovedRow(row));
      },
      Effect.mapError(approvalFailure),
    ),
  });
});
export const layer = Layer.effect(VerificationCommandApprovals, make);
