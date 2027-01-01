import { expect, it } from "@effect/vitest";
import { remoteBrowsingApprovalProof } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import { makeDpopKey } from "../auth/dpop.testkit.ts";
import { verifyApproval } from "./ApprovalProof.ts";

it.effect("binds a browsing approval to the selected phone, operation and exact challenge", () =>
  Effect.gen(function* () {
    const phone = makeDpopKey();
    const key = phone.thumbprint;
    const id = "request-1";
    const code = "012345";
    const challenge = {
      ...remoteBrowsingApprovalProof(id, code),
      token: "",
      iat: Math.floor((yield* Clock.currentTimeMillis) / 1000),
    };
    const input = { action: "approve", id, code, proof: phone.sign(challenge) } as const;
    expect(yield* verifyApproval(key, input)).toBe(true);
    expect(yield* verifyApproval("", input)).toBe(false);
    expect(yield* verifyApproval(makeDpopKey().thumbprint, input)).toBe(false);
    expect(yield* verifyApproval(key, { ...input, id: "request-2" })).toBe(false);
    expect(yield* verifyApproval(key, { ...input, code: "012346" })).toBe(false);
    const otherOperation = phone.sign({ ...challenge, url: "https://t3.invalid/other" });
    expect(yield* verifyApproval(key, { ...input, proof: otherOperation })).toBe(false);
    yield* TestClock.adjust("10 minutes");
    expect(yield* verifyApproval(key, input)).toBe(false);
  }),
);
