import { remoteBrowsingApprovalProof, type RemoteBrowsingAction } from "@t3tools/contracts";
import { verifyDpopProof } from "@t3tools/shared/dpop";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

export const verifyApproval = Effect.fn("RemoteBrowsing.verifyApproval")(function* (
  key: string,
  input: Extract<RemoteBrowsingAction, { action: "approve" }>,
) {
  if (!key) return false;
  const { method, url, nonce } = remoteBrowsingApprovalProof(input.id, input.code);
  return verifyDpopProof({
    proof: input.proof,
    method,
    url,
    expectedThumbprint: key,
    expectedNonce: nonce,
    nowEpochSeconds: Math.floor((yield* Clock.currentTimeMillis) / 1000),
  }).ok;
});
