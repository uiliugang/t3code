import { describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/no-verification-approval-writes");

describe("t3code/no-verification-approval-writes", () => {
  rule.invalid(
    "reports a CommonJS import",
    'export const writes = require("./VerificationCommandApprovalWrites.js");',
  );
  rule.valid(
    "allows reading approvals",
    `import * as VerificationCommandApprovals from "../verification/VerificationCommandApprovals.ts";
     export const approvals = VerificationCommandApprovals.VerificationCommandApprovals;`,
  );

  rule.invalid(
    "reports an MCP toolkit importing the write side",
    `import * as VerificationCommandApprovalWrites from "../../../verification/VerificationCommandApprovalWrites.ts";
     export const writes = VerificationCommandApprovalWrites.VerificationCommandApprovalWrites;`,
  );

  rule.invalid(
    "reports a type-only import, which would still name the service to yield",
    `import type { VerificationCommandApprovalWrites } from "./VerificationCommandApprovalWrites.ts";
     export type Writes = VerificationCommandApprovalWrites;`,
  );

  rule.invalid(
    "reports a re-export",
    `export * from "./verification/VerificationCommandApprovalWrites.ts";`,
  );

  rule.invalid(
    "reports a dynamic import",
    `export const load = () => import("./verification/VerificationCommandApprovalWrites.ts");`,
  );
});
