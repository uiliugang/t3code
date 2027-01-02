import { describe, expect, it } from "vite-plus/test";
import {
  nextReviewScope,
  reconcileReviewProgress,
  settleReviewReceipt,
  type ReviewProgressState,
} from "./incrementalReview.logic";

const a = "a".repeat(40);
const b = "b".repeat(40);
const c = "c".repeat(40);

const progress = (overrides: Partial<NonNullable<ReviewProgressState["progress"]>> = {}) => ({
  host: "github.com",
  accountId: "7",
  viewer: "author",
  sha: a,
  revision: 1,
  epoch: "session",
  ...overrides,
});

const state = (overrides: Partial<ReviewProgressState> = {}): ReviewProgressState => ({
  key: "pr",
  progress: progress(),
  loading: false,
  saving: false,
  ...overrides,
});

describe("settleReviewReceipt", () => {
  it("records the reviewed version that succeeded", () => {
    const result = settleReviewReceipt(state(), {
      key: "pr",
      checkpoint: progress(),
      sha: c,
      result: "saved",
      review: true,
    });
    expect(result.outcome).toBe("saved");
    expect(result.state).toMatchObject({ progress: { sha: c, revision: 2 }, retry: undefined });
  });

  it("keeps a failed review save retryable on the original version", () => {
    const failed = settleReviewReceipt(state(), {
      key: "pr",
      checkpoint: progress(),
      sha: c,
      result: "failed",
      review: true,
    });
    expect(failed.outcome).toBe("failed");
    expect(failed.state.progress).toEqual(progress());
    expect(failed.state.retry).toEqual({ sha: c, review: true });

    const retried = settleReviewReceipt(failed.state, {
      key: "pr",
      checkpoint: progress(),
      sha: c,
      result: "saved",
      review: true,
    });
    expect(retried.outcome).toBe("saved");
    expect(retried.state).toMatchObject({ progress: { sha: c, revision: 2 }, retry: undefined });
  });

  it("ignores late receipts after newer progress is saved", () => {
    const current = state({ progress: progress({ sha: c, revision: 2 }) });
    for (const result of ["saved", "failed", "conflict", "unverified", undefined] as const) {
      const settled = settleReviewReceipt(current, {
        key: "pr",
        checkpoint: progress(),
        sha: b,
        result,
        review: true,
      });
      expect(settled.outcome).toBe("ignore");
      expect(settled.state).toBe(current);
    }
  });

  it("ignores receipts from a closed experiment or another pull request", () => {
    for (const key of ["", "another-pr"]) {
      const current = state({ key });
      for (const result of ["saved", "failed", "unverified"] as const) {
        const stale = settleReviewReceipt(current, {
          key: "pr",
          checkpoint: progress(),
          sha: c,
          result,
          review: true,
        });
        expect(stale.outcome).toBe("ignore");
        expect(stale.state).toBe(current);
      }
    }
  });

  it("keeps the old baseline when the target or account could not be verified", () => {
    const current = state();
    for (const receipt of [
      { sha: undefined, result: "saved" as const },
      { sha: c, result: undefined },
      { sha: c, result: "unverified" as const },
    ]) {
      const settled = settleReviewReceipt(current, {
        key: "pr",
        checkpoint: progress(),
        review: true,
        ...receipt,
      });
      expect(settled.outcome).toBe("unverified");
      expect(settled.state).toBe(current);
    }
  });

  it("reloads on conflict without moving the baseline", () => {
    const failed = settleReviewReceipt(
      {
        ...state(),
        retry: { sha: c, review: true },
      },
      { key: "pr", checkpoint: progress(), sha: c, result: "conflict", review: true },
    );
    expect(failed.outcome).toBe("conflict");
    expect(failed.state).toMatchObject({ progress: progress(), retry: undefined });
  });
});

describe("reconcileReviewProgress", () => {
  it("does not let a slower progress read roll back a saved version", () => {
    const current = state({
      progress: progress({ sha: c, revision: 2 }),
      retry: { sha: c, review: true },
    });
    expect(reconcileReviewProgress(current, "pr", progress())).toBe(current);
  });

  it("keeps a failed save retry across reloads of the same progress", () => {
    const current = state({ retry: { sha: c, review: true } });
    expect(reconcileReviewProgress(current, "pr", progress())).toMatchObject({
      progress: progress(),
      retry: { sha: c, review: true },
    });
  });

  it("drops a retry when progress moved or the scope changed", () => {
    const current = state({ retry: { sha: c, review: true } });
    expect(reconcileReviewProgress(current, "pr", progress({ sha: b, revision: 2 }))).toMatchObject(
      { progress: { sha: b, revision: 2 }, retry: undefined },
    );
    expect(reconcileReviewProgress(current, "other-pr", progress())).toBe(current);
  });
});

describe("nextReviewScope", () => {
  it("keeps a manual comparison while progress identity arrives, then clears on identity changes", () => {
    const selected = { base: "pr", identity: null };
    const adopted = nextReviewScope(selected, "pr", "7:session");
    expect(adopted).toEqual({ base: "pr", identity: "7:session" });
    expect(nextReviewScope(adopted, "pr", "7:session")).toBe(adopted);
    expect(nextReviewScope(adopted, "pr", "8:session")).toBeNull();
    expect(nextReviewScope(adopted, "pr", null)).toBeNull();
    expect(nextReviewScope(adopted, "other-pr", "7:session")).toBeNull();
    expect(nextReviewScope(adopted, "pr", "7:session", true)).toBeNull();
  });
});
