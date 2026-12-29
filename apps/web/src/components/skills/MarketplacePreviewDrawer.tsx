import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  buildTagScopeOptions,
  normalizeCanonicalTagIds,
} from "@t3tools/client-runtime/state/skills";
import {
  classifyMarketplacePreviewRisks,
  resolveMarketplaceDefaultPropagation,
  type MarketplaceInstalledSkillMatch,
} from "@t3tools/client-runtime/state/skillsMarketplace";
import type { MergedTagRegistry } from "@t3tools/client-runtime/state/tags";
import type {
  EnvironmentId,
  MarketplaceInstallResult,
  MarketplacePreview,
  MarketplaceSecurityEvaluation,
  MarketplaceSkillSummary,
  MarketplaceSourceKind,
  SkillPropagationPolicy,
  SkillScope,
  SkillUpdatePolicy,
  TagId,
} from "@t3tools/contracts";
import { msg, part, plural, T, useGT, useLocale, useMessages, Var } from "gt-react";
import {
  AlertTriangleIcon,
  BadgeCheckIcon,
  CheckCircle2Icon,
  CheckIcon,
  ExternalLinkIcon,
  FileCode2Icon,
  FileTextIcon,
  LockIcon,
  RefreshCwIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
} from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";

import type { MessageResolver } from "../../i18n/messages";
import { cn } from "../../lib/utils";
import { useSkillActions } from "../../state/skills";
import { Alert, AlertAction, AlertDescription } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  SKILL_SEGMENT_TRACK_CLASS,
  SkillTagChipContent,
  skillChoiceChipClass,
  skillSegmentClass,
} from "./SkillWorkbenchControls";
import {
  useSkillsWorkbenchOverrides,
  type SkillWorkbenchEnvironment,
} from "./skillsWorkbenchOverrides";

type PreviewContentTab = "skill-md" | "files";
type MarketplaceInstallPolicy = Exclude<SkillUpdatePolicy, "manual">;

export function marketplaceItemKey(
  item: Pick<MarketplaceSkillSummary, "sourceId" | "slug" | "ref">,
): string {
  return `${item.sourceId}\0${item.ref.kind}\0${item.ref.locator}\0${item.ref.requestedSkill}\0${item.slug}`;
}

export function formatMarketplaceSourceLabel(
  source: {
    readonly kind: MarketplaceSourceKind;
    readonly label: string;
    readonly builtIn?: boolean | undefined;
  },
  resolve: MessageResolver,
): string {
  if (source.kind === "skillhub") {
    if (
      source.builtIn !== false &&
      (source.label === "Tencent SkillHub" || source.label === "skillhub" || source.label === "")
    ) {
      return resolve(msg("Tencent SkillHub"));
    }
    return source.label;
  }
  if (source.kind === "mtskills") {
    if (
      source.builtIn !== false &&
      (source.label === "Meituan Skills" ||
        source.label === "Meituan mtskills" ||
        source.label === "mtskills" ||
        source.label === "")
    ) {
      return resolve(msg({ context: "marketplace source name" })`Meituan mtskills`);
    }
    return source.label;
  }
  if (source.kind === "skills") {
    if (
      source.builtIn !== false &&
      (source.label === "skills.sh" || source.label === "skills" || source.label === "")
    ) {
      return "skills.sh";
    }
    return source.label;
  }
  if (source.kind === "clawhub") {
    if (
      source.builtIn !== false &&
      (source.label === "ClawHub" || source.label === "clawhub" || source.label === "")
    ) {
      return "ClawHub";
    }
    return source.label;
  }
  return source.label;
}

function toSafeExternalUrl(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    return parsed.hostname.length > 0 ? parsed.toString() : null;
  } catch {
    return null;
  }
}

function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.floor(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatVersionLabel(version: string | undefined): string | null {
  if (!version) return null;
  const trimmed = version.trim();
  if (trimmed.length === 0) return null;
  return trimmed.startsWith("v") ? trimmed : `v${trimmed}`;
}

function formatEvaluationScore(score: number): string {
  const formatted = Number.isInteger(score) ? String(score) : String(Number(score.toFixed(2)));
  return score <= 5 ? `${formatted} / 5` : formatted;
}

function formatDimensionBadgeScore(score: number): string {
  if (Number.isInteger(score)) {
    return score <= 5 ? score.toFixed(1) : String(score);
  }
  return String(Number(score.toFixed(2)));
}

function toggleIdInList<T extends string>(list: ReadonlyArray<T>, value: T): T[] {
  return list.includes(value) ? list.filter((entry) => entry !== value) : [...list, value];
}

function isCandidateChangedFailure(error: unknown, detail: string | null): boolean {
  if (typeof error === "object" && error !== null && "reason" in error) {
    if ((error as { readonly reason?: unknown }).reason === "candidate-changed") {
      return true;
    }
  }
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  const combined = `${message} ${detail ?? ""}`.toLowerCase();
  return (
    combined.includes("candidate-changed") ||
    combined.includes("reviewed content has changed") ||
    combined.includes("preview expired") ||
    combined.includes("expected skill digest does not match")
  );
}

function EvaluationVerdictBadge({
  verdict,
}: {
  readonly verdict: MarketplaceSecurityEvaluation["verdict"];
}) {
  const gt = useGT();
  switch (verdict) {
    case "safe":
      return (
        <Badge variant="success" size="sm">
          {gt`Safe`}
        </Badge>
      );
    case "caution":
      return (
        <Badge variant="warning" size="sm">
          {gt`Caution`}
        </Badge>
      );
    case "warning":
      return (
        <Badge variant="error" size="sm">
          {gt`Warning`}
        </Badge>
      );
    case "unknown":
      return (
        <Badge variant="secondary" size="sm">
          {gt`Unknown`}
        </Badge>
      );
  }
}

export function MarketplacePreviewDrawer({
  environmentId,
  environmentLabel,
  summary,
  connectedEnvironments,
  environmentLabels,
  tagRegistry,
  installedMatch,
  canInstall,
  hideTitle = false,
  onInstalled,
  onViewInstalledSkill,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly summary: MarketplaceSkillSummary;
  readonly connectedEnvironments: ReadonlyArray<SkillWorkbenchEnvironment>;
  readonly environmentLabels: ReadonlyMap<EnvironmentId, string>;
  readonly tagRegistry: Pick<MergedTagRegistry, "tags" | "tagsById" | "activeTagsById">;
  readonly installedMatch: MarketplaceInstalledSkillMatch;
  readonly canInstall: boolean;
  readonly hideTitle?: boolean | undefined;
  readonly onInstalled?: (
    result: MarketplaceInstallResult,
    summary: MarketplaceSkillSummary,
  ) => void;
  readonly onViewInstalledSkill?: (skillKey: string) => void;
}) {
  const gt = useGT();
  const locale = useLocale();
  const resolve = useMessages();
  const overrides = useSkillsWorkbenchOverrides();
  const liveActions = useSkillActions();
  const actions = overrides?.actions ?? liveActions;
  const tabsId = useId();

  const initialPropagation = resolveMarketplaceDefaultPropagation(summary.ref.kind, environmentId);
  const [previewNonce, setPreviewNonce] = useState(0);
  const [settledPreviewKey, setSettledPreviewKey] = useState<string | null>(null);
  const [preview, setPreview] = useState<MarketplacePreview | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [contentTab, setContentTab] = useState<PreviewContentTab>("skill-md");

  const [propagationMode, setPropagationMode] = useState<SkillPropagationPolicy["mode"]>(
    initialPropagation.mode,
  );
  const [propagationEnvIds, setPropagationEnvIds] = useState<ReadonlyArray<EnvironmentId>>(() => {
    if (initialPropagation.mode === "local-only") {
      return [environmentId];
    }
    const ids: EnvironmentId[] = [];
    const seen = new Set<EnvironmentId>();
    for (const env of connectedEnvironments) {
      if (seen.has(env.environmentId)) continue;
      seen.add(env.environmentId);
      ids.push(env.environmentId);
    }
    if (!seen.has(environmentId)) {
      ids.unshift(environmentId);
    }
    return ids;
  });
  const [envScopeMode, setEnvScopeMode] = useState<"all" | "selected">("all");
  const [envScopeIds, setEnvScopeIds] = useState<ReadonlyArray<EnvironmentId>>([environmentId]);
  const [tagScopeMode, setTagScopeMode] = useState<"all" | "selected">("all");
  const [tagScopeIds, setTagScopeIds] = useState<ReadonlyArray<TagId>>([]);
  const [updatePolicy, setUpdatePolicy] = useState<MarketplaceInstallPolicy>("notify");

  const [installing, setInstalling] = useState(false);
  const [candidateChanged, setCandidateChanged] = useState(false);
  const [installError, setInstallError] = useState<string | null>(null);
  const [installedSkillKey, setInstalledSkillKey] = useState<string | null>(null);

  const requestSeqRef = useRef(0);
  const abortControllerRef = useRef<AbortController | null>(null);

  const previewRequestKey = `${environmentId}\0${marketplaceItemKey(summary)}\0${previewNonce}`;
  const loading = canInstall && settledPreviewKey !== previewRequestKey;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads digest-locked marketplace preview on selection or explicit reload with sequence and abort guards
  useEffect(() => {
    if (!canInstall) return;
    requestSeqRef.current += 1;
    const seq = requestSeqRef.current;
    abortControllerRef.current?.abort();
    const controller = new AbortController();
    abortControllerRef.current = controller;

    void actions
      .marketplacePreview(
        {
          environmentId,
          input: { ref: summary.ref },
        },
        { signal: controller.signal },
      )
      .then((result) => {
        if (requestSeqRef.current !== seq || controller.signal.aborted) return;
        setSettledPreviewKey(previewRequestKey);
        if (result._tag === "Success") {
          setPreview(result.value);
          setPreviewError(null);
          setCandidateChanged(false);
          setInstallError(null);
          setInstalledSkillKey(null);
          return;
        }
        setPreview(null);
        setPreviewError(
          thrownErrorMessage(squashAtomCommandFailure(result), resolve) ??
            gt`Could not load a preview for this skill.`,
        );
      });

    return () => {
      requestSeqRef.current += 1;
      abortControllerRef.current?.abort();
      abortControllerRef.current = null;
    };
  }, [actions, canInstall, environmentId, gt, previewRequestKey, resolve, summary.ref]);

  const handleReloadPreview = () => {
    if (!canInstall) return;
    setPreviewError(null);
    setCandidateChanged(false);
    setInstallError(null);
    setInstalledSkillKey(null);
    setPreviewNonce((current) => current + 1);
  };

  const preferZh = locale.toLowerCase().startsWith("zh");
  const displayName = preview?.declaredName ?? summary.name;
  const displayDescription = preferZh
    ? summary.descriptionZh || preview?.description || summary.description
    : preview?.description || summary.description || summary.descriptionZh || "";
  const sourceDisplayLabel = formatMarketplaceSourceLabel(
    {
      kind: preview?.sourceKind ?? summary.sourceKind,
      label: preview?.sourceLabel ?? summary.sourceLabel,
    },
    resolve,
  );
  const versionText = formatVersionLabel(preview?.versionLabel ?? summary.version);
  const safeHomepageUrl = toSafeExternalUrl(summary.homepageUrl);

  const envOptions: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }> = (() => {
    const list: Array<{ readonly environmentId: EnvironmentId; readonly label: string }> = [];
    const seen = new Set<EnvironmentId>();
    for (const env of connectedEnvironments) {
      if (seen.has(env.environmentId)) continue;
      seen.add(env.environmentId);
      list.push({ environmentId: env.environmentId, label: env.label });
    }
    if (!seen.has(environmentId)) {
      list.unshift({
        environmentId,
        label: environmentLabels.get(environmentId) ?? environmentLabel,
      });
    }
    return list;
  })();

  const normalizedTagScopeIds = normalizeCanonicalTagIds(tagScopeIds, tagRegistry);
  const tagOptions = buildTagScopeOptions(tagRegistry, normalizedTagScopeIds);

  const previewConsumed = installedSkillKey !== null;
  const hasEmptySelectedPropagation =
    propagationMode === "selected-environments" && propagationEnvIds.length === 0;
  const existingInstalledKey =
    installedMatch.installed && installedMatch.skillId !== null
      ? installedMatch.scopeKind === "local-only"
        ? `local:${environmentId}:${installedMatch.skillId}`
        : `shared:${installedMatch.skillId}`
      : null;

  const riskSummary = preview !== null ? classifyMarketplacePreviewRisks(preview) : null;

  const handleConfirmInstall = async () => {
    if (
      !canInstall ||
      preview === null ||
      loading ||
      installing ||
      candidateChanged ||
      previewConsumed ||
      hasEmptySelectedPropagation
    ) {
      return;
    }
    const propagation: SkillPropagationPolicy =
      propagationMode === "local-only"
        ? { mode: "local-only", originEnvironmentId: environmentId }
        : propagationMode === "selected-environments"
          ? { mode: "selected-environments", environmentIds: [...propagationEnvIds] }
          : { mode: "trusted-all" };
    const scope: SkillScope = {
      environments:
        propagationMode === "local-only" || envScopeMode === "all"
          ? { mode: "all" }
          : { mode: "selected", ids: [...envScopeIds] },
      tags:
        tagScopeMode === "all"
          ? { mode: "all" }
          : { mode: "selected", ids: [...normalizedTagScopeIds] },
    };

    setInstalling(true);
    setInstallError(null);
    setCandidateChanged(false);

    const result = await actions.marketplaceInstall({
      environmentId,
      input: {
        previewId: preview.previewId,
        expectedDigest: preview.digest,
        propagation,
        scope,
        policy: updatePolicy,
      },
    });
    setInstalling(false);

    if (result._tag === "Success") {
      const nextSkillKey =
        result.value.definition.propagation.value.mode === "local-only"
          ? `local:${result.value.definition.propagation.value.originEnvironmentId}:${result.value.skillId}`
          : `shared:${result.value.skillId}`;
      setInstalledSkillKey(nextSkillKey);
      toastManager.add({
        type: "success",
        title: gt`Installed ${{ name: preview.declaredName }}`,
      });
      onInstalled?.(result.value, summary);
      if (connectedEnvironments.length > 1 && propagation.mode !== "local-only") {
        void actions.reconcileNow(undefined);
      }
      return;
    }

    const squashed = squashAtomCommandFailure(result);
    const detail = thrownErrorMessage(squashed, resolve);
    if (isCandidateChangedFailure(squashed, detail)) {
      setCandidateChanged(true);
      return;
    }

    setInstallError(detail ?? gt`Could not install this skill.`);
    toastManager.add({
      type: "error",
      title: gt`Could not install skill`,
      description: detail ?? undefined,
    });
  };

  const updatePolicyLabels: Record<MarketplaceInstallPolicy, string> = {
    notify: gt`Notify`,
    automatic: gt`Auto`,
    pinned: gt`Pin version`,
  };

  const contentTabs: ReadonlyArray<{ readonly id: PreviewContentTab; readonly label: string }> = [
    // oxlint-disable-next-line t3code/no-untranslated-copy -- skill manifest filename
    { id: "skill-md", label: "SKILL.md" },
    {
      id: "files",
      label: preview !== null ? gt`Files (${{ count: preview.files.length }})` : gt`Files`,
    },
  ];

  const evaluationDimensions = preview?.evaluation?.dimensions ?? [];
  const dimensionsWithReasons = evaluationDimensions.filter(
    (dimension) => dimension.reason !== undefined && dimension.reason.length > 0,
  );
  const showFooter =
    canInstall && !loading && previewError === null && preview !== null && riskSummary !== null;

  return (
    <div
      data-marketplace-preview-drawer={summary.slug}
      className="flex h-full min-h-0 flex-1 flex-col overflow-hidden"
    >
      <header
        className={cn(
          "shrink-0 border-b border-border/70",
          hideTitle ? "px-5 pt-2 pb-4 sm:px-6" : "px-6 pt-6 pb-5 sm:px-8 sm:pt-7",
        )}
      >
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-2.5">
          {!hideTitle ? (
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex min-w-0 items-center gap-2">
                <h2 className="text-lg leading-snug font-semibold tracking-tight text-foreground wrap-anywhere">
                  {displayName}
                </h2>
                {summary.verified ? (
                  <Badge variant="info" size="sm">
                    <BadgeCheckIcon aria-hidden="true" />
                    {gt`Verified`}
                  </Badge>
                ) : null}
              </div>
              {preview !== null ? (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <span className="inline-flex shrink-0 items-center gap-1.5 rounded-md bg-secondary/75 px-2 py-1 font-mono text-xs leading-none tabular-nums text-muted-foreground" />
                    }
                  >
                    <LockIcon className="size-3 shrink-0 opacity-75" aria-hidden="true" />
                    <span>{preview.digest.slice(0, 12)}</span>
                  </TooltipTrigger>
                  <TooltipPopup>{gt`Locked to this previewed content digest`}</TooltipPopup>
                </Tooltip>
              ) : null}
            </div>
          ) : null}

          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
            {hideTitle && summary.verified ? (
              <Badge variant="info" size="sm">
                <BadgeCheckIcon aria-hidden="true" />
                {gt`Verified`}
              </Badge>
            ) : null}
            {hideTitle && preview !== null ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <span className="inline-flex shrink-0 items-center gap-1 rounded-md bg-secondary/75 px-2 py-0.5 font-mono text-xs leading-none tabular-nums text-muted-foreground" />
                  }
                >
                  <LockIcon className="size-3 shrink-0 opacity-75" aria-hidden="true" />
                  <span>{preview.digest.slice(0, 12)}</span>
                </TooltipTrigger>
                <TooltipPopup>{gt`Locked to this previewed content digest`}</TooltipPopup>
              </Tooltip>
            ) : null}
            <span>{sourceDisplayLabel}</span>
            {versionText !== null ? (
              <>
                <span aria-hidden="true">·</span>
                <span className="font-mono tabular-nums">{versionText}</span>
              </>
            ) : null}
            {summary.author ? (
              <>
                <span aria-hidden="true">·</span>
                <span>{summary.author}</span>
              </>
            ) : null}
            {safeHomepageUrl !== null ? (
              <>
                <span aria-hidden="true">·</span>
                <a
                  href={safeHomepageUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 text-foreground underline-offset-4 hover:underline"
                >
                  <span>{gt`Upstream`}</span>
                  <ExternalLinkIcon className="size-3" aria-hidden="true" />
                </a>
              </>
            ) : null}
          </div>

          {existingInstalledKey !== null && installedSkillKey === null && onViewInstalledSkill ? (
            <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-xs text-muted-foreground">
              <span>
                {installedMatch.installedOnTargetEnv
                  ? gt`Already installed on ${{ environment: environmentLabel }}.`
                  : gt`Already installed on another environment.`}
              </span>
              <Button
                size="xs"
                variant="outline"
                onClick={() => onViewInstalledSkill(existingInstalledKey)}
              >
                {gt`View in My Skills`}
              </Button>
            </div>
          ) : null}
        </div>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto scrollbar-gutter-both px-6 py-6 sm:px-8">
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-6">
          {displayDescription || preview !== null ? (
            <div className="flex flex-col gap-2">
              {displayDescription ? (
                <p className="max-w-[68ch] text-sm leading-relaxed text-muted-foreground">
                  {displayDescription}
                </p>
              ) : null}
              {preview !== null ? (
                <p className="text-xs text-muted-foreground">
                  {gt`Digest locked to ${{ digest: preview.digest.slice(0, 12) }} · installation verifies exact package integrity.`}
                </p>
              ) : null}
            </div>
          ) : null}
          {!canInstall ? (
            <Alert variant="warning" size="compact">
              <AlertTriangleIcon aria-hidden="true" />
              <AlertDescription>
                {gt`Provider management permission is required on ${{ environment: environmentLabel }} to preview and install marketplace skills.`}
              </AlertDescription>
            </Alert>
          ) : loading ? (
            <div
              role="status"
              className="flex items-center gap-2 py-10 text-sm text-muted-foreground"
            >
              <RefreshCwIcon className="size-4 shrink-0" aria-hidden="true" />
              <span>{gt`Loading digest-locked package preview...`}</span>
            </div>
          ) : previewError !== null ? (
            <Alert variant="error">
              <AlertTriangleIcon aria-hidden="true" />
              <AlertDescription>{previewError}</AlertDescription>
              <AlertAction>
                <Button size="xs" variant="outline" onClick={handleReloadPreview}>
                  {gt`Retry`}
                </Button>
              </AlertAction>
            </Alert>
          ) : preview !== null && riskSummary !== null ? (
            <div className="flex flex-col divide-y divide-border/60">
              <section className="flex flex-col gap-3 pb-6">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-sm font-medium text-foreground">
                    {gt`Security & capabilities`}
                  </h3>
                  <div className="flex items-center gap-2">
                    {riskSummary.riskLevel === "high" ? (
                      <Badge variant="error" size="sm">
                        <ShieldAlertIcon aria-hidden="true" />
                        {gt`Security warning`}
                      </Badge>
                    ) : riskSummary.riskLevel === "caution" ? (
                      <Badge variant="warning" size="sm">
                        <AlertTriangleIcon aria-hidden="true" />
                        {gt`Review scripts/hooks`}
                      </Badge>
                    ) : (
                      <Badge variant="success" size="sm">
                        <ShieldCheckIcon aria-hidden="true" />
                        {gt`Low risk`}
                      </Badge>
                    )}
                  </div>
                </div>

                {preview.evaluation !== undefined ? (
                  <div className="flex flex-col gap-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <div className="flex items-center gap-2">
                        <span className="font-medium text-foreground">
                          {preview.evaluation.provider === "skillhub-trace"
                            ? gt`Tencent TRACE`
                            : gt`ClawHub Moderation`}
                        </span>
                        <EvaluationVerdictBadge verdict={preview.evaluation.verdict} />
                      </div>
                      {preview.evaluation.overallScore !== undefined ? (
                        <span className="font-mono text-xs font-medium tabular-nums text-foreground">
                          {gt`Score ${{ score: formatEvaluationScore(preview.evaluation.overallScore) }}`}
                        </span>
                      ) : null}
                    </div>

                    {preview.evaluation.summary ? (
                      <p className="text-xs leading-relaxed text-muted-foreground">
                        {preview.evaluation.summary}
                      </p>
                    ) : null}

                    {evaluationDimensions.length > 0 ? (
                      <div className="flex flex-col gap-2">
                        <div className="flex flex-wrap gap-1.5">
                          {evaluationDimensions.map((dimension) => (
                            <Badge key={dimension.name} variant="outline" size="sm">
                              <span>{dimension.name}</span>
                              {dimension.score !== undefined ? (
                                <span className="font-mono tabular-nums text-muted-foreground">
                                  {formatDimensionBadgeScore(dimension.score)}
                                </span>
                              ) : null}
                            </Badge>
                          ))}
                        </div>

                        {dimensionsWithReasons.length > 0 ? (
                          <details className="rounded-lg border border-border/70 px-3.5 py-2 text-xs">
                            <summary className="cursor-pointer font-medium text-muted-foreground select-none hover:text-foreground">
                              {gt`View dimension details`}
                            </summary>
                            <dl className="mt-2 divide-y divide-border/60 border-t border-border/60">
                              {dimensionsWithReasons.map((dimension) => (
                                <div key={dimension.name} className="flex flex-col gap-0.5 py-2">
                                  <dt className="flex items-baseline justify-between gap-3">
                                    <span className="font-medium text-foreground">
                                      {dimension.score !== undefined
                                        ? `${dimension.name} (${formatEvaluationScore(dimension.score)})`
                                        : dimension.name}
                                    </span>
                                  </dt>
                                  <dd className="text-muted-foreground">{dimension.reason}</dd>
                                </div>
                              ))}
                            </dl>
                          </details>
                        ) : null}
                      </div>
                    ) : null}

                    {preview.evaluation.flags && preview.evaluation.flags.length > 0 ? (
                      <div className="flex flex-wrap gap-1.5 pt-0.5">
                        {preview.evaluation.flags.map((flag) => (
                          <Badge
                            key={flag}
                            variant={
                              preview.evaluation?.verdict === "warning" ? "error" : "warning"
                            }
                            size="sm"
                          >
                            {flag}
                          </Badge>
                        ))}
                      </div>
                    ) : null}
                  </div>
                ) : null}

                {riskSummary.hasExecutableScripts ? (
                  <Alert variant="warning" size="compact">
                    <AlertTriangleIcon aria-hidden="true" />
                    <AlertDescription>
                      {riskSummary.scriptCount > 0
                        ? gt`Contains ${plural({ count: riskSummary.scriptCount }, { one: part`${{ count: riskSummary.scriptCount }} executable script`, other: part`${{ count: riskSummary.scriptCount }} executable scripts` })}. Review package files before installing.`
                        : gt`Contains executable scripts. Review package files before installing.`}
                    </AlertDescription>
                  </Alert>
                ) : null}

                <div className="flex flex-wrap items-center gap-2">
                  {riskSummary.hasExecutableScripts ? (
                    <Badge variant="warning" size="sm">
                      {gt`Executable scripts`}
                    </Badge>
                  ) : null}
                  {riskSummary.hasHooks ? (
                    <Badge variant="warning" size="sm">
                      {gt`Hooks`}
                    </Badge>
                  ) : null}
                  {riskSummary.hasAllowedTools ? (
                    <Badge variant="outline" size="sm">
                      <span className="font-mono">allowed-tools</span>
                    </Badge>
                  ) : null}
                  {riskSummary.hasContextFork ? (
                    <Badge variant="outline" size="sm">
                      {/* oxlint-disable-next-line t3code/no-untranslated-copy -- SKILL.md frontmatter capability key */}
                      <span className="font-mono">context: fork</span>
                    </Badge>
                  ) : null}
                  {!riskSummary.hasExecutableScripts &&
                  !riskSummary.hasHooks &&
                  !riskSummary.hasAllowedTools &&
                  !riskSummary.hasContextFork ? (
                    <span className="text-xs text-muted-foreground">
                      {gt`Standard prompt instructions (no executable scripts or hooks detected).`}
                    </span>
                  ) : null}
                </div>

                {preview.capabilities.allowedTools &&
                preview.capabilities.allowedTools.length > 0 ? (
                  <p className="text-xs text-muted-foreground">
                    <T>
                      Requested tools:{" "}
                      <span className="font-mono text-foreground">
                        <Var>{preview.capabilities.allowedTools.join(", ")}</Var>
                      </span>
                    </T>
                  </p>
                ) : null}
              </section>

              <section className="flex flex-col gap-5 py-6">
                <h3 className="text-sm font-medium text-foreground">{gt`Install configuration`}</h3>

                <div className="flex flex-col gap-4">
                  <div
                    role="group"
                    aria-label={gt`Propagation policy`}
                    className="grid grid-cols-1 gap-2 sm:grid-cols-[140px_minmax(0,1fr)] sm:items-start sm:gap-6"
                  >
                    <span className="text-xs font-medium text-muted-foreground sm:pt-1.5">
                      {gt`Propagation policy`}
                    </span>
                    <div className="flex min-w-0 flex-col gap-2.5">
                      <div className={SKILL_SEGMENT_TRACK_CLASS}>
                        {(
                          [
                            { value: "local-only", label: gt`Only this environment` },
                            { value: "selected-environments", label: gt`Selected environments` },
                            { value: "trusted-all", label: gt`All trusted environments` },
                          ] as const
                        ).map((option) => {
                          const active = propagationMode === option.value;
                          return (
                            <button
                              key={option.value}
                              type="button"
                              aria-pressed={active}
                              disabled={installing}
                              onClick={() => setPropagationMode(option.value)}
                              className={skillSegmentClass(active)}
                            >
                              {option.label}
                            </button>
                          );
                        })}
                      </div>

                      {propagationMode === "local-only" ? (
                        <p data-privacy="project" className="text-xs text-muted-foreground">
                          {gt`Stays isolated on ${{ environment: environmentLabel }} and will not propagate to other environments.`}
                        </p>
                      ) : null}

                      {propagationMode === "selected-environments" ? (
                        <div className="flex flex-col gap-2">
                          <div className="flex flex-wrap gap-2">
                            {envOptions.map((env) => {
                              const selected = propagationEnvIds.includes(env.environmentId);
                              return (
                                <button
                                  key={env.environmentId}
                                  type="button"
                                  aria-pressed={selected}
                                  disabled={installing}
                                  data-privacy="project"
                                  onClick={() =>
                                    setPropagationEnvIds((current) =>
                                      toggleIdInList(current, env.environmentId),
                                    )
                                  }
                                  className={skillChoiceChipClass(selected)}
                                >
                                  {selected ? (
                                    <CheckIcon
                                      className="size-3 shrink-0 text-foreground/75"
                                      aria-hidden="true"
                                    />
                                  ) : null}
                                  <span>{env.label}</span>
                                </button>
                              );
                            })}
                          </div>
                          {hasEmptySelectedPropagation ? (
                            <p role="alert" className="text-xs text-warning-foreground">
                              {gt`Select at least one environment for propagation.`}
                            </p>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  </div>

                  {propagationMode !== "local-only" ? (
                    <div
                      role="group"
                      aria-label={gt`Environment scope`}
                      className="grid grid-cols-1 gap-2 sm:grid-cols-[140px_minmax(0,1fr)] sm:items-start sm:gap-6"
                    >
                      <span className="text-xs font-medium text-muted-foreground sm:pt-1.5">
                        {gt`Environment scope`}
                      </span>
                      <div className="flex min-w-0 flex-col gap-2">
                        <div className="flex flex-wrap gap-2">
                          <button
                            type="button"
                            aria-pressed={envScopeMode === "all"}
                            disabled={installing}
                            onClick={() => setEnvScopeMode("all")}
                            className={skillChoiceChipClass(envScopeMode === "all")}
                          >
                            {envScopeMode === "all" ? (
                              <CheckIcon
                                className="size-3 shrink-0 text-foreground/75"
                                aria-hidden="true"
                              />
                            ) : null}
                            <span>{gt`All environments`}</span>
                          </button>
                          {envOptions.map((env) => {
                            const selected =
                              envScopeMode === "selected" &&
                              envScopeIds.includes(env.environmentId);
                            return (
                              <button
                                key={env.environmentId}
                                type="button"
                                aria-pressed={selected}
                                disabled={installing}
                                data-privacy="project"
                                onClick={() => {
                                  if (envScopeMode === "all") {
                                    setEnvScopeMode("selected");
                                    setEnvScopeIds([env.environmentId]);
                                    return;
                                  }
                                  setEnvScopeIds((current) =>
                                    toggleIdInList(current, env.environmentId),
                                  );
                                }}
                                className={skillChoiceChipClass(selected)}
                              >
                                {selected ? (
                                  <CheckIcon
                                    className="size-3 shrink-0 text-foreground/75"
                                    aria-hidden="true"
                                  />
                                ) : null}
                                <span>{env.label}</span>
                              </button>
                            );
                          })}
                        </div>
                        {envScopeMode === "selected" && envScopeIds.length === 0 ? (
                          <p className="text-xs text-warning-foreground">
                            {gt`No environments selected; this skill will stay inactive until at least one environment is chosen.`}
                          </p>
                        ) : null}
                      </div>
                    </div>
                  ) : null}

                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-[140px_minmax(0,1fr)] sm:items-start sm:gap-6">
                    <span className="text-xs font-medium text-muted-foreground sm:pt-1.5">
                      {gt`Tag group scope`}
                    </span>
                    <div className="flex min-w-0 flex-col gap-2">
                      <div className="flex flex-wrap gap-2">
                        <button
                          type="button"
                          aria-pressed={tagScopeMode === "all"}
                          disabled={installing}
                          onClick={() => setTagScopeMode("all")}
                          className={skillChoiceChipClass(tagScopeMode === "all")}
                        >
                          {tagScopeMode === "all" ? (
                            <CheckIcon
                              className="size-3 shrink-0 text-foreground/75"
                              aria-hidden="true"
                            />
                          ) : null}
                          <span>{gt`All projects`}</span>
                        </button>
                        {tagOptions.map((tag) => {
                          const selected =
                            tagScopeMode === "selected" && normalizedTagScopeIds.includes(tag.id);
                          const tagEntity = tagRegistry.activeTagsById.get(tag.id);
                          return (
                            <button
                              key={tag.id}
                              type="button"
                              aria-pressed={selected}
                              disabled={installing}
                              onClick={() => {
                                if (tagScopeMode === "all") {
                                  setTagScopeMode("selected");
                                  setTagScopeIds([tag.id]);
                                  return;
                                }
                                setTagScopeIds(toggleIdInList(normalizedTagScopeIds, tag.id));
                              }}
                              className={skillChoiceChipClass(selected)}
                            >
                              {selected ? (
                                <CheckIcon
                                  className="size-3 shrink-0 text-foreground/75"
                                  aria-hidden="true"
                                />
                              ) : null}
                              <SkillTagChipContent label={tag.label} icon={tagEntity?.icon} />
                            </button>
                          );
                        })}
                      </div>
                      {tagScopeMode === "selected" && normalizedTagScopeIds.length === 0 ? (
                        <p className="text-xs text-warning-foreground">
                          {gt`No tag groups selected; this skill will stay inactive until a tag group is chosen.`}
                        </p>
                      ) : null}
                    </div>
                  </div>

                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-[140px_minmax(0,1fr)] sm:items-center sm:gap-6">
                    <span className="text-xs font-medium text-muted-foreground">
                      {gt`Update policy`}
                    </span>
                    <div className="w-44">
                      <Select
                        value={updatePolicy}
                        disabled={installing}
                        onValueChange={(next) => {
                          if (next === "notify" || next === "automatic" || next === "pinned") {
                            setUpdatePolicy(next);
                          }
                        }}
                      >
                        <SelectTrigger size="sm" aria-label={gt`Update policy`}>
                          <SelectValue>{updatePolicyLabels[updatePolicy]}</SelectValue>
                        </SelectTrigger>
                        <SelectPopup alignItemWithTrigger={false}>
                          {(["notify", "automatic", "pinned"] as const).map((option) => (
                            <SelectItem key={option} value={option}>
                              {updatePolicyLabels[option]}
                            </SelectItem>
                          ))}
                        </SelectPopup>
                      </Select>
                    </div>
                  </div>
                </div>
              </section>

              <section className="flex flex-col gap-4 pt-6">
                <div
                  role="tablist"
                  aria-label={gt`Preview content`}
                  className="flex shrink-0 items-center gap-6 border-b border-border/70"
                >
                  {contentTabs.map((tab, index) => {
                    const selected = contentTab === tab.id;
                    return (
                      <button
                        key={tab.id}
                        type="button"
                        role="tab"
                        id={`${tabsId}-${tab.id}`}
                        aria-selected={selected}
                        aria-controls={`${tabsId}-${tab.id}-panel`}
                        tabIndex={selected ? 0 : -1}
                        onClick={() => setContentTab(tab.id)}
                        onKeyDown={(event) => {
                          const offset =
                            event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
                          if (!offset) return;
                          event.preventDefault();
                          const nextIndex =
                            (index + offset + contentTabs.length) % contentTabs.length;
                          setContentTab(contentTabs[nextIndex]!.id);
                          (
                            event.currentTarget.parentElement?.children[nextIndex] as
                              | HTMLElement
                              | undefined
                          )?.focus();
                        }}
                        className={cn(
                          "-mb-px shrink-0 cursor-pointer border-b-2 pb-2.5 text-sm font-medium whitespace-nowrap transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                          selected
                            ? "border-foreground text-foreground"
                            : "border-transparent text-muted-foreground hover:text-foreground",
                        )}
                      >
                        {tab.label}
                      </button>
                    );
                  })}
                </div>

                {contentTab === "skill-md" ? (
                  <div
                    role="tabpanel"
                    id={`${tabsId}-skill-md-panel`}
                    aria-labelledby={`${tabsId}-skill-md`}
                    className="flex flex-col gap-2"
                  >
                    <pre className="max-h-104 overflow-auto rounded-xl border border-border/80 bg-muted/30 p-4 font-mono text-xs leading-relaxed whitespace-pre-wrap wrap-anywhere text-foreground">
                      {preview.skillMdText}
                    </pre>
                    {preview.skillMdTruncated ? (
                      <p className="text-xs text-muted-foreground">
                        {gt`SKILL.md preview truncated for length.`}
                      </p>
                    ) : null}
                  </div>
                ) : (
                  <div
                    role="tabpanel"
                    id={`${tabsId}-files-panel`}
                    aria-labelledby={`${tabsId}-files`}
                    className="flex flex-col gap-2"
                  >
                    <p className="text-xs tabular-nums text-muted-foreground">
                      {gt`${plural({ count: preview.files.length }, { one: part`${{ count: preview.files.length }} file`, other: part`${{ count: preview.files.length }} files` })} · ${{ size: formatByteSize(preview.totalBytes) }}`}
                    </p>
                    <div className="divide-y divide-border/60 border-t border-b border-border/60">
                      {preview.files.map((file) => (
                        <div
                          key={file.path}
                          className="flex items-center justify-between gap-3 py-2.5 text-xs"
                        >
                          <div className="flex min-w-0 items-center gap-2">
                            {file.isScript ? (
                              <FileCode2Icon
                                className="size-3.5 shrink-0 text-warning"
                                aria-hidden="true"
                              />
                            ) : (
                              <FileTextIcon
                                className="size-3.5 shrink-0 text-muted-foreground"
                                aria-hidden="true"
                              />
                            )}
                            <span className="truncate font-mono text-foreground">{file.path}</span>
                            {file.isScript ? (
                              <Badge variant="warning" size="sm">
                                {gt`Script`}
                              </Badge>
                            ) : null}
                          </div>
                          <span className="shrink-0 font-mono tabular-nums text-muted-foreground">
                            {formatByteSize(file.sizeBytes)}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </section>
            </div>
          ) : null}
        </div>
      </div>

      {showFooter ? (
        <footer
          className={cn(
            "shrink-0 border-t border-border/70 px-6 py-3.5 sm:px-8 sm:py-4",
            hideTitle ? "bg-popover" : "bg-background",
          )}
        >
          <div className="mx-auto flex w-full max-w-3xl flex-col gap-3">
            {candidateChanged ? (
              <Alert variant="warning">
                <AlertTriangleIcon aria-hidden="true" />
                <AlertDescription>
                  {gt`The upstream skill package changed after preview. Reload the preview and verify the new digest before installing.`}
                </AlertDescription>
                <AlertAction>
                  <Button size="xs" variant="default" onClick={handleReloadPreview}>
                    {gt`Reload preview`}
                  </Button>
                </AlertAction>
              </Alert>
            ) : null}

            {installError !== null ? (
              <Alert variant="error" size="compact">
                <AlertTriangleIcon aria-hidden="true" />
                <AlertDescription>{installError}</AlertDescription>
              </Alert>
            ) : null}

            {installedSkillKey !== null ? (
              <Alert variant="success" size="compact">
                <CheckCircle2Icon aria-hidden="true" />
                <AlertDescription>
                  {gt`Installed ${{ name: preview.declaredName }} on ${{ environment: environmentLabel }}. Reload preview to install again with different settings.`}
                </AlertDescription>
                {onViewInstalledSkill ? (
                  <AlertAction>
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() => onViewInstalledSkill(installedSkillKey)}
                    >
                      {gt`View in My Skills`}
                    </Button>
                  </AlertAction>
                ) : null}
              </Alert>
            ) : null}

            <div className="flex flex-wrap items-center justify-between gap-3">
              <span
                data-privacy="project"
                className="font-mono text-xs tabular-nums text-muted-foreground"
              >
                {gt`Target: ${{ environment: environmentLabel }} · ${{ digest: preview.digest.slice(0, 12) }}`}
              </span>
              <div className="flex items-center gap-2">
                <Button
                  size="sm"
                  variant={previewConsumed ? "outline" : "ghost"}
                  disabled={loading || installing}
                  onClick={handleReloadPreview}
                >
                  <RefreshCwIcon />
                  {previewConsumed ? gt`Reload preview` : gt`Refresh`}
                </Button>
                <Button
                  size="sm"
                  variant="default"
                  disabled={
                    !canInstall ||
                    loading ||
                    installing ||
                    candidateChanged ||
                    previewConsumed ||
                    hasEmptySelectedPropagation
                  }
                  onClick={() => void handleConfirmInstall()}
                >
                  {installing
                    ? gt`Installing...`
                    : previewConsumed
                      ? gt`Installed`
                      : installedMatch.installed
                        ? gt`Reinstall / Update`
                        : gt`Confirm install`}
                </Button>
              </div>
            </div>
          </div>
        </footer>
      ) : null}
    </div>
  );
}
