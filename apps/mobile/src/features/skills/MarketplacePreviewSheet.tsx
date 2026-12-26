import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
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
  SkillPropagationPolicy,
  SkillScope,
  SkillUpdatePolicy,
  TagId,
} from "@t3tools/contracts";
import { part, plural, useGT, useLocale, useMessages } from "gt-react-native";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Chip } from "../../components/ui/Chip";
import { ControlPill } from "../../components/ui/ControlPill";
import { ErrorBanner } from "../../components/ui/ErrorBanner";
import { Menu } from "../../components/ui/Menu";
import { Notice } from "../../components/ui/Notice";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { Sheet } from "../../components/ui/Sheet";
import { SheetScrollView } from "../../components/ui/SheetScrollView";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { useSkillActions } from "../../state/skills";
import {
  formatMarketplaceByteSize,
  formatMarketplaceEvaluationScore,
  formatMarketplaceSourceLabel,
  formatMarketplaceVersionLabel,
  hasEmptySelectedPropagation,
  isMarketplaceCandidateChangedError,
  marketplaceItemKey,
  resolveInitialMarketplacePropagationEnvironmentIds,
  selectLocalizedMarketplaceDescription,
  shortMarketplaceDigest,
  toggleIdInList,
  toSafeMarketplaceExternalUrl,
  type MobileSkillEnvironmentSummary,
} from "./skillsMobile.logic";

type PreviewContentTab = "skill-md" | "files";
type MarketplaceInstallPolicy = Exclude<SkillUpdatePolicy, "manual">;

type PillTone = "accent" | "warning" | "danger" | "muted";

function PreviewPill(props: { readonly label: string; readonly tone: PillTone }) {
  const containerClassName =
    props.tone === "danger"
      ? "bg-danger"
      : props.tone === "warning"
        ? "bg-warning"
        : props.tone === "accent"
          ? "bg-update"
          : "bg-subtle";
  const textClassName =
    props.tone === "danger"
      ? "text-danger-foreground"
      : props.tone === "warning"
        ? "text-warning-foreground"
        : props.tone === "accent"
          ? "text-update-foreground"
          : "text-foreground-muted";
  return (
    <View className={`shrink-0 rounded-full px-2.5 py-0.5 ${containerClassName}`}>
      <Text className={`text-xs font-t3-medium ${textClassName}`}>{props.label}</Text>
    </View>
  );
}

function EvaluationVerdictPill(props: {
  readonly verdict: MarketplaceSecurityEvaluation["verdict"];
}) {
  const gt = useGT();
  switch (props.verdict) {
    case "safe":
      return <PreviewPill label={gt`Safe`} tone="accent" />;
    case "caution":
      return <PreviewPill label={gt`Caution`} tone="warning" />;
    case "warning":
      return <PreviewPill label={gt`Warning`} tone="danger" />;
    case "unknown":
      return <PreviewPill label={gt`Unknown`} tone="muted" />;
  }
}

interface MarketplacePreviewSheetProps {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly summary: MarketplaceSkillSummary;
  readonly connectedEnvironments: ReadonlyArray<MobileSkillEnvironmentSummary>;
  readonly environmentLabels: ReadonlyMap<EnvironmentId, string>;
  readonly tagRegistry: Pick<MergedTagRegistry, "tags" | "tagsById" | "activeTagsById">;
  readonly installedMatch: MarketplaceInstalledSkillMatch;
  readonly canInstall: boolean;
  readonly onClose: () => void;
  readonly onPreviewLoaded?: (preview: MarketplacePreview) => void;
  readonly onInstalled?: (
    result: MarketplaceInstallResult,
    summary: MarketplaceSkillSummary,
  ) => void;
  readonly onViewInstalledSkill?: (skillKey: string) => void;
}

function MarketplacePreviewSheetContent(
  props: MarketplacePreviewSheetProps & {
    readonly onInstallingChange: (installing: boolean) => void;
  },
) {
  const gt = useGT();
  const locale = useLocale();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const actions = useSkillActions();
  const {
    environmentId,
    environmentLabel,
    summary,
    connectedEnvironments,
    environmentLabels,
    tagRegistry,
    installedMatch,
    canInstall,
    onPreviewLoaded,
    onInstalled,
    onViewInstalledSkill,
    onInstallingChange,
  } = props;

  const initialPropagation = resolveMarketplaceDefaultPropagation(summary.ref.kind, environmentId);
  const [previewNonce, setPreviewNonce] = useState(0);
  const [settledPreviewKey, setSettledPreviewKey] = useState<string | null>(null);
  const [preview, setPreview] = useState<MarketplacePreview | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [contentTab, setContentTab] = useState<PreviewContentTab>("skill-md");
  const [showDimensionDetails, setShowDimensionDetails] = useState(false);

  const [propagationMode, setPropagationMode] = useState<SkillPropagationPolicy["mode"]>(
    initialPropagation.mode,
  );
  const [propagationEnvIds, setPropagationEnvIds] = useState<ReadonlyArray<EnvironmentId>>(() =>
    resolveInitialMarketplacePropagationEnvironmentIds(
      initialPropagation,
      environmentId,
      connectedEnvironments,
    ),
  );
  const [envScopeMode, setEnvScopeMode] = useState<"all" | "selected">("all");
  const [envScopeIds, setEnvScopeIds] = useState<ReadonlyArray<EnvironmentId>>([environmentId]);
  const [tagScopeMode, setTagScopeMode] = useState<"all" | "selected">("all");
  const [tagScopeIds, setTagScopeIds] = useState<ReadonlyArray<TagId>>([]);
  const [updatePolicy, setUpdatePolicy] = useState<MarketplaceInstallPolicy>("notify");

  const [installing, setInstalling] = useState(false);
  const [consumedPreviewId, setConsumedPreviewId] = useState<string | null>(null);
  const [candidateChanged, setCandidateChanged] = useState(false);
  const [installError, setInstallError] = useState<string | null>(null);

  const requestSeqRef = useRef(0);
  const abortControllerRef = useRef<AbortController | null>(null);

  const previewRequestKey = `${environmentId}\0${marketplaceItemKey(summary)}\0${previewNonce}`;
  const loading = canInstall && settledPreviewKey !== previewRequestKey;

  const runMarketplacePreview = useEffectEvent(
    (targetEnvId: EnvironmentId, ref: MarketplaceSkillSummary["ref"], signal: AbortSignal) =>
      actions.marketplacePreview(
        {
          environmentId: targetEnvId,
          input: { ref },
        },
        { signal },
      ),
  );

  const formatPreviewFailure = useEffectEvent((interrupted: boolean, cause: unknown): string =>
    interrupted
      ? gt`Preview request was interrupted. Tap Retry to try again.`
      : (errorDisplayMessage(cause, m) ?? gt`Could not load a preview for this skill.`),
  );

  const notifyPreviewLoaded = useEffectEvent((loaded: MarketplacePreview) => {
    onPreviewLoaded?.(loaded);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads digest-locked marketplace preview on open or explicit reload with sequence and AbortController race guard
  useEffect(() => {
    if (!canInstall) return;
    requestSeqRef.current += 1;
    const seq = requestSeqRef.current;
    abortControllerRef.current?.abort();
    const controller = new AbortController();
    abortControllerRef.current = controller;

    void runMarketplacePreview(environmentId, summary.ref, controller.signal).then((result) => {
      if (requestSeqRef.current !== seq || controller.signal.aborted) return;
      setSettledPreviewKey(previewRequestKey);
      if (result._tag === "Success") {
        setPreview(result.value);
        setPreviewError(null);
        setCandidateChanged(false);
        setInstallError(null);
        setConsumedPreviewId(null);
        notifyPreviewLoaded(result.value);
        return;
      }
      const interrupted = isAtomCommandInterrupted(result);
      setPreview(null);
      setPreviewError(
        formatPreviewFailure(interrupted, interrupted ? null : squashAtomCommandFailure(result)),
      );
    });

    return () => {
      requestSeqRef.current += 1;
      abortControllerRef.current?.abort();
      abortControllerRef.current = null;
    };
  }, [canInstall, environmentId, previewRequestKey, summary.ref]);

  const handleReloadPreview = () => {
    if (!canInstall || installing) return;
    setPreviewError(null);
    setCandidateChanged(false);
    setInstallError(null);
    setConsumedPreviewId(null);
    setShowDimensionDetails(false);
    setPreviewNonce((current) => current + 1);
  };

  const displayDescription = selectLocalizedMarketplaceDescription(
    {
      description: preview?.description || summary.description,
      descriptionZh: summary.descriptionZh,
    },
    locale,
  );
  const sourceDisplayLabel = formatMarketplaceSourceLabel(
    {
      kind: preview?.sourceKind ?? summary.sourceKind,
      label: preview?.sourceLabel ?? summary.sourceLabel,
    },
    m,
  );
  const versionText = formatMarketplaceVersionLabel(preview?.versionLabel ?? summary.version);
  const safeHomepageUrl = toSafeMarketplaceExternalUrl(summary.homepageUrl);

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

  const previewConsumed = preview !== null && consumedPreviewId === preview.previewId;
  const emptySelectedPropagation = hasEmptySelectedPropagation(propagationMode, propagationEnvIds);
  const existingInstalledKey =
    installedMatch.installed && installedMatch.skillId !== null
      ? installedMatch.scopeKind === "local-only"
        ? `local:${environmentId}:${installedMatch.skillId}`
        : `shared:${installedMatch.skillId}`
      : null;

  const riskSummary = preview !== null ? classifyMarketplacePreviewRisks(preview) : null;

  const updatePolicyLabel = (value: MarketplaceInstallPolicy): string => {
    switch (value) {
      case "notify":
        return gt`Notify`;
      case "automatic":
        return gt`Auto`;
      case "pinned":
        return gt({ context: "skill update policy, lock version" })`Pin`;
    }
  };

  const handleConfirmInstall = async () => {
    if (
      !canInstall ||
      preview === null ||
      loading ||
      installing ||
      candidateChanged ||
      consumedPreviewId === preview.previewId ||
      emptySelectedPropagation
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
    onInstallingChange(true);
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
    onInstallingChange(false);

    if (result._tag === "Success") {
      setConsumedPreviewId(preview.previewId);
      onInstalled?.(result.value, summary);
      return;
    }

    if (isAtomCommandInterrupted(result)) return;

    const squashed = squashAtomCommandFailure(result);
    const detail = errorDisplayMessage(squashed, m);
    if (isMarketplaceCandidateChangedError(squashed, detail)) {
      setCandidateChanged(true);
      return;
    }

    setInstallError(detail ?? gt`Could not install this skill.`);
  };

  return (
    <View className="flex-1">
      <SheetScrollView
        className="flex-1"
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
        contentContainerClassName="gap-5 px-5 pt-4 pb-6"
      >
        <View className="gap-2.5 border-b border-border-subtle pb-4">
          <View className="flex-row flex-wrap items-center gap-2">
            <PreviewPill label={sourceDisplayLabel} tone="muted" />
            {summary.verified ? <PreviewPill label={gt`Verified`} tone="accent" /> : null}
            {preview !== null ? (
              <View className="flex-row items-center gap-1 rounded-full bg-subtle px-2.5 py-0.5">
                <SymbolView name="lock" size={11} tintColorClassName="accent-icon-muted" />
                <Text className="font-mono text-xs text-foreground-muted">
                  {shortMarketplaceDigest(preview.digest)}
                </Text>
              </View>
            ) : null}
          </View>

          <View className="flex-row flex-wrap items-center gap-2">
            {versionText !== null ? (
              <Text className="font-mono text-xs text-foreground-muted">{versionText}</Text>
            ) : null}
            {summary.author ? (
              <Text className="text-xs text-foreground-muted">{summary.author}</Text>
            ) : null}
            {safeHomepageUrl !== null ? (
              <Pressable
                accessibilityRole="link"
                accessibilityLabel={gt`Open upstream page`}
                hitSlop={8}
                onPress={() => void tryOpenExternalUrl(safeHomepageUrl)}
                className="min-h-9 flex-row items-center gap-1 py-1.5 active:opacity-60"
              >
                <Text className="text-xs font-t3-medium text-primary-text">{gt`Upstream`}</Text>
                <SymbolView name="safari" size={12} tintColorClassName="accent-primary" />
              </Pressable>
            ) : null}
          </View>

          {preview !== null ? (
            <Text className="text-xs text-foreground-muted">
              {gt`Digest locked to ${{ digest: shortMarketplaceDigest(preview.digest) }} · installation verifies exact package integrity.`}
            </Text>
          ) : null}

          {displayDescription.length > 0 ? (
            <Text className="text-sm text-foreground">{displayDescription}</Text>
          ) : null}

          {existingInstalledKey !== null && onViewInstalledSkill ? (
            <View className="flex-row flex-wrap items-center justify-between gap-2 pt-1">
              <Text className="min-w-0 flex-1 text-xs text-foreground-muted">
                {installedMatch.installedOnTargetEnv
                  ? gt`Already installed on ${{ environment: environmentLabel }}.`
                  : gt`Already synced on another environment.`}
              </Text>
              <Button
                label={gt`View in My skills`}
                tone="secondary"
                size="inline"
                onPress={() => onViewInstalledSkill(existingInstalledKey)}
              />
            </View>
          ) : null}
        </View>

        {!canInstall ? (
          <Notice
            tone="warning"
            icon="exclamationmark.triangle"
            message={gt`Provider management permission is required on ${{ environment: environmentLabel }} to preview and install marketplace skills.`}
          />
        ) : loading ? (
          <View className="flex-row items-center gap-2.5 py-8">
            <AppActivityIndicator size="small" />
            <Text className="text-sm text-foreground-muted">
              {gt`Loading digest-locked package preview…`}
            </Text>
          </View>
        ) : previewError !== null ? (
          <View className="gap-3">
            <ErrorBanner message={previewError} />
            <View className="self-start">
              <Button
                label={gt`Retry`}
                icon="arrow.clockwise"
                tone="secondary"
                size="compact"
                onPress={handleReloadPreview}
              />
            </View>
          </View>
        ) : preview !== null && riskSummary !== null ? (
          <>
            <View className="gap-3 border-b border-border-subtle pb-5">
              <View className="flex-row items-center justify-between gap-2">
                <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
                  {gt`Security & capabilities`}
                </Text>
                {riskSummary.riskLevel === "high" ? (
                  <PreviewPill label={gt`Security warning`} tone="danger" />
                ) : riskSummary.riskLevel === "caution" ? (
                  <PreviewPill
                    label={gt({ context: "skill security audit risk level" })`Review required`}
                    tone="warning"
                  />
                ) : (
                  <PreviewPill label={gt`Low risk`} tone="accent" />
                )}
              </View>

              {preview.evaluation !== undefined ? (
                <View className="gap-2.5">
                  <View className="flex-row items-center justify-between gap-2">
                    <View className="flex-row items-center gap-2">
                      <Text className="text-xs font-t3-semibold text-foreground">
                        {preview.evaluation.provider === "skillhub-trace"
                          ? gt`Tencent TRACE`
                          : gt`ClawHub Moderation`}
                      </Text>
                      <EvaluationVerdictPill verdict={preview.evaluation.verdict} />
                    </View>
                    {preview.evaluation.overallScore !== undefined ? (
                      <Text className="font-mono text-xs font-t3-medium text-foreground">
                        {gt`Score ${{ score: formatMarketplaceEvaluationScore(preview.evaluation.overallScore) }}`}
                      </Text>
                    ) : null}
                  </View>

                  {preview.evaluation.summary ? (
                    <Text className="text-xs text-foreground-muted">
                      {preview.evaluation.summary}
                    </Text>
                  ) : null}

                  {preview.evaluation.dimensions && preview.evaluation.dimensions.length > 0 ? (
                    <View className="gap-2">
                      <View className="flex-row flex-wrap gap-1.5">
                        {preview.evaluation.dimensions.map((dimension) => (
                          <View
                            key={dimension.name}
                            className="flex-row items-center gap-1 rounded-full bg-subtle px-2.5 py-0.5"
                          >
                            <Text className="text-xs font-t3-medium text-foreground">
                              {dimension.name}
                            </Text>
                            {dimension.score !== undefined ? (
                              <Text className="font-mono text-xs text-foreground-muted">
                                {formatMarketplaceEvaluationScore(dimension.score)}
                              </Text>
                            ) : null}
                          </View>
                        ))}
                      </View>
                      {preview.evaluation.dimensions.some((dimension) =>
                        Boolean(dimension.reason),
                      ) ? (
                        <View className="gap-1.5">
                          <View className="self-start">
                            <Button
                              label={
                                showDimensionDetails
                                  ? gt`Hide dimension details`
                                  : gt`View dimension details`
                              }
                              tone="text"
                              size="inline"
                              onPress={() => setShowDimensionDetails((current) => !current)}
                            />
                          </View>
                          {showDimensionDetails ? (
                            <View>
                              {preview.evaluation.dimensions.map((dimension) => (
                                <View
                                  key={dimension.name}
                                  className="flex-row items-start justify-between gap-3 border-t border-border-subtle py-2"
                                >
                                  <View className="min-w-0 flex-1 gap-0.5">
                                    <Text className="text-xs font-t3-medium text-foreground">
                                      {dimension.name}
                                    </Text>
                                    {dimension.reason ? (
                                      <Text className="text-xs text-foreground-muted">
                                        {dimension.reason}
                                      </Text>
                                    ) : null}
                                  </View>
                                  {dimension.score !== undefined ? (
                                    <Text className="shrink-0 font-mono text-xs text-foreground-muted">
                                      {formatMarketplaceEvaluationScore(dimension.score)}
                                    </Text>
                                  ) : null}
                                </View>
                              ))}
                            </View>
                          ) : null}
                        </View>
                      ) : null}
                    </View>
                  ) : null}

                  {preview.evaluation.flags && preview.evaluation.flags.length > 0 ? (
                    <View className="flex-row flex-wrap gap-1.5">
                      {preview.evaluation.flags.map((flag) => (
                        <PreviewPill
                          key={flag}
                          label={flag}
                          tone={preview.evaluation?.verdict === "warning" ? "danger" : "warning"}
                        />
                      ))}
                    </View>
                  ) : null}
                </View>
              ) : null}

              {riskSummary.hasExecutableScripts ? (
                <Notice
                  tone="warning"
                  icon="exclamationmark.triangle"
                  message={
                    riskSummary.scriptCount > 0
                      ? gt`Contains ${plural({ count: riskSummary.scriptCount }, { one: part`${{ count: riskSummary.scriptCount }} executable script`, other: part`${{ count: riskSummary.scriptCount }} executable scripts` })}. Review package files before installing.`
                      : gt`Contains executable scripts. Review package files before installing.`
                  }
                />
              ) : null}

              <View className="flex-row flex-wrap items-center gap-2">
                {riskSummary.hasExecutableScripts ? (
                  <PreviewPill
                    label={
                      riskSummary.scriptCount > 0
                        ? gt`${plural({ count: riskSummary.scriptCount }, { one: part`${{ count: riskSummary.scriptCount }} script`, other: part`${{ count: riskSummary.scriptCount }} scripts` })}`
                        : gt`Executable scripts`
                    }
                    tone="warning"
                  />
                ) : null}
                {riskSummary.hasHooks ? <PreviewPill label={gt`Hooks`} tone="warning" /> : null}
                {riskSummary.hasAllowedTools ? (
                  <PreviewPill label="allowed-tools" tone="muted" />
                ) : null}
                {riskSummary.hasContextFork ? (
                  // oxlint-disable-next-line t3code/no-untranslated-copy -- SKILL.md frontmatter capability key
                  <PreviewPill label="context: fork" tone="muted" />
                ) : null}
                {!riskSummary.hasExecutableScripts &&
                !riskSummary.hasHooks &&
                !riskSummary.hasAllowedTools &&
                !riskSummary.hasContextFork ? (
                  <Text className="text-xs text-foreground-muted">
                    {gt`Standard prompt instructions (no executable scripts or hooks detected).`}
                  </Text>
                ) : null}
              </View>

              {preview.capabilities.allowedTools && preview.capabilities.allowedTools.length > 0 ? (
                <Text className="text-xs text-foreground-muted">
                  {gt`Requested tools: ${{ tools: preview.capabilities.allowedTools.join(", ") }}`}
                </Text>
              ) : null}
            </View>

            <View className="gap-4 border-b border-border-subtle pb-5">
              <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
                {gt`Install configuration`}
              </Text>

              <View className="gap-2">
                <Text className="text-xs font-t3-medium text-foreground">
                  {gt`Propagation policy`}
                </Text>
                <View className="flex-row flex-wrap gap-2">
                  {(
                    [
                      { value: "local-only", label: gt`Only this environment` },
                      { value: "selected-environments", label: gt`Selected environments` },
                      { value: "trusted-all", label: gt`All trusted environments` },
                    ] as const
                  ).map((option) => (
                    <Chip
                      key={option.value}
                      label={option.label}
                      selected={propagationMode === option.value}
                      disabled={installing}
                      onPress={() => setPropagationMode(option.value)}
                    />
                  ))}
                </View>

                {propagationMode === "local-only" ? (
                  <Text className="text-xs text-foreground-muted">
                    {gt`Stays isolated on ${{ environment: environmentLabel }} and will not propagate to other environments.`}
                  </Text>
                ) : null}

                {propagationMode === "selected-environments" ? (
                  <View className="gap-2 pt-1">
                    <View className="flex-row flex-wrap gap-2">
                      {envOptions.map((env) => (
                        <Chip
                          key={env.environmentId}
                          label={env.label}
                          selected={propagationEnvIds.includes(env.environmentId)}
                          disabled={installing}
                          onPress={() =>
                            setPropagationEnvIds((current) =>
                              toggleIdInList(current, env.environmentId),
                            )
                          }
                        />
                      ))}
                    </View>
                    {emptySelectedPropagation ? (
                      <Notice
                        tone="warning"
                        icon="exclamationmark.triangle"
                        message={gt`Select at least one environment for propagation.`}
                      />
                    ) : null}
                  </View>
                ) : null}
              </View>

              {propagationMode !== "local-only" ? (
                <View className="gap-2 border-t border-border-subtle pt-4">
                  <Text className="text-xs font-t3-medium text-foreground">
                    {gt`Environment scope`}
                  </Text>
                  <View className="flex-row flex-wrap gap-2">
                    <Chip
                      label={gt`All environments`}
                      selected={envScopeMode === "all"}
                      disabled={installing}
                      onPress={() => setEnvScopeMode("all")}
                    />
                    {envOptions.map((env) => {
                      const selected =
                        envScopeMode === "selected" && envScopeIds.includes(env.environmentId);
                      return (
                        <Chip
                          key={env.environmentId}
                          label={env.label}
                          selected={selected}
                          disabled={installing}
                          onPress={() => {
                            if (envScopeMode === "all") {
                              setEnvScopeMode("selected");
                              setEnvScopeIds([env.environmentId]);
                              return;
                            }
                            setEnvScopeIds((current) => toggleIdInList(current, env.environmentId));
                          }}
                        />
                      );
                    })}
                  </View>
                  {envScopeMode === "selected" && envScopeIds.length === 0 ? (
                    <Text className="text-xs text-warning-foreground">
                      {gt`No environments selected; this skill will stay inactive until at least one environment is chosen.`}
                    </Text>
                  ) : null}
                </View>
              ) : null}

              <View className="gap-2 border-t border-border-subtle pt-4">
                <Text className="text-xs font-t3-medium text-foreground">{gt`Tag group scope`}</Text>
                <View className="flex-row flex-wrap gap-2">
                  <Chip
                    label={gt`All projects`}
                    selected={tagScopeMode === "all"}
                    disabled={installing}
                    onPress={() => setTagScopeMode("all")}
                  />
                  {tagOptions.map((tag) => {
                    const selected =
                      tagScopeMode === "selected" && normalizedTagScopeIds.includes(tag.id);
                    return (
                      <Chip
                        key={tag.id}
                        label={tag.label}
                        selected={selected}
                        disabled={installing}
                        onPress={() => {
                          if (tagScopeMode === "all") {
                            setTagScopeMode("selected");
                            setTagScopeIds([tag.id]);
                            return;
                          }
                          setTagScopeIds(toggleIdInList(normalizedTagScopeIds, tag.id));
                        }}
                      />
                    );
                  })}
                </View>
                {tagScopeMode === "selected" && normalizedTagScopeIds.length === 0 ? (
                  <Text className="text-xs text-warning-foreground">
                    {gt`No tag groups selected; this skill will stay inactive until a tag group is chosen.`}
                  </Text>
                ) : null}
              </View>

              <View className="gap-2 border-t border-border-subtle pt-4">
                <Text className="text-xs font-t3-medium text-foreground">{gt`Update policy`}</Text>
                <View className="self-start">
                  <Menu
                    actions={(["notify", "automatic", "pinned"] as const).map((option) => ({
                      id: option,
                      title: updatePolicyLabel(option),
                      state: updatePolicy === option ? "on" : "off",
                      attributes: { disabled: installing },
                    }))}
                    onPressAction={({ nativeEvent }) => {
                      if (installing) return;
                      const next = nativeEvent.event;
                      if (next === "notify" || next === "automatic" || next === "pinned") {
                        setUpdatePolicy(next);
                      }
                    }}
                  >
                    <ControlPill
                      label={updatePolicyLabel(updatePolicy)}
                      accessibilityLabel={gt`Update policy`}
                      disabled={installing}
                    />
                  </Menu>
                </View>
              </View>
            </View>

            <View className="gap-3 border-b border-border-subtle pb-5">
              <SegmentedControl<PreviewContentTab>
                selected={contentTab}
                onSelect={setContentTab}
                options={[
                  // oxlint-disable-next-line t3code/no-untranslated-copy -- skill manifest filename
                  { value: "skill-md", label: "SKILL.md" },
                  { value: "files", label: gt`Files (${{ count: preview.files.length }})` },
                ]}
              />

              {contentTab === "skill-md" ? (
                <View className="gap-2">
                  <View className="rounded-xl border border-border-subtle bg-subtle p-3">
                    <Text selectable className="font-mono text-xs leading-relaxed text-foreground">
                      {preview.skillMdText}
                    </Text>
                  </View>
                  {preview.skillMdTruncated ? (
                    <Text className="text-xs text-foreground-muted">
                      {gt`SKILL.md preview truncated for length.`}
                    </Text>
                  ) : null}
                </View>
              ) : (
                <View className="gap-2">
                  <Text className="text-xs text-foreground-muted">
                    {gt`${plural({ count: preview.files.length }, { one: part`${{ count: preview.files.length }} file`, other: part`${{ count: preview.files.length }} files` })} · ${{ size: formatMarketplaceByteSize(preview.totalBytes) }}`}
                  </Text>
                  <View>
                    {preview.files.map((file) => (
                      <View
                        key={file.path}
                        className="flex-row items-center justify-between gap-3 border-t border-border-subtle py-2.5"
                      >
                        <View className="min-w-0 flex-1 flex-row items-center gap-2">
                          <SymbolView
                            name={
                              file.isScript ? "chevron.left.forwardslash.chevron.right" : "doc.text"
                            }
                            size={14}
                            tintColorClassName={
                              file.isScript ? "accent-warning-foreground" : "accent-icon-muted"
                            }
                          />
                          <Text
                            numberOfLines={1}
                            className="min-w-0 shrink font-mono text-xs text-foreground"
                          >
                            {file.path}
                          </Text>
                          {file.isScript ? <PreviewPill label={gt`Script`} tone="warning" /> : null}
                        </View>
                        <Text className="shrink-0 font-mono text-xs text-foreground-muted">
                          {formatMarketplaceByteSize(file.sizeBytes)}
                        </Text>
                      </View>
                    ))}
                  </View>
                </View>
              )}
            </View>
          </>
        ) : null}
      </SheetScrollView>

      {canInstall &&
      !loading &&
      previewError === null &&
      preview !== null &&
      riskSummary !== null ? (
        <View
          className="gap-3 border-t border-border-subtle bg-sheet px-5 pt-3"
          style={{ paddingBottom: Math.max(insets.bottom, 16) }}
        >
          {candidateChanged ? (
            <View className="gap-2.5">
              <ErrorBanner
                message={gt`The upstream skill package changed after preview. Reload the preview and verify the new digest before installing.`}
              />
              <View className="self-start">
                <Button
                  label={gt`Reload preview`}
                  icon="arrow.clockwise"
                  tone="secondary"
                  size="compact"
                  onPress={handleReloadPreview}
                />
              </View>
            </View>
          ) : null}

          {installError !== null ? <ErrorBanner message={installError} /> : null}

          {previewConsumed ? (
            <Notice
              message={gt`Installed ${{ name: preview.declaredName }} on ${{ environment: environmentLabel }}. Reload preview to install again with different settings.`}
            />
          ) : null}

          <View className="flex-row items-center justify-between gap-2">
            <Text
              numberOfLines={1}
              className="min-w-0 flex-1 font-mono text-xs text-foreground-muted"
            >
              {gt`Target: ${{ environment: environmentLabel }} · ${{ digest: shortMarketplaceDigest(preview.digest) }}`}
            </Text>
            <Button
              label={previewConsumed ? gt`Reload preview` : gt`Refresh`}
              icon="arrow.clockwise"
              tone={previewConsumed ? "secondary" : "text"}
              size="inline"
              disabled={loading || installing}
              onPress={handleReloadPreview}
            />
          </View>

          <Button
            label={
              installing
                ? gt`Installing…`
                : previewConsumed
                  ? gt`Installed`
                  : installedMatch.installed
                    ? gt`Reinstall / Update`
                    : gt`Confirm install`
            }
            tone="primary"
            fullWidth
            loading={installing}
            disabled={
              !canInstall ||
              loading ||
              installing ||
              candidateChanged ||
              previewConsumed ||
              emptySelectedPropagation
            }
            onPress={() => void handleConfirmInstall()}
          />
        </View>
      ) : null}
    </View>
  );
}

export function MarketplacePreviewSheet(props: MarketplacePreviewSheetProps) {
  const [installing, setInstalling] = useState(false);
  const contentKey = `${props.environmentId}:${marketplaceItemKey(props.summary)}`;

  return (
    <Sheet
      title={props.summary.name}
      onClose={props.onClose}
      dismissDisabled={installing}
      fullHeight
    >
      <MarketplacePreviewSheetContent
        key={contentKey}
        {...props}
        onInstallingChange={setInstalling}
      />
    </Sheet>
  );
}
