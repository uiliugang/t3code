import { DevelopmentPresetControl } from "./DevelopmentPresetControl";
import { ComposerAgentPicker } from "./ComposerAgentPicker";
import type { DraftAgentRouteState } from "./useDraftAgentRoute";
import { useLayoutEffect } from "react";
import { type StoreApi, useStore } from "zustand";
import { useUiTranslation } from "../../hooks/useUiTranslation";
import { useComposerDraftStore } from "../../composerDraftStore";
import type { ChatComposerProps } from "./ChatComposer";
import type { PromptUltrathink } from "./TraitsPicker";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { type AppModelOption } from "../../modelSelection";
import { useGT, useMessages } from "gt-react";
import { CircleAlertIcon, RotateCcwIcon } from "lucide-react";
import { Button } from "../ui/button";
import { CompactComposerControlsMenu } from "./CompactComposerControlsMenu";
import { ComposerControl } from "./ComposerControl";
import {
  ComposerFooterModeControls,
  ComposerModelPicker,
  type RuntimeModeOption,
} from "./ComposerFooterControls";
import {
  type EnvironmentId,
  type ModelSelection,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type RuntimeMode,
  type ServerProvider,
} from "@t3tools/contracts";
import type { EffortDisplay } from "@t3tools/contracts/settings";
import { cn } from "~/lib/utils";
import { resolveComposerTraitsInput } from "./composerProviderState";
import { useApplyThreadModelPick } from "./useApplyThreadModelPick";
import { useStableCallback } from "../../hooks/useStableCallback";
import {
  ComposerEffortColumn,
  ComposerPickerFooter,
  describeComposerEffort,
} from "./ComposerModelEffort";
import type { useComposerProviderModel } from "./useComposerProviderModel";
import { resolveComposerControlsOwnership } from "./composerControlsOwnership";

/**
 * The composer footer controls: the model picker (which also holds effort and speed),
 * mode controls, and the overflow menu for blocks that do not fit. Rendered in the
 * expanded footer or the resting controls host.
 */
// Model and effort share one trigger; it stays filled while its popup is open.
const MODEL_TRIGGER_STATES = "data-popup-open:bg-accent data-popup-open:text-foreground";

export function ComposerControlsBar(props: {
  activeThread: ChatComposerProps["activeThread"];
  environmentId: EnvironmentId;
  workspaceCwd: string | null;
  routeKind: ChatComposerProps["routeKind"];
  routeThreadRef: ChatComposerProps["routeThreadRef"];
  draftId: ChatComposerProps["draftId"];
  selectedProvider: ProviderDriverKind;
  selectedInstanceId: ProviderInstanceId;
  selectedModel: string;
  selectedProviderModels: ServerProvider["models"];
  composerModelOptions: ReturnType<typeof useComposerProviderModel>["composerModelOptions"];
  reportedModelSelection: ChatComposerProps["reportedModelSelection"];
  promptUltrathink: PromptUltrathink;
  onPromptEdit: (edit: (prompt: string) => string) => void;
  effortDisplay: EffortDisplay;
  /** The bottom context strip owns the permissions trigger, so the composer row does not repeat it. */
  permissionsShownInStrip: boolean;
  readOnlySideChat?: boolean;
  compatibleRuntimeMode: RuntimeMode;
  defaultRuntimeMode: RuntimeMode | undefined;
  compatibleRuntimeModeOptions: ReadonlyArray<RuntimeModeOption>;
  handleRuntimeModeChange: (mode: RuntimeMode) => void;
  composerControlsCollapsed: boolean;
  composerControlsHidden: boolean;
  restingHiddenBlockCount: number;
  iconOnlyBlockCount: number;
  showProviderUnavailable: boolean;
  providerSetupInstanceId: ProviderInstanceId | undefined;
  onOpenProviderSetup: ChatComposerProps["onOpenProviderSetup"];
  onAddProvider: (() => void) | undefined;
  providerCatalogPending: boolean;
  isSendBusy: boolean;
  comparisonEnabled?: boolean;
  multipleModelsEnabled: boolean;
  multipleModelSelections: ChatComposerProps["multipleModelSelections"];
  onMultipleModelSelectionsChange: ChatComposerProps["onMultipleModelSelectionsChange"];
  selectedModelSelection: ModelSelection;
  onProviderModelSelect: ChatComposerProps["onProviderModelSelect"];
  activeThreadModelSelection: ChatComposerProps["activeThreadModelSelection"];
  selectedModelForPickerWithCustomSource: string;
  lockedProvider: ChatComposerProps["lockedProvider"];
  lockedContinuationGroupKey: string | null;
  providerInstanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  keybindings: ChatComposerProps["keybindings"];
  modelOptionsByInstance: ReadonlyMap<ProviderInstanceId, ReadonlyArray<AppModelOption>>;
  terminalOpen: boolean;
  modelPickerOpen: StoreApi<boolean>;
  modelPickerIconClassName: string | undefined;
  getModelDisabledReason: ChatComposerProps["getModelDisabledReason"];
  draftAgentRoute?: DraftAgentRouteState | null | undefined;
}) {
  const t = useUiTranslation();
  const gt = useGT();
  const setDraftAgentModelOverride = useComposerDraftStore(
    (store) => store.setDraftAgentModelOverride,
  );
  const {
    environmentId,
    routeKind,
    routeThreadRef,
    draftId,
    selectedProvider,
    selectedInstanceId,
    selectedModel,
    selectedProviderModels,
    composerModelOptions,
    reportedModelSelection,
    promptUltrathink,
    onPromptEdit,
    compatibleRuntimeMode,
    defaultRuntimeMode,
    compatibleRuntimeModeOptions,
    handleRuntimeModeChange,
    composerControlsCollapsed,
    composerControlsHidden,
    restingHiddenBlockCount: measuredHiddenBlockCount,
    iconOnlyBlockCount,
    showProviderUnavailable,
    providerSetupInstanceId,
    onOpenProviderSetup,
    onAddProvider,
    providerCatalogPending,
    isSendBusy,
    comparisonEnabled,
    multipleModelsEnabled,
    multipleModelSelections,
    onMultipleModelSelectionsChange,
    selectedModelSelection,
    onProviderModelSelect,
    activeThreadModelSelection,
    selectedModelForPickerWithCustomSource,
    lockedProvider,
    lockedContinuationGroupKey,
    providerInstanceEntries,
    keybindings,
    modelOptionsByInstance,
    terminalOpen,
    modelPickerOpen,
    modelPickerIconClassName,
    getModelDisabledReason,
    draftAgentRoute,
  } = props;
  const pickerOpen = useStore(modelPickerOpen);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- dismiss the portaled menu before hidden composer controls paint
  useLayoutEffect(() => {
    if (composerControlsHidden && pickerOpen) modelPickerOpen.setState(false);
  }, [composerControlsHidden, pickerOpen, modelPickerOpen]);
  const accessMatchesDefault = compatibleRuntimeMode === defaultRuntimeMode;
  const {
    accessDisplay,
    showModeBlock,
    hiddenBlockCount: restingHiddenBlockCount,
    hiddenBlockIds: hiddenRestingBlockIds,
    overflowShowsPermissions,
  } = resolveComposerControlsOwnership({
    shownInStrip: props.permissionsShownInStrip,
    collapsed: composerControlsCollapsed,
    measuredHiddenBlockCount,
  });
  const controlSize = composerControlsCollapsed ? "xs" : "sm";
  const m = useMessages();
  const applyThreadModelPick = useApplyThreadModelPick();
  const applyRouteThreadModelPick = useStableCallback(() => applyThreadModelPick(routeThreadRef));
  const effectiveAgentSelection =
    routeKind === "draft" && draftAgentRoute?.agentEntry && draftAgentRoute.resolvedModelSelection
      ? draftAgentRoute.resolvedModelSelection
      : null;
  const activeAgentModelSelection =
    effectiveAgentSelection && !draftAgentRoute?.isOverridden ? effectiveAgentSelection : null;
  const effectiveAgentProviderEntry = effectiveAgentSelection
    ? providerInstanceEntries.find(
        (entry) => entry.instanceId === effectiveAgentSelection.instanceId,
      )
    : undefined;
  const traitsInput = effectiveAgentSelection
    ? effectiveAgentProviderEntry && draftId
      ? resolveComposerTraitsInput({
          provider: effectiveAgentProviderEntry.driverKind,
          instanceId: effectiveAgentProviderEntry.instanceId,
          model: effectiveAgentSelection.model,
          models: effectiveAgentProviderEntry.models,
          modelOptions: effectiveAgentSelection.options,
          reportedModelSelection: null,
          promptUltrathink,
          onPromptEdit,
          onModelOptionsChange: (nextOptions) => {
            setDraftAgentModelOverride(draftId, {
              instanceId: effectiveAgentSelection.instanceId,
              model: effectiveAgentSelection.model,
              ...(nextOptions && nextOptions.length > 0 ? { options: nextOptions } : {}),
            });
          },
        })
      : null
    : resolveComposerTraitsInput({
        provider: selectedProvider,
        instanceId: selectedInstanceId,
        ...(routeKind === "server"
          ? { threadRef: routeThreadRef, onDraftModelOptionsChange: applyRouteThreadModelPick }
          : {}),
        ...(routeKind === "draft" && draftId ? { draftId } : {}),
        model: selectedModel,
        models: selectedProviderModels,
        modelOptions: composerModelOptions?.[selectedInstanceId],
        reportedModelSelection,
        promptUltrathink,
        onPromptEdit,
      });
  const effort = describeComposerEffort(traitsInput, props.effortDisplay, controlSize, m, t);
  const restingBlockDefs =
    showModeBlock && !props.readOnlySideChat
      ? [
          {
            id: "mode",
            content: (
              <ComposerFooterModeControls
                runtimeMode={compatibleRuntimeMode}
                runtimeModeOptions={compatibleRuntimeModeOptions}
                size={controlSize}
                hidden={composerControlsHidden || restingHiddenBlockCount > 0}
                accessDisplay={accessDisplay}
                emphasized={!accessMatchesDefault}
                onRuntimeModeChange={handleRuntimeModeChange}
              />
            ),
          },
        ]
      : [];
  // Its own element, so typing (which rebuilds the controls around it) leaves it cached.
  const autoRoutedModelName =
    activeAgentModelSelection && draftAgentRoute?.isVirtualPool
      ? (providerInstanceEntries
          .find((entry) => entry.instanceId === activeAgentModelSelection.instanceId)
          ?.models.find((item) => item.slug === activeAgentModelSelection.model)?.name ??
        activeAgentModelSelection.model)
      : null;
  const composerModelPicker = (
    <ComposerModelPicker
      environmentId={environmentId}
      workspaceCwd={props.workspaceCwd}
      compact={false}
      isComposerOwned
      // The trigger grows away from this edge when its model or effort label changes.
      popupAlign={composerControlsCollapsed ? "start" : "end"}
      disabled={providerCatalogPending || isSendBusy}
      comparisonEnabled={comparisonEnabled === true}
      multipleModelsEnabled={multipleModelsEnabled}
      multipleModelSelections={multipleModelSelections}
      onMultipleModelSelectionsChange={onMultipleModelSelectionsChange}
      selectedModelSelection={effectiveAgentSelection ?? selectedModelSelection}
      onProviderModelSelect={onProviderModelSelect}
      activeInstanceId={
        providerCatalogPending
          ? (activeThreadModelSelection?.instanceId ?? selectedInstanceId)
          : (effectiveAgentSelection?.instanceId ?? selectedInstanceId)
      }
      model={
        providerCatalogPending
          ? (activeThreadModelSelection?.model ?? selectedModelForPickerWithCustomSource)
          : (effectiveAgentSelection?.model ?? selectedModelForPickerWithCustomSource)
      }
      {...(autoRoutedModelName
        ? { triggerLabel: gt`Auto · ${{ model: autoRoutedModelName }}` }
        : {})}
      lockedProvider={lockedProvider}
      lockedContinuationGroupKey={lockedContinuationGroupKey}
      instanceEntries={providerInstanceEntries}
      keybindings={keybindings}
      modelOptionsByInstance={modelOptionsByInstance}
      size={controlSize}
      triggerClassName={cn(
        "group/model-trigger",
        MODEL_TRIGGER_STATES,
        composerControlsCollapsed ? "min-w-13 shrink text-xs!" : "min-w-13",
      )}
      triggerSuffix={effort.suffix}
      triggerDetail={effort.detail}
      triggerShortcuts="composer.effort"
      effortColumn={<ComposerEffortColumn traits={traitsInput} />}
      footer={
        draftAgentRoute?.isOverridden && draftId ? (
          <div className="flex flex-col gap-1">
            <ComposerPickerFooter traits={traitsInput} />
            <Button
              size="xs"
              variant="ghost"
              onClick={() => setDraftAgentModelOverride(draftId, null)}
            >
              <RotateCcwIcon className="size-3.5" aria-hidden />
              {gt`Restore agent default`}
            </Button>
          </div>
        ) : (
          <ComposerPickerFooter traits={traitsInput} />
        )
      }
      terminalOpen={terminalOpen}
      open={pickerOpen && !composerControlsHidden}
      instanceIndicatorBackground={
        composerControlsCollapsed
          ? "color-mix(in srgb, var(--chat-composer-glass-surface) var(--glass-opacity), transparent)"
          : "var(--contrast-input)"
      }
      {...(modelPickerIconClassName
        ? { activeProviderIconClassName: modelPickerIconClassName }
        : {})}
      onOpenChange={modelPickerOpen.setState}
      getModelDisabledReason={getModelDisabledReason}
      onOpenProviderSetup={onOpenProviderSetup}
      {...(onAddProvider ? { onAddProvider } : {})}
    />
  );
  return showProviderUnavailable ? (
    <ComposerControl
      type="button"
      disabled={!providerSetupInstanceId}
      onClick={() => {
        if (providerSetupInstanceId) {
          onOpenProviderSetup(providerSetupInstanceId);
        }
      }}
      data-chat-provider-unavailable="true"
      className="shrink-0"
    >
      <CircleAlertIcon className="size-4" />
      {providerSetupInstanceId ? t("Open provider settings") : t("No provider available")}
    </ComposerControl>
  ) : (
    <>
      {routeKind === "draft" && draftId && draftAgentRoute && !props.readOnlySideChat ? (
        <ComposerAgentPicker
          draftId={draftId}
          environmentId={environmentId}
          catalog={draftAgentRoute.catalog}
          selectedRef={draftAgentRoute.selectedRef}
          isOverridden={draftAgentRoute.isOverridden}
          size={controlSize}
          disabled={props.isSendBusy}
        />
      ) : null}
      {composerModelPicker}
      {props.activeThread && !props.readOnlySideChat ? (
        <DevelopmentPresetControl
          environmentId={environmentId}
          projectId={props.activeThread.projectId}
          draftId={routeKind === "draft" ? draftId : null}
          selection={selectedModelSelection}
          runtimeMode={compatibleRuntimeMode}
          interactionMode={props.activeThread.interactionMode}
          worktree={!!props.activeThread.worktreePath}
          disabled={props.isSendBusy}
          multiple={!!multipleModelSelections?.length}
          activeThreadShell={props.activeThread ?? null}
          workspaceCwd={props.workspaceCwd}
        />
      ) : null}

      <>
        {restingBlockDefs.map((def, index) => {
          const hidden = index >= restingBlockDefs.length - restingHiddenBlockCount;
          return (
            <div
              key={def.id}
              data-resting-block={def.id}
              data-composer-block-icon-only={
                index >= restingBlockDefs.length - iconOnlyBlockCount ? "true" : "false"
              }
              aria-hidden={hidden || undefined}
              inert={hidden || undefined}
              className={cn(
                "flex w-max min-w-max shrink-0 items-center gap-1",
                hidden && "pointer-events-none invisible absolute",
                index >= restingBlockDefs.length - iconOnlyBlockCount &&
                  "[&_[data-composer-control-label]]:pointer-events-none [&_[data-composer-control-label]]:invisible [&_[data-composer-control-label]]:absolute [&_[data-composer-control-label]]:w-max [&_[data-composer-control-label]]:max-w-none [&_[data-composer-control-compact-icon]]:[visibility:inherit] [&_[data-composer-control-compact-icon]]:relative",
              )}
            >
              {def.content}
            </div>
          );
        })}
        <div
          data-resting-controls-overflow
          aria-hidden={hiddenRestingBlockIds.length === 0 || undefined}
          inert={hiddenRestingBlockIds.length === 0 || undefined}
          className={cn(
            "min-w-0 shrink-0",
            hiddenRestingBlockIds.length === 0 && "pointer-events-none invisible absolute",
          )}
        >
          <CompactComposerControlsMenu
            runtimeMode={compatibleRuntimeMode}
            runtimeModeOptions={compatibleRuntimeModeOptions}
            size={controlSize}
            hidden={composerControlsHidden || hiddenRestingBlockIds.length === 0}
            // Permissions join the overflow only when their normal home is in it.
            showPermissions={overflowShowsPermissions && !props.readOnlySideChat}
            onRuntimeModeChange={handleRuntimeModeChange}
          />
        </div>
      </>
    </>
  );
}
