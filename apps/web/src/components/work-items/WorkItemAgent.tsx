import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ModelSelection, WorkItemParticipant } from "@t3tools/contracts";
import { useUiTranslation } from "../../hooks/useUiTranslation";
import { serverEnvironment } from "../../state/server";
import { Select, SelectTrigger, SelectValue, SelectPopup, SelectItem } from "../ui/select";
export function useWorkItemModels(environmentId: EnvironmentId) {
  const providers = useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? [];
  const options = providers
    .filter(
      (provider) =>
        provider.enabled && provider.installed && provider.availability !== "unavailable",
    )
    .flatMap((provider) =>
      provider.models.map((model) => ({
        value: `${provider.instanceId}\n${model.slug}`,
        label: `${provider.displayName ?? provider.driver} · ${model.name}`,
        selection: { instanceId: provider.instanceId, model: model.slug } satisfies ModelSelection,
      })),
    );
  return options;
}
export function WorkItemSelect(props: {
  label: string;
  value: string;
  options: ReadonlyArray<{ value: string; label: string }>;
  onChange: (value: string) => void;
  disabled?: boolean;
}) {
  return (
    <Select
      value={props.value}
      items={props.options}
      disabled={props.disabled}
      onValueChange={(value) => {
        if (value !== null) props.onChange(value);
      }}
    >
      <SelectTrigger size="sm" aria-label={props.label}>
        <SelectValue placeholder={props.label} />
      </SelectTrigger>
      <SelectPopup>
        {props.options.map((option) => (
          <SelectItem key={option.value} value={option.value}>
            {option.label}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

export function AgentPermissions({
  runtimeMode,
  setRuntimeMode,
}: {
  runtimeMode: WorkItemParticipant["runtimeMode"];
  setRuntimeMode: (value: WorkItemParticipant["runtimeMode"]) => void;
}) {
  const t = useUiTranslation();
  return (
    <WorkItemSelect
      label={t("Permissions")}
      value={runtimeMode}
      options={[
        { value: "approval-required", label: t("Ask for approval") },
        { value: "full-access", label: t("Full access") },
      ]}
      onChange={(value) => {
        if (value === "approval-required" || value === "full-access") setRuntimeMode(value);
      }}
    />
  );
}
