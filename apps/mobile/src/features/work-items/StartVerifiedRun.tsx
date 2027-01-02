import { useAtomValue } from "@effect/atom-react";
import {
  atomCommandFailureMessage,
  isAtomCommandOutcomeUnknown,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  matchingApprovedVerificationSpecs,
  prepareVerificationCommandRetry,
} from "@t3tools/client-runtime/work-item";
import {
  CommandId,
  VerificationError,
  type EnvironmentId,
  type ModelSelection,
  type RuntimeMode,
  type VerificationApprovedSpec,
  type VerificationInspectProjectResult,
  type WorkItem,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { buildModelOptions, serverConfigForCwd } from "../../lib/modelOptions";
import { uuidv4 } from "../../lib/uuid";
import { useEnvironmentServerConfig } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment as rpc } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { IssuePicker } from "../requirements/IssuePicker";
import {
  runtimeModeChoicesForSupportedModes,
  withManagedRuntimeModeLimits,
  withProviderRuntimeModeLimits,
} from "../threads/thread-settings-options";

const isVerificationError = Schema.is(VerificationError);

type Target = {
  environmentId: EnvironmentId;
  item: WorkItem;
  cwd: string | undefined;
  disabled: boolean;
};

export function StartVerifiedRun({
  environmentId,
  item,
  cwd,
  disabled,
  refresh,
}: Target & { refresh: () => void }) {
  const gt = useGT();
  const m = useMessages();
  const inspect = useAtomCommand(rpc.verificationInspectProject);
  const start = useAtomCommand(rpc.verificationStart);
  const canInspect = useAtomValue(rpc.verificationInspectProject.permissionAtom(environmentId));
  const canStart = useAtomValue(rpc.verificationStart.permissionAtom(environmentId));
  const [inspection, setInspection] = useState<VerificationInspectProjectResult>();
  const [busy, setBusy] = useState<"inspect" | "start" | null>(null);
  const pending = useRef(false);
  const retries = useRef(new Map<string, CommandId>());

  const load = async () => {
    if (!canInspect || pending.current) return;
    pending.current = true;
    setBusy("inspect");
    setInspection(undefined);
    const result = await inspect({ environmentId, input: { projectId: item.projectId } });
    pending.current = false;
    setBusy(null);
    if (result._tag === "Success") setInspection(result.value);
    else Dialog.alert(gt`Could not check this project`, atomCommandFailureMessage(result, m));
  };

  const launch = async (
    entry: VerificationApprovedSpec,
    modelSelection: ModelSelection,
    runtimeMode: RuntimeMode,
  ) => {
    if (disabled || !canInspect || !canStart || pending.current) return;
    pending.current = true;
    setBusy("start");
    const payload = {
      workItemId: item.id,
      specRevision: item.specRevision,
      spec: entry.spec,
      participant: {
        assignment: "",
        interactionMode: "default" as const,
        modelSelection,
        runtimeMode,
        workspaceStrategy: { type: "worktree" as const, baseRef: "HEAD" },
      },
    };
    const { key, commandId } = prepareVerificationCommandRetry(
      retries.current,
      JSON.stringify(["start", environmentId, payload]),
      CommandId.make(uuidv4()),
    );
    const result = await start({ environmentId, input: { ...payload, commandId } });
    if (!(result._tag === "Failure" && isAtomCommandOutcomeUnknown(result)))
      retries.current.delete(key);
    pending.current = false;
    setBusy(null);
    refresh();
    if (result._tag === "Success") {
      setInspection(undefined);
      return;
    }
    const error = squashAtomCommandFailure(result);
    const code = isVerificationError(error) ? error.code : undefined;
    if (code === "approval_required" || code === "conflict") void load();
    Dialog.alert(
      gt`Could not start verified run`,
      code === "approval_required"
        ? gt`This specification is no longer approved or allowed. Review the available specifications.`
        : code === "conflict"
          ? gt`The task changed. Review the latest requirements before starting again.`
          : atomCommandFailureMessage(result, m),
    );
  };

  const specs = inspection
    ? matchingApprovedVerificationSpecs(inspection).filter(
        (entry) => entry.projectId === item.projectId,
      )
    : [];
  return (
    <View className="gap-3">
      <Button
        label={inspection ? gt`Close specifications` : gt`Choose approved specification`}
        loading={busy === "inspect"}
        disabled={!canInspect || busy !== null}
        onPress={() => (inspection ? setInspection(undefined) : void load())}
      />
      {!canInspect || !canStart ? (
        <Text className="text-sm text-foreground-muted">
          {gt`Starting a verified run requires orchestration and terminal operation permissions.`}
        </Text>
      ) : null}
      {canInspect && inspection ? (
        !inspection.eligible ? (
          <Text className="text-sm text-foreground-muted">
            {inspection.reason ?? gt`This project does not support verified runs.`}
          </Text>
        ) : !specs.length ? (
          <Text className="text-sm text-foreground-muted">
            {gt`This repository has no approved verification specifications. Configure and approve one on desktop or web first.`}
          </Text>
        ) : (
          <VerificationChoices
            key={item.specRevision}
            environmentId={environmentId}
            item={item}
            cwd={cwd}
            specs={specs}
            disabled={disabled || !canStart || busy !== null}
            starting={busy === "start"}
            onStart={launch}
          />
        )
      ) : null}
    </View>
  );
}

function VerificationChoices({
  environmentId,
  item,
  cwd,
  specs,
  disabled,
  starting,
  onStart,
}: Target & {
  specs: readonly VerificationApprovedSpec[];
  starting: boolean;
  onStart: (entry: VerificationApprovedSpec, model: ModelSelection, mode: RuntimeMode) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [hash, setHash] = useState<string>();
  const entry = specs.find((spec) => spec.specHash === hash);
  const config = serverConfigForCwd(useEnvironmentServerConfig(environmentId), cwd ?? null);
  const models = buildModelOptions(config, null, undefined, item.projectId).filter(
    (option) => !option.isHidden && !option.isUnavailable,
  );
  const [modelKey, setModelKey] = useState(models[0]?.key);
  const model = models.find((option) => option.key === modelKey);
  const [runtimeMode, setRuntimeMode] = useState<RuntimeMode>("approval-required");
  const limitsQuery =
    model && cwd && !disabled
      ? rpc.providerRuntimeModeLimits({
          environmentId,
          input: { instanceId: model.selection.instanceId, cwd },
        })
      : null;
  const limits = useEnvironmentQuery(limitsQuery);
  const waitingForLimits = limitsQuery !== null && (!limits.isSuccess || limits.isPending);
  const modes = withProviderRuntimeModeLimits(
    withManagedRuntimeModeLimits(
      runtimeModeChoicesForSupportedModes(model?.supportedRuntimeModes),
      [config?.managedPolicy],
      m,
    ),
    limits.data?.limits,
    m,
  );
  const available = modes.filter((mode) => !mode.disabledReason);
  const selected = available.find((choice) => choice.mode === runtimeMode);
  return (
    <View className="gap-3">
      {specs.map((spec) => {
        const checked = spec.specHash === hash;
        const approvedAt = new Date(spec.approvedAt).toLocaleString(undefined, {
          dateStyle: "medium",
          timeStyle: "short",
        });
        return (
          <Pressable
            key={spec.specHash}
            accessibilityRole="radio"
            accessibilityState={{ checked, disabled }}
            disabled={disabled}
            className="min-h-12 flex-row items-center gap-3 rounded-lg bg-subtle p-3 active:opacity-75"
            onPress={() => setHash(spec.specHash)}
          >
            <SymbolView
              name={checked ? "checkmark.circle.fill" : "circle"}
              size={20}
              tintColorClassName={checked ? "accent-primary-text" : "accent-foreground-muted"}
            />
            <View className="min-w-0 flex-1 gap-1">
              <Text numberOfLines={2} className="font-mono text-sm text-foreground">
                {spec.spec.checks.map((check) => check.command).join(" && ")}
              </Text>
              <Text className="font-mono text-xs text-foreground-muted">
                {spec.specHash.slice(0, 12)}
              </Text>
              <Text className="text-xs text-foreground-muted">{gt`Approved ${{ approvedAt }}`}</Text>
            </View>
          </Pressable>
        );
      })}
      {models.length ? (
        <IssuePicker
          label={gt`Provider and model`}
          options={models.map((option) => ({
            value: option.key,
            label: `${option.providerLabel} · ${option.label}`,
          }))}
          value={model?.key ?? ""}
          disabled={disabled}
          onChange={(key) => {
            setModelKey(key);
            setRuntimeMode("approval-required");
          }}
        />
      ) : (
        <Text className="text-sm text-foreground-muted">{gt`No models available for this project.`}</Text>
      )}
      {model && available.length ? (
        <IssuePicker
          label={gt`Permissions`}
          options={available.map(({ mode, label }) => ({ value: mode, label: m(label) }))}
          value={selected?.mode ?? ""}
          disabled={disabled || waitingForLimits}
          onChange={(value) => {
            const choice = available.find(({ mode }) => mode === value);
            if (choice) setRuntimeMode(choice.mode);
          }}
        />
      ) : null}
      {limits.error ? (
        <>
          <Text className="text-sm text-danger-foreground">{limits.error}</Text>
          <Button label={gt`Retry`} onPress={limits.refresh} />
        </>
      ) : model && !selected ? (
        <Text className="text-sm text-foreground-muted">
          {available.length
            ? gt`Choose a permission mode supported by this model.`
            : modes[0]?.disabledReason}
        </Text>
      ) : null}
      <Button
        label={gt`Start verified run`}
        tone="primary"
        loading={starting}
        disabled={disabled || !entry || !model || !selected || waitingForLimits}
        onPress={() => {
          if (entry && model && selected) onStart(entry, model.selection, selected.mode);
        }}
      />
    </View>
  );
}
