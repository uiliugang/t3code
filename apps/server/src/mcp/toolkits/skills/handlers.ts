import {
  type EffectiveSkill,
  OrchestratorMcpFailure,
  PositiveInt,
  type SkillId,
  type SkillManagerError,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as SkillManager from "../../../skills/SkillManager.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import {
  captureSessionSkillServices,
  isLocalExecutionAvailable,
  resolveSessionSkills,
} from "./sessionScope.ts";
import { SkillsRuntimeToolkit } from "./tools.ts";

// Antigravity caps inline MCP tool results around 10 KB; stay strictly within 8,000 UTF-8 bytes.
const MAX_SKILL_MCP_RESPONSE_BYTES = 8_000;
const MAX_LIST_DESCRIPTION_CHARS = 320;
const MAX_READ_FILES_LIST_BYTES = 1_500;
const MAX_LIST_QUERY_LENGTH = 200;
const MAX_LIST_LIMIT = 100;
const MAX_READ_MAX_LINES = 2_000;
const textEncoder = new TextEncoder();

const invalidRequest = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const compareStrings = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

const utf8JsonBytes = (value: unknown): number =>
  textEncoder.encode(JSON.stringify(value) ?? "").length;

function truncateCharsSafe(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 1) return text.slice(0, Math.max(0, maxChars));
  const cut = maxChars - 1;
  const lastCode = text.charCodeAt(cut - 1);
  const safeEnd = lastCode >= 0xd800 && lastCode <= 0xdbff ? cut - 1 : cut;
  return `${text.slice(0, safeEnd).trimEnd()}…`;
}

function normalizeDescription(description: string): string {
  return truncateCharsSafe(description.replace(/\s+/g, " ").trim(), MAX_LIST_DESCRIPTION_CHARS);
}

function splitLinesPreservingNewlines(text: string): ReadonlyArray<string> {
  if (text === "") return [];
  const raw = text.match(/[^\r\n]*(?:\r?\n|$)/g) ?? [];
  return raw.filter((line, index) => !(index === raw.length - 1 && line === ""));
}

function mapSkillManagerError(error: SkillManagerError): OrchestratorMcpFailure {
  return new OrchestratorMcpFailure({
    code:
      error.reason === "invalid-package" || error.reason === "not-found"
        ? "invalid_request"
        : "orchestration_error",
    message: error.diagnostics ? `${error.message} ${error.diagnostics}` : error.message,
  });
}

function findMatchingManagedSkill(
  skills: ReadonlyArray<EffectiveSkill>,
  query: string,
): EffectiveSkill | undefined {
  const managed = skills.filter((skill) => skill.origin === "managed");
  const trimmed = query.trim();
  const lowered = trimmed.toLowerCase();

  // Prefer eligible+enabled MCP-fallback entries when historical or shadowed definitions share a name.
  const ordered = [
    ...managed.filter(
      (skill) => skill.deliveryMode === "mcp-fallback" && skill.eligible && skill.enabled,
    ),
    ...managed.filter(
      (skill) => skill.deliveryMode !== "mcp-fallback" && skill.eligible && skill.enabled,
    ),
    ...managed.filter((skill) => !(skill.eligible && skill.enabled)),
  ];

  return (
    ordered.find((skill) => skill.skillId === trimmed) ??
    ordered.find(
      (skill) =>
        skill.declaredName === trimmed ||
        skill.invocationName === trimmed ||
        skill.aliases.includes(trimmed),
    ) ??
    ordered.find(
      (skill) =>
        skill.declaredName.toLowerCase() === lowered ||
        skill.invocationName.toLowerCase() === lowered ||
        skill.aliases.some((alias) => alias.toLowerCase() === lowered),
    )
  );
}

function boundFilesList(
  allFiles: ReadonlyArray<string>,
  targetFile: string,
): ReadonlyArray<string> {
  const sorted = [...allFiles].toSorted(compareStrings);
  const prioritized: Array<string> = [];
  const seen = new Set<string>();
  for (const pinned of ["SKILL.md", targetFile]) {
    if (sorted.includes(pinned) && !seen.has(pinned)) {
      seen.add(pinned);
      prioritized.push(pinned);
    }
  }
  for (const file of sorted) {
    if (!seen.has(file)) {
      seen.add(file);
      prioritized.push(file);
    }
  }
  const kept: Array<string> = [];
  for (const file of prioritized) {
    const candidate = [...kept, file];
    if (utf8JsonBytes(candidate) > MAX_READ_FILES_LIST_BYTES) break;
    kept.push(file);
  }
  return kept;
}

function fitReadResponseToBudget(input: {
  readonly skillId: SkillId;
  readonly name: string;
  readonly file: string;
  readonly skillDir: string | null;
  readonly localExecutionAvailable: boolean;
  readonly rawText: string;
  readonly rawTruncated: boolean;
  readonly startLine: typeof PositiveInt.Type;
  readonly files: ReadonlyArray<string>;
}) {
  const makeResponse = (
    content: string,
    truncated: boolean,
    nextStartLine: typeof PositiveInt.Type | null,
    files: ReadonlyArray<string> = input.files,
  ) => ({
    skillId: input.skillId,
    name: input.name,
    file: input.file,
    skillDir: input.skillDir,
    localExecutionAvailable: input.localExecutionAvailable,
    content,
    startLine: input.startLine,
    truncated,
    nextStartLine,
    files,
  });

  const rawLines = splitLinesPreservingNewlines(input.rawText);
  const fullNextStartLine = input.rawTruncated
    ? PositiveInt.make(input.startLine + Math.max(1, rawLines.length))
    : null;
  const fullCandidate = makeResponse(input.rawText, input.rawTruncated, fullNextStartLine);
  if (utf8JsonBytes(fullCandidate) <= MAX_SKILL_MCP_RESPONSE_BYTES) {
    return fullCandidate;
  }

  // When !rawTruncated, keep at most rawLines.length - 1 lines so a shorter "true"+nextStartLine
  // payload cannot fit all lines and emit nextStartLine past EOF.
  const maxLinesToKeep = input.rawTruncated ? rawLines.length : Math.max(0, rawLines.length - 1);
  let keptContent = "";
  let keptLines = 0;
  for (let index = 0; index < maxLinesToKeep; index += 1) {
    const line = rawLines[index]!;
    const nextContent = keptContent + line;
    const candidate = makeResponse(
      nextContent,
      true,
      PositiveInt.make(input.startLine + keptLines + 1),
    );
    if (utf8JsonBytes(candidate) > MAX_SKILL_MCP_RESPONSE_BYTES) break;
    keptContent = nextContent;
    keptLines += 1;
  }

  if (keptLines > 0) {
    return makeResponse(keptContent, true, PositiveInt.make(input.startLine + keptLines));
  }

  // Even line 1 alone exceeds the budget: binary-search a safe UTF-8 codepoint prefix of line 1.
  const firstLine = rawLines[0] ?? input.rawText;
  const chars = Array.from(firstLine);
  const nextLine = PositiveInt.make(input.startLine + 1);
  let files = input.files;
  if (utf8JsonBytes(makeResponse("", true, nextLine, files)) > MAX_SKILL_MCP_RESPONSE_BYTES) {
    files = [];
  }
  let low = 0;
  let high = input.rawTruncated ? chars.length : Math.max(0, chars.length - 1);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const candidate = makeResponse(chars.slice(0, mid).join(""), true, nextLine, files);
    if (utf8JsonBytes(candidate) <= MAX_SKILL_MCP_RESPONSE_BYTES) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return makeResponse(chars.slice(0, low).join(""), true, nextLine, files);
}

export const layer = McpToolAccess.toLayer(
  SkillsRuntimeToolkit,
  Effect.gen(function* () {
    const services = yield* captureSessionSkillServices;

    return {
      t3_skill_list: McpToolAccess.readsAsCaller(({ query, limit }) =>
        Effect.gen(function* () {
          if (query !== undefined && query.length > MAX_LIST_QUERY_LENGTH) {
            return yield* invalidRequest(
              `query must be at most ${MAX_LIST_QUERY_LENGTH} characters.`,
            );
          }
          if (
            limit !== undefined &&
            (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIST_LIMIT)
          ) {
            return yield* invalidRequest(
              `limit must be an integer between 1 and ${MAX_LIST_LIMIT}.`,
            );
          }

          const scope = yield* McpInvocationContext.McpInvocationContext;
          const skillManager = yield* SkillManager.SkillManager;
          const resolved = yield* resolveSessionSkills(services, skillManager, scope).pipe(
            Effect.mapError(mapSkillManagerError),
          );

          const queryLower = query?.trim().toLowerCase() ?? "";
          const candidates = resolved.effective.skills
            .filter(
              (skill) =>
                skill.origin === "managed" &&
                skill.deliveryMode === "mcp-fallback" &&
                skill.eligible &&
                skill.enabled &&
                !skill.disableModelInvocation,
            )
            .filter((skill) => {
              if (queryLower.length === 0) return true;
              return (
                skill.declaredName.toLowerCase().includes(queryLower) ||
                skill.invocationName.toLowerCase().includes(queryLower) ||
                skill.description.toLowerCase().includes(queryLower)
              );
            })
            .toSorted(
              (left, right) =>
                compareStrings(left.declaredName, right.declaredName) ||
                compareStrings(left.skillId, right.skillId),
            );

          const totalMatched = candidates.length;
          const capped = limit === undefined ? candidates : candidates.slice(0, limit);
          const skills: Array<{
            readonly skillId: SkillId;
            readonly name: string;
            readonly description: string;
            readonly hasScripts: boolean;
            readonly hasReferences: boolean;
          }> = [];

          for (const skill of capped) {
            const release =
              skill.digest === null
                ? undefined
                : resolved.releasesByKey.get(`${skill.skillId}\0${skill.digest}`);
            const item = {
              skillId: skill.skillId,
              name: skill.declaredName,
              description: normalizeDescription(skill.description),
              hasScripts: release?.capabilities.hasScripts === true,
              hasReferences: release?.capabilities.hasReferences === true,
            };
            const nextSkills = [...skills, item];
            const payload = {
              skills: nextSkills,
              totalMatched,
              truncated: nextSkills.length < totalMatched,
            };
            if (utf8JsonBytes(payload) <= MAX_SKILL_MCP_RESPONSE_BYTES) {
              skills.push(item);
              continue;
            }
            // If even the first item exceeded the byte cap, shrink its description to fit.
            if (skills.length === 0) {
              const trimmed = { ...item, description: truncateCharsSafe(item.description, 80) };
              if (
                utf8JsonBytes({
                  skills: [trimmed],
                  totalMatched,
                  truncated: totalMatched > 1,
                }) <= MAX_SKILL_MCP_RESPONSE_BYTES
              ) {
                skills.push(trimmed);
              }
            }
            break;
          }

          return {
            skills,
            totalMatched,
            truncated: skills.length < totalMatched,
          };
        }),
      ),
      t3_skill_read: McpToolAccess.readsAsCaller(({ skill, file, startLine, maxLines }) =>
        Effect.gen(function* () {
          const trimmedSkill = skill.trim();
          if (trimmedSkill.length === 0) {
            return yield* invalidRequest("skill must be a non-empty string.");
          }
          let targetFile = "SKILL.md";
          if (file !== undefined) {
            const trimmedFile = file.trim();
            if (trimmedFile.length === 0) {
              return yield* invalidRequest("file must be a non-empty string when provided.");
            }
            targetFile = trimmedFile;
          }
          if (startLine !== undefined && (!Number.isSafeInteger(startLine) || startLine < 1)) {
            return yield* invalidRequest("startLine must be an integer >= 1.");
          }
          if (
            maxLines !== undefined &&
            (!Number.isSafeInteger(maxLines) || maxLines < 1 || maxLines > MAX_READ_MAX_LINES)
          ) {
            return yield* invalidRequest(
              `maxLines must be an integer between 1 and ${MAX_READ_MAX_LINES}.`,
            );
          }

          const scope = yield* McpInvocationContext.McpInvocationContext;
          const skillManager = yield* SkillManager.SkillManager;
          const resolved = yield* resolveSessionSkills(services, skillManager, scope).pipe(
            Effect.mapError(mapSkillManagerError),
          );

          const matched = findMatchingManagedSkill(resolved.effective.skills, trimmedSkill);
          if (matched === undefined || !matched.eligible || !matched.enabled) {
            return yield* invalidRequest(
              `Skill '${trimmedSkill}' is not available in this session.`,
            );
          }

          if (matched.deliveryMode !== "mcp-fallback") {
            return yield* invalidRequest(
              `Skill '${matched.declaredName}' is delivered via native projection in this session and cannot be read through t3_skill_read.`,
            );
          }

          if (matched.disableModelInvocation) {
            return yield* new OrchestratorMcpFailure({
              code: "capability_denied",
              message: `Skill '${matched.declaredName}' disables model invocation and can only be run when the user explicitly invokes /${matched.declaredName}.`,
            });
          }

          const effectiveStartLine = PositiveInt.make(startLine ?? 1);
          const readResult = yield* skillManager
            .readPackageFile({
              skillId: matched.skillId,
              ...(matched.digest === null ? {} : { digest: matched.digest }),
              file: targetFile,
              startLine: effectiveStartLine,
              ...(maxLines === undefined ? {} : { maxLines }),
              maxBytes: MAX_SKILL_MCP_RESPONSE_BYTES,
            })
            .pipe(Effect.mapError(mapSkillManagerError));

          const localExecutionAvailable = isLocalExecutionAvailable(scope);
          const files = boundFilesList(readResult.files, targetFile);
          return fitReadResponseToBudget({
            skillId: matched.skillId,
            name: matched.declaredName,
            file: readResult.file,
            skillDir: localExecutionAvailable ? readResult.directory : null,
            localExecutionAvailable,
            rawText: readResult.text,
            rawTruncated: readResult.truncated,
            startLine: effectiveStartLine,
            files,
          });
        }),
      ),
    } satisfies McpToolAccess.Handlers<typeof SkillsRuntimeToolkit.tools>;
  }),
);
