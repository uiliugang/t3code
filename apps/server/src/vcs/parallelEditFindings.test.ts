import { ThreadId } from "@t3tools/contracts";
import { assert, expect, it } from "vite-plus/test";
import { trackFindings, type Finding } from "./parallelEditFindings.ts";

it("keeps a healthy repository's ignored overlap across repeated failures in a sibling worktree", () => {
  const a = ThreadId.make("A");
  const b = ThreadId.make("B");
  const overlap = { start: 40, count: 1 };
  const finding = (repo: string): Finding => ({
    source: `/A/${repo}`,
    target: `/B/${repo}`,
    repositoryKey: repo,
    current: [],
    other: [],
    ignoredBy: new Set(["viewer"]),
    edit: {
      id: repo,
      peer: b,
      title: "B",
      repository: repo,
      cwd: `/A/${repo}`,
      peerCwd: `/B/${repo}`,
      original: "retry.ts",
      path: "retry.ts",
      peerPath: "retry.ts",
      base: "H",
      overlap,
      ignored: false,
      reason: null,
    },
  });
  const healthy = [
    { threadId: a, cwd: "/A/R" },
    { threadId: b, cwd: "/B/R" },
  ];
  const failed = new Set([{ threadId: a, cwd: "/A/S" }]);
  let previous = [finding("R"), finding("S")];
  for (const peerAvailable of [true, true, false]) {
    const ready = peerAvailable ? [...healthy, { threadId: b, cwd: "/B/S" }] : healthy;
    const { result, reuse } = trackFindings(a, previous, ready, failed);
    const kept = reuse(
      previous.filter((f) => f.repositoryKey === "R"),
      "H",
      overlap,
    );
    assert.isDefined(kept);
    result.findings.push(kept);
    expect(
      result.findings.map((f) => [f.edit.id, f.edit.reason, f.ignoredBy.has("viewer")]),
    ).toEqual(
      peerAvailable
        ? [
            ["S", "pending", true],
            ["R", null, true],
          ]
        : [["R", null, true]],
    );
    previous = result.findings;
  }
});
