import {
  type ProjectId,
  VerificationError,
  type VerificationRepoSnapshot,
  type VerificationRepoTarget,
  VerificationSpec,
} from "@t3tools/contracts";
import { stableStringify } from "@t3tools/shared/relaySigning";
import * as Schema from "effect/Schema";
import * as Result from "effect/Result";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Spec and snapshot hashes are synchronous domain values.
import * as NodeCrypto from "node:crypto";

function sha256(value: unknown) {
  return NodeCrypto.createHash("sha256").update(stableStringify(value)).digest("hex");
}

function compare(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function byRepoKey(a: VerificationRepoTarget, b: VerificationRepoTarget) {
  return compare(a.repoKey, b.repoKey);
}

function invalid(message: string): never {
  throw new VerificationError({ code: "invalid_request", message });
}

function normalizeCwd(cwd: string) {
  const segments = cwd.split("/");
  if (cwd.startsWith("/") || cwd.includes("\\") || cwd.includes("\0") || segments.includes("..")) {
    return invalid("Check working directories must stay inside the repository.");
  }
  const normalized = segments.filter((part) => part !== "" && part !== ".").join("/");
  if (/^[A-Za-z]:/.test(normalized)) return invalid("Drive paths are not allowed.");
  return normalized;
}

const decodeSpec = Schema.decodeUnknownResult(VerificationSpec);

export function normalizeVerificationSpec(input: VerificationSpec): VerificationSpec {
  const decoded = decodeSpec(input);
  if (Result.isFailure(decoded)) {
    throw new VerificationError({
      code: "invalid_request",
      message: "Invalid verification spec.",
      cause: decoded.failure,
    });
  }
  const spec = decoded.success;
  const targets = new Map<string, VerificationRepoTarget>();
  for (const { repoKey, repoIdentity, readOnly } of spec.repositories) {
    const prior = targets.get(repoKey);
    if (
      prior &&
      (prior.repoIdentity.kind !== repoIdentity.kind ||
        prior.repoIdentity.canonicalId !== repoIdentity.canonicalId ||
        Boolean(prior.readOnly) !== Boolean(readOnly))
    ) {
      return invalid("Conflicting verification repository targets.");
    }
    targets.set(repoKey, { repoKey, repoIdentity, ...(readOnly ? { readOnly } : {}) });
  }
  const serviceIds = new Set(["BASE"]);
  const ports = new Set<number>();
  const services = spec.services?.map(({ cwd, ...service }) => {
    const key = service.id.toUpperCase();
    if (serviceIds.has(key) || ports.has(service.readiness.portOffset))
      return invalid("Verification services must have unique port names and offsets.");
    if (!targets.has(service.repoKey)) return invalid("Unknown service repository.");
    serviceIds.add(key);
    ports.add(service.readiness.portOffset);
    const directory = normalizeCwd(cwd ?? "");
    return { ...service, ...(directory ? { cwd: directory } : {}) };
  });
  if (services?.length && !spec.checks.some((check) => check.repoKey === null))
    return invalid("Verification services require a combined check.");
  const ids = new Set<string>();
  const checks = spec.checks.map(({ cwd, outputGuards, ...check }) => {
    if (ids.has(check.id)) return invalid("Duplicate verification check ID.");
    ids.add(check.id);
    if (check.repoKey !== null && !targets.has(check.repoKey))
      return invalid("Unknown check repository.");
    const directory = normalizeCwd(cwd ?? "");
    const guards =
      outputGuards &&
      (outputGuards.mustContain.length > 0 || outputGuards.mustNotContain.length > 0)
        ? outputGuards
        : undefined;
    return {
      ...check,
      ...(directory ? { cwd: directory } : {}),
      ...(guards ? { outputGuards: guards } : {}),
    };
  });
  if (spec.optimization) {
    const { metricCheckId, extractor } = spec.optimization;
    if (!ids.has(metricCheckId)) return invalid("Unknown metric check.");
    if (extractor.type === "regex") {
      try {
        void new RegExp(extractor.pattern);
      } catch {
        return invalid("Invalid metric pattern.");
      }
    }
  }
  const rules = new Map<string, VerificationSpec["protectedPaths"][number]>();
  for (const rule of spec.protectedPaths) {
    if (!targets.has(rule.repoKey)) return invalid("Unknown protected path repository.");
    rules.set(stableStringify(rule), rule);
  }
  const { services: _services, blindReview, ...policy } = spec;
  return {
    ...policy,
    ...(blindReview?.enabled ? { blindReview } : {}),
    ...(services?.length ? { services } : {}),
    repositories: [...targets.values()].sort(byRepoKey),
    checks,
    protectedPaths: [...rules.values()].sort(
      (a, b) => compare(a.repoKey, b.repoKey) || compare(a.pattern, b.pattern),
    ),
  };
}

export function computeRepoIdentitiesHash(repositories: ReadonlyArray<VerificationRepoTarget>) {
  return sha256(
    repositories.toSorted(byRepoKey).map(({ repoKey, repoIdentity }) => [repoKey, repoIdentity]),
  );
}

export function computeCandidateBundleSha(repoSnapshots: ReadonlyArray<VerificationRepoSnapshot>) {
  return sha256({
    schemaVersion: 1,
    repoSnapshots: repoSnapshots
      .toSorted(byRepoKey)
      .map(({ repoKey, repoIdentity, candidateTreeSha }) => [
        repoKey,
        repoIdentity,
        candidateTreeSha,
      ]),
  });
}

export function computeSpecHash(input: { projectId: ProjectId; spec: VerificationSpec }) {
  const { repositories, checks, services, ...policy } = normalizeVerificationSpec(input.spec);
  return sha256({
    projectId: input.projectId,
    ...policy,
    repoIdentitiesHash: computeRepoIdentitiesHash(repositories),
    readOnlyRepoKeys: repositories.filter((repo) => repo.readOnly).map((repo) => repo.repoKey),
    checks: checks.map(({ name: _name, ...check }) => check),
    ...(services ? { services: services.map(({ name: _name, ...service }) => service) } : {}),
  });
}

export function computeRepoKeyHash(repoKey: string) {
  return sha256(repoKey.trim()).slice(0, 16);
}
