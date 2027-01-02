import { useAtomValue } from "@effect/atom-react";
import {
  AgentId,
  agentSlug,
  type Agent,
  type AgentModelConfig,
  type EnvironmentId,
  type ModelSelection,
  type SelectProviderOptionDescriptor,
  type ServerProvider,
  type SkillSyncedState,
  type ToolScope,
  type VirtualModel,
} from "@t3tools/contracts";
import { virtualModelName, virtualModelTargets } from "@t3tools/shared/virtualModels";
import { AsyncResult, Atom } from "effect/reactivity";
import { useGT, useMessages } from "gt-react";
import { MoreVerticalIcon, PlusIcon, XIcon } from "lucide-react";
import { useId, useRef, useState } from "react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { useUiTranslation } from "../../hooks/useUiTranslation";
import { randomUUID } from "../../lib/utils";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import {
  deriveProviderInstanceEntries,
  isProviderInstancePickerReady,
} from "../../providerInstances";
import { useLinkedEnvironments, usePeerModelCatalog } from "../../state/peerLinks";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { skillAtoms } from "../../state/skills";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  ComposerEffortColumn,
  ComposerPickerFooter,
  describeComposerEffort,
} from "../chat/ComposerModelEffort";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import type { TraitsSelectionInput } from "../chat/TraitsPicker";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import { SETTINGS_PICKER_TRIGGER_CLASSNAME, SettingsSection } from "./settingsLayout";

type ScopeMode = "default" | "inherit" | "allowlist";

interface ToolScopeDraft {
  readonly mode: ScopeMode;
  readonly items: readonly string[];
  readonly required: readonly string[];
}

interface AgentDraft {
  readonly id: AgentId;
  readonly name: string;
  readonly slug: string;
  readonly description: string;
  readonly instructions: string;
  readonly modelKind: "direct" | "virtual";
  readonly targetEnvironmentId: EnvironmentId | undefined;
  readonly directSelection: ModelSelection | null;
  readonly virtualModelId: string;
  readonly skills: ToolScopeDraft;
  readonly mcp: ToolScopeDraft;
}

const NO_SKILL_SYNC_STATE_ATOM = Atom.make<AsyncResult.AsyncResult<
  SkillSyncedState,
  unknown
> | null>(null);

const normalizeScopeName = (name: string) => name.trim().toLowerCase();

function scopeToDraft(scope: ToolScope | undefined): ToolScopeDraft {
  if (!scope) return { mode: "default", items: [], required: [] };
  if (scope.mode === "inherit") {
    return {
      mode: "inherit",
      items: scope.exclude ?? [],
      required: scope.required ?? [],
    };
  }
  return {
    mode: "allowlist",
    items: scope.include,
    required: scope.required ?? [],
  };
}

function draftToScope(draft: ToolScopeDraft): ToolScope | undefined {
  const uniqueList = (values: readonly string[]) => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const raw of values) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      const key = normalizeScopeName(trimmed);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(trimmed);
    }
    return out;
  };
  if (draft.mode === "default") return undefined;
  const items = uniqueList(draft.items);
  const required = uniqueList(draft.required);
  if (draft.mode === "inherit") {
    return {
      mode: "inherit",
      ...(items.length > 0 ? { exclude: items } : {}),
      ...(required.length > 0 ? { required } : {}),
    };
  }
  return {
    mode: "allowlist",
    include: items,
    ...(required.length > 0 ? { required } : {}),
  };
}

function validateScopeDraft(draft: ToolScopeDraft, gt: ReturnType<typeof useGT>): string | null {
  if (draft.mode === "default") return null;
  const itemKeys = new Set(draft.items.map(normalizeScopeName));
  if (draft.mode === "inherit") {
    const conflict = draft.required.find((name) => itemKeys.has(normalizeScopeName(name)));
    return conflict ? gt`Required item "${{ name: conflict }}" cannot also be excluded.` : null;
  }
  const missing = draft.required.find((name) => !itemKeys.has(normalizeScopeName(name)));
  return missing
    ? gt`Required item "${{ name: missing }}" must be included in the allowlist.`
    : null;
}

function scopeSummary(scope: ToolScope | undefined, label: string, gt: ReturnType<typeof useGT>) {
  if (!scope) return null;
  if (scope.mode === "inherit") {
    const excluded = scope.exclude?.length ?? 0;
    const required = scope.required?.length ?? 0;
    if (excluded === 0 && required === 0) return null;
    if (excluded > 0 && required > 0) {
      return gt`${{ label }}: -${{ excluded }} · req ${{ required }}`;
    }
    if (excluded > 0) return gt`${{ label }}: -${{ excluded }}`;
    return gt`${{ label }}: req ${{ required }}`;
  }
  const included = scope.include.length;
  if (included === 0) return gt`${{ label }}: none`;
  return gt`${{ label }}: ${{ included }} allowed`;
}

function virtualModelMeta(
  id: string,
  entry: VirtualModel,
  ownerEnvironmentId: EnvironmentId,
  t: (s: string) => string,
  gt: ReturnType<typeof useGT>,
) {
  const name = entry.name ?? virtualModelName(id, t);
  const targets = virtualModelTargets(entry, ownerEnvironmentId);
  const strategy = entry.strategy === "balanced" ? gt`Balanced` : gt`Failover`;
  return { name, count: targets.length, strategy };
}

function knownSkillNames(
  providers: readonly ServerProvider[],
  skillSyncedState: SkillSyncedState | null,
): readonly string[] {
  const seen = new Set<string>();
  const names: string[] = [];
  const push = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) return;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    names.push(trimmed);
  };
  for (const provider of providers) {
    for (const skill of provider.skills) push(skill.name);
  }
  if (skillSyncedState) {
    for (const def of skillSyncedState.definitions) {
      if (def.deleted.value === null) push(def.meta.value.name);
    }
  }
  return names.toSorted((left, right) => left.localeCompare(right));
}

function ToolScopeEditor(props: {
  readonly idPrefix: string;
  readonly label: string;
  readonly value: ToolScopeDraft;
  readonly knownNames: readonly string[];
  readonly disabled: boolean;
  readonly error: string | null;
  readonly onChange: (next: ToolScopeDraft) => void;
}) {
  const gt = useGT();
  const [customName, setCustomName] = useState("");
  const { value, knownNames, disabled, onChange } = props;
  const itemKeys = new Set(value.items.map(normalizeScopeName));
  const requiredKeys = new Set(value.required.map(normalizeScopeName));

  const addItem = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) return;
    const key = normalizeScopeName(trimmed);
    if (itemKeys.has(key)) return;
    onChange({ ...value, items: [...value.items, trimmed] });
  };

  const removeItem = (name: string) => {
    const key = normalizeScopeName(name);
    onChange({
      ...value,
      items: value.items.filter((entry) => normalizeScopeName(entry) !== key),
      required:
        value.mode === "allowlist"
          ? value.required.filter((entry) => normalizeScopeName(entry) !== key)
          : value.required,
    });
  };

  const toggleRequired = (name: string) => {
    const trimmed = name.trim();
    if (!trimmed) return;
    const key = normalizeScopeName(trimmed);
    if (requiredKeys.has(key)) {
      onChange({
        ...value,
        required: value.required.filter((entry) => normalizeScopeName(entry) !== key),
      });
      return;
    }
    const nextItems =
      value.mode === "allowlist" && !itemKeys.has(key) ? [...value.items, trimmed] : value.items;
    onChange({
      ...value,
      items: nextItems,
      required: [...value.required, trimmed],
    });
  };

  const unselectedKnown = knownNames.filter((name) => !itemKeys.has(normalizeScopeName(name)));
  const modeLabel =
    value.mode === "default"
      ? gt`Inherit all (default)`
      : value.mode === "inherit"
        ? gt`Inherit and exclude`
        : gt`Allowlist only`;

  return (
    <div className="grid gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Label htmlFor={props.idPrefix + "-mode"}>{props.label}</Label>
        <Select
          value={value.mode}
          disabled={disabled}
          onValueChange={(next) => {
            if (next !== "default" && next !== "inherit" && next !== "allowlist") return;
            onChange({
              mode: next,
              items: next === value.mode ? value.items : [],
              required: next === value.mode ? value.required : [],
            });
          }}
        >
          <SelectTrigger id={props.idPrefix + "-mode"} aria-label={props.label}>
            <SelectValue>{modeLabel}</SelectValue>
          </SelectTrigger>
          <SelectPopup>
            <SelectItem value="default">{gt`Inherit all (default)`}</SelectItem>
            <SelectItem value="inherit">{gt`Inherit and exclude`}</SelectItem>
            <SelectItem value="allowlist">{gt`Allowlist only`}</SelectItem>
          </SelectPopup>
        </Select>
      </div>

      {value.mode === "default" ? null : (
        <div className="grid gap-2.5 rounded-lg border border-border p-3">
          <p className="text-xs text-muted-foreground">
            {value.mode === "inherit"
              ? gt`All available items stay enabled unless excluded below.`
              : gt`Only listed items are enabled. Leave empty to disable all managed items.`}
          </p>

          {value.items.length > 0 ? (
            <div className="flex flex-wrap gap-1.5">
              {value.items.map((name) => {
                const isReq = requiredKeys.has(normalizeScopeName(name));
                return (
                  <span
                    key={name}
                    className="inline-flex items-center gap-1 rounded-md border border-border bg-muted/50 px-2 py-0.5 text-xs"
                  >
                    <span>{name}</span>
                    {value.mode === "allowlist" ? (
                      <Button
                        type="button"
                        size="xs"
                        variant={isReq ? "secondary" : "ghost-muted"}
                        disabled={disabled}
                        onClick={() => toggleRequired(name)}
                      >
                        {isReq ? gt`Required` : gt`Mark req`}
                      </Button>
                    ) : null}
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost-muted"
                      disabled={disabled}
                      aria-label={gt`Remove ${{ name }}`}
                      onClick={() => removeItem(name)}
                    >
                      <XIcon className="size-3" />
                    </Button>
                  </span>
                );
              })}
            </div>
          ) : null}

          {value.mode === "inherit" && value.required.length > 0 ? (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-xs text-muted-foreground">{gt`Required:`}</span>
              {value.required.map((name) => (
                <Badge key={name} variant="secondary">
                  <span>{name}</span>
                  <button
                    type="button"
                    className="ml-1 inline-flex cursor-pointer items-center"
                    disabled={disabled}
                    aria-label={gt`Unmark required ${{ name }}`}
                    onClick={() => toggleRequired(name)}
                  >
                    <XIcon className="size-3" />
                  </button>
                </Badge>
              ))}
            </div>
          ) : null}

          <div className="flex flex-wrap items-center gap-2">
            <Input
              value={customName}
              disabled={disabled}
              placeholder={
                value.mode === "inherit"
                  ? gt`Exclude name and press Enter…`
                  : gt`Allow name and press Enter…`
              }
              onChange={(event) => setCustomName(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== "Enter") return;
                event.preventDefault();
                addItem(customName);
                setCustomName("");
              }}
            />
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={disabled || !customName.trim()}
              onClick={() => {
                addItem(customName);
                setCustomName("");
              }}
            >
              {value.mode === "inherit" ? gt`Exclude` : gt`Add`}
            </Button>
            {value.mode === "inherit" ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={disabled || !customName.trim()}
                onClick={() => {
                  toggleRequired(customName);
                  setCustomName("");
                }}
              >
                {gt`Require`}
              </Button>
            ) : null}
          </div>

          {unselectedKnown.length > 0 ? (
            <div className="flex max-h-28 flex-wrap gap-1.5 overflow-y-auto pt-1">
              {unselectedKnown.map((name) => {
                const isReq = requiredKeys.has(normalizeScopeName(name));
                return (
                  <span key={name} className="inline-flex items-center gap-1">
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={disabled}
                      onClick={() => addItem(name)}
                    >
                      + {name}
                    </Button>
                    {value.mode === "inherit" ? (
                      <Button
                        type="button"
                        size="xs"
                        variant={isReq ? "secondary" : "ghost-muted"}
                        disabled={disabled}
                        onClick={() => toggleRequired(name)}
                      >
                        {isReq ? gt`Req` : gt`+Req`}
                      </Button>
                    ) : null}
                  </span>
                );
              })}
            </div>
          ) : null}
        </div>
      )}

      {props.error ? (
        <p role="alert" className="text-sm text-destructive">
          {props.error}
        </p>
      ) : null}
    </div>
  );
}

export function PersonalAgentsSettings(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly skillSyncSupported?: boolean;
}) {
  const gt = useGT();
  const t = useUiTranslation();
  const formId = useId();
  const messages = useMessages();
  const nameRef = useRef<HTMLInputElement>(null);
  const openerRef = useRef<HTMLButtonElement | null>(null);
  const addRef = useRef<HTMLButtonElement>(null);
  const settings = useEnvironmentSettings(props.environmentId);
  const agentsMap = settings.agents ?? {};
  const agents = Object.values(agentsMap);
  const virtualModels = settings.virtualModels ?? {};
  const virtualModelEntries = Object.entries(virtualModels);

  const [draft, setDraft] = useState<AgentDraft | null>(null);
  const [removing, setRemoving] = useState<Agent | null>(null);
  const [saving, setSaving] = useState(false);

  const update = useAtomCommand(serverEnvironment.updateSettings, "personal agents");
  const permitted = useAtomValue(
    serverEnvironment.updateSettings.permissionAtom(props.environmentId),
  );
  const linkedEnvironments = useLinkedEnvironments(props.environmentId);
  const hasRemoteAgents = agents.some(
    (agent) =>
      agent.model.kind === "direct" &&
      agent.model.target.environmentId !== undefined &&
      agent.model.target.environmentId !== props.environmentId,
  );
  const peerCatalog = usePeerModelCatalog(
    props.environmentId,
    linkedEnvironments.size > 0 && (draft !== null || hasRemoteAgents),
  );
  const selectablePeers = peerCatalog.environments.filter(
    (peer) => peer.access !== "read-only" && peer.providers.length > 0,
  );

  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(props.environmentId)) ??
    EMPTY_SERVER_PROVIDERS;
  const entries = deriveProviderInstanceEntries(providers);

  const skillSyncResult = useAtomValue(
    props.skillSyncSupported
      ? skillAtoms.environmentSkillSyncAtom({ environmentId: props.environmentId, input: {} })
      : NO_SKILL_SYNC_STATE_ATOM,
  );
  const skillSyncedState =
    skillSyncResult !== null && AsyncResult.isSuccess(skillSyncResult)
      ? skillSyncResult.value
      : null;
  const availableSkills = knownSkillNames(providers, skillSyncedState);
  const availableMcpServers = Object.keys(settings.mcpServers ?? {}).toSorted((left, right) =>
    left.localeCompare(right),
  );

  const isRemoteDraft =
    draft?.modelKind === "direct" &&
    draft.targetEnvironmentId !== undefined &&
    draft.targetEnvironmentId !== props.environmentId;
  const selectedPeer = isRemoteDraft
    ? (peerCatalog.environments.find((peer) => peer.environmentId === draft.targetEnvironmentId) ??
      null)
    : null;
  const remoteModelChoices =
    selectedPeer?.providers.flatMap((provider) => {
      const providerLabel = provider.displayName?.trim() || provider.providerInstanceId;
      return provider.models.map((item) => ({
        key: `${provider.providerInstanceId}\u0000${item.slug}`,
        instanceId: provider.providerInstanceId,
        model: item.slug,
        label: `${providerLabel} · ${item.name}`,
      }));
    }) ?? [];

  const modelOptions = new Map(
    getCustomModelOptionsByInstance(
      settings,
      providers,
      draft?.directSelection?.instanceId,
      draft?.directSelection?.model,
    ),
  );
  const selectedProvider = isRemoteDraft
    ? undefined
    : entries.find((entry) => entry.instanceId === draft?.directSelection?.instanceId);
  const selectedModel = selectedProvider?.models.find(
    (model) => model.slug === draft?.directSelection?.model,
  );
  if (selectedProvider && selectedModel) {
    const options = modelOptions.get(selectedProvider.instanceId) ?? [];
    if (!options.some((option) => option.slug === selectedModel.slug)) {
      modelOptions.set(selectedProvider.instanceId, [selectedModel, ...options]);
    }
  }
  const optionDescriptors =
    selectedModel?.capabilities?.optionDescriptors?.filter(
      (descriptor): descriptor is SelectProviderOptionDescriptor =>
        descriptor.type === "select" && descriptor.role !== "mode",
    ) ?? [];
  const selectedOptions = isRemoteDraft
    ? draft?.directSelection?.options
    : draft?.directSelection?.options?.filter((option) =>
        optionDescriptors.some(
          (descriptor) =>
            descriptor.id === option.id &&
            descriptor.options.some((choice) => choice.id === option.value),
        ),
      );
  const traits: TraitsSelectionInput | null =
    selectedProvider && selectedModel && draft?.directSelection
      ? {
          provider: selectedProvider.driverKind,
          instanceId: selectedProvider.instanceId,
          models: [
            {
              ...selectedModel,
              capabilities: { ...selectedModel.capabilities, optionDescriptors },
            },
          ],
          model: draft.directSelection.model,
          modelOptions: selectedOptions,
          allowPromptInjectedEffort: false,
          onModelOptionsChange: (options) => {
            if (saving || !permitted || !draft.directSelection) return;
            const { options: _previous, ...selection } = draft.directSelection;
            setDraft({
              ...draft,
              directSelection: { ...selection, ...(options ? { options } : {}) },
            });
          },
        }
      : null;
  const effort = describeComposerEffort(traits, "label", "sm", messages);
  const firstReadyProvider = entries.find(
    (entry) =>
      isProviderInstancePickerReady(entry) &&
      modelOptions.get(entry.instanceId)?.some((model) => !model.isUnavailable),
  );
  const activeInstanceId = draft?.directSelection?.instanceId ?? firstReadyProvider?.instanceId;

  const editing = draft !== null && Object.hasOwn(agentsMap, draft.id);
  const slugConflict =
    !!draft?.slug.trim() &&
    agents.some(
      (agent) =>
        agent.id !== draft.id && agent.slug?.toLowerCase() === draft.slug.trim().toLowerCase(),
    );
  const skillsError = draft ? validateScopeDraft(draft.skills, gt) : null;
  const mcpError = draft ? validateScopeDraft(draft.mcp, gt) : null;

  const modelValid =
    draft === null
      ? false
      : draft.modelKind === "virtual"
        ? !!draft.virtualModelId && Object.hasOwn(virtualModels, draft.virtualModelId)
        : isRemoteDraft
          ? draft.directSelection !== null
          : selectedProvider !== undefined &&
            isProviderInstancePickerReady(selectedProvider) &&
            selectedModel !== undefined;

  const canSave =
    permitted &&
    !saving &&
    draft !== null &&
    !!draft.name.trim() &&
    modelValid &&
    !slugConflict &&
    !skillsError &&
    !mcpError;

  const writeAgents = async (patch: Record<AgentId, Agent | null>) => {
    if (!permitted || saving) return;
    setSaving(true);
    const result = await update({
      environmentId: props.environmentId,
      input: { patch: { agents: patch } },
    });
    setSaving(false);
    if (result._tag === "Success") {
      setDraft(null);
      setRemoving(null);
    }
  };

  const openCreate = (event: { currentTarget: HTMLButtonElement }) => {
    openerRef.current = event.currentTarget;
    setDraft({
      id: AgentId.make(randomUUID()),
      name: "",
      slug: "",
      description: "",
      instructions: "",
      modelKind: "direct",
      targetEnvironmentId: undefined,
      directSelection: firstReadyProvider
        ? {
            instanceId: firstReadyProvider.instanceId,
            model:
              modelOptions.get(firstReadyProvider.instanceId)?.find((m) => !m.isUnavailable)
                ?.slug ?? "",
          }
        : null,
      virtualModelId: virtualModelEntries[0]?.[0] ?? "",
      skills: { mode: "default", items: [], required: [] },
      mcp: { mode: "default", items: [], required: [] },
    });
  };

  const openEdit = (agent: Agent) => {
    setDraft({
      id: agent.id,
      name: agent.name,
      slug: agent.slug ?? "",
      description: agent.description ?? "",
      instructions: agent.instructions ?? "",
      modelKind: agent.model.kind,
      targetEnvironmentId:
        agent.model.kind === "direct" ? agent.model.target.environmentId : undefined,
      directSelection:
        agent.model.kind === "direct"
          ? {
              instanceId: agent.model.target.instanceId,
              model: agent.model.target.model,
              ...(agent.model.target.options ? { options: agent.model.target.options } : {}),
            }
          : null,
      virtualModelId: agent.model.kind === "virtual" ? agent.model.virtualModelId : "",
      skills: scopeToDraft(agent.skills),
      mcp: scopeToDraft(agent.mcp),
    });
  };

  const finalFocus = () => (openerRef.current?.isConnected ? openerRef.current : addRef.current);

  const selectedVirtualMeta =
    draft?.modelKind === "virtual" && draft.virtualModelId && virtualModels[draft.virtualModelId]
      ? virtualModelMeta(
          draft.virtualModelId,
          virtualModels[draft.virtualModelId]!,
          props.environmentId,
          t,
          gt,
        )
      : null;

  return (
    <>
      <SettingsSection
        id="personal-agents"
        title={
          <span className="inline-flex items-center gap-2">
            <span>{gt`Agents`}</span>
            <span className="text-sm font-normal tabular-nums text-muted-foreground">
              {agents.length}
            </span>
          </span>
        }
        description={gt`Bundle instructions, skill/MCP scopes, and a model or cross-machine pool.`}
        headerAction={
          <SharedTooltipTrigger
            label={gt({ context: "personal agent" })`Add agent`}
            render={
              <Button
                ref={addRef}
                size="icon-sm"
                variant="ghost-muted"
                aria-label={gt({ context: "personal agent" })`Add agent`}
                disabled={!permitted || saving}
                onClick={openCreate}
              />
            }
          >
            <PlusIcon aria-hidden strokeWidth="1.5" className="size-[18px]" />
          </SharedTooltipTrigger>
        }
      >
        {agents.length === 0 ? (
          <p className="px-3 py-5 text-sm text-muted-foreground sm:px-4">
            {gt`No personal agents yet.`}
          </p>
        ) : (
          <ul className="divide-y divide-border">
            {agents.map((agent) => {
              const skillsText = scopeSummary(agent.skills, gt`Skills`, gt);
              const mcpText = scopeSummary(agent.mcp, gt`MCP`, gt);
              const vmEntry =
                agent.model.kind === "virtual"
                  ? virtualModels[agent.model.virtualModelId]
                  : undefined;
              const vmMeta =
                agent.model.kind === "virtual" && vmEntry
                  ? virtualModelMeta(
                      agent.model.virtualModelId,
                      vmEntry,
                      props.environmentId,
                      t,
                      gt,
                    )
                  : null;
              const directTarget = agent.model.kind === "direct" ? agent.model.target : null;
              const remoteLabel =
                directTarget?.environmentId && directTarget.environmentId !== props.environmentId
                  ? (linkedEnvironments.get(directTarget.environmentId) ??
                    peerCatalog.environments.find(
                      (peer) => peer.environmentId === directTarget.environmentId,
                    )?.label ??
                    directTarget.environmentId)
                  : null;
              return (
                <li
                  key={agent.id}
                  className="group flex min-w-0 items-center gap-4 px-3 py-3.5 sm:px-4"
                >
                  <div className="grid min-w-0 flex-1 gap-1.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="wrap-anywhere text-sm font-medium">{agent.name}</h3>
                      {agent.slug ? (
                        <Badge variant="outline" render={<code />}>
                          {agent.slug}
                        </Badge>
                      ) : null}
                      {directTarget === null ? (
                        <Badge variant="secondary">
                          {vmMeta
                            ? gt`Pool: ${{ name: vmMeta.name }} (${{ count: vmMeta.count }})`
                            : gt`Pool: ${{
                                name:
                                  agent.model.kind === "virtual" ? agent.model.virtualModelId : "",
                              }}`}
                        </Badge>
                      ) : (
                        <Badge variant="outline">
                          {entries.find((p) => p.instanceId === directTarget.instanceId)
                            ?.displayName ?? directTarget.instanceId}{" "}
                          · {directTarget.model}
                        </Badge>
                      )}
                      {remoteLabel ? (
                        <Badge variant="outline" data-privacy="project">
                          {remoteLabel}
                        </Badge>
                      ) : null}
                    </div>
                    {agent.description ? (
                      <p className="line-clamp-2 text-sm text-muted-foreground">
                        {agent.description}
                      </p>
                    ) : null}
                    {skillsText || mcpText ? (
                      <div className="flex flex-wrap gap-2 text-xs text-muted-foreground">
                        {skillsText ? <span>{skillsText}</span> : null}
                        {mcpText ? <span>{mcpText}</span> : null}
                      </div>
                    ) : null}
                  </div>
                  <div className="shrink-0 sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100 pointer-coarse:opacity-100 has-[[data-popup-open]]:opacity-100">
                    <Menu>
                      <MenuTrigger
                        render={
                          <Button
                            size="icon-sm"
                            variant="ghost-muted"
                            disabled={!permitted || saving}
                            aria-label={gt`Actions for ${{ name: agent.name }}`}
                          />
                        }
                        onClick={(event) => {
                          openerRef.current = event.currentTarget;
                        }}
                      >
                        <MoreVerticalIcon aria-hidden strokeWidth="1.5" className="size-[18px]" />
                      </MenuTrigger>
                      <MenuPopup align="end">
                        <MenuItem onClick={() => openEdit(agent)}>{gt`Edit`}</MenuItem>
                        <MenuItem variant="destructive" onClick={() => setRemoving(agent)}>
                          {gt`Delete`}
                        </MenuItem>
                      </MenuPopup>
                    </Menu>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </SettingsSection>

      <Dialog
        open={draft !== null}
        onOpenChange={(open) => {
          if (!open && !saving) setDraft(null);
        }}
      >
        <DialogPopup initialFocus={nameRef} finalFocus={finalFocus}>
          <DialogHeader>
            <DialogTitle>
              {editing ? gt`Edit agent` : gt({ context: "personal agent" })`Add agent`}
            </DialogTitle>
            <DialogDescription>{gt`Saved on ${{ environment: props.label }}`}</DialogDescription>
          </DialogHeader>
          {draft === null ? null : (
            <DialogPanel>
              <form
                id={formId}
                className="grid gap-5"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (!canSave) return;
                  const model: AgentModelConfig =
                    draft.modelKind === "virtual"
                      ? { kind: "virtual", virtualModelId: draft.virtualModelId }
                      : {
                          kind: "direct",
                          target: {
                            ...(draft.targetEnvironmentId &&
                            draft.targetEnvironmentId !== props.environmentId
                              ? { environmentId: draft.targetEnvironmentId }
                              : {}),
                            instanceId: draft.directSelection!.instanceId,
                            model: draft.directSelection!.model,
                            ...(selectedOptions?.length ? { options: selectedOptions } : {}),
                          },
                        };
                  const skillsScope = draftToScope(draft.skills);
                  const mcpScope = draftToScope(draft.mcp);
                  const savedAgent: Agent = {
                    id: draft.id,
                    name: draft.name.trim(),
                    ...(draft.slug.trim() ? { slug: draft.slug.trim() } : {}),
                    ...(draft.description.trim() ? { description: draft.description.trim() } : {}),
                    ...(draft.instructions.trim()
                      ? { instructions: draft.instructions.trim() }
                      : {}),
                    model,
                    ...(skillsScope ? { skills: skillsScope } : {}),
                    ...(mcpScope ? { mcp: mcpScope } : {}),
                  };
                  void writeAgents({ [draft.id]: savedAgent });
                }}
              >
                <div className="grid gap-2">
                  <Label htmlFor={formId + "-name"}>
                    {gt({ context: "agent display name" })`Name`}
                  </Label>
                  <Input
                    ref={nameRef}
                    id={formId + "-name"}
                    value={draft.name}
                    maxLength={80}
                    autoComplete="off"
                    disabled={saving || !permitted}
                    onChange={(event) => setDraft({ ...draft, name: event.target.value })}
                  />
                </div>
                <div className="grid gap-2">
                  <Label htmlFor={formId + "-slug"}>{gt`Slug`}</Label>
                  <Input
                    id={formId + "-slug"}
                    value={draft.slug}
                    maxLength={80}
                    placeholder={agentSlug({ name: draft.name })}
                    disabled={saving || !permitted}
                    onChange={(event) => setDraft({ ...draft, slug: event.target.value })}
                  />
                  {slugConflict ? (
                    <p role="alert" className="text-sm text-destructive">
                      {gt`This slug is already in use.`}
                    </p>
                  ) : null}
                </div>
                <div className="grid gap-2">
                  <Label htmlFor={formId + "-description"}>{gt`Description`}</Label>
                  <Input
                    id={formId + "-description"}
                    value={draft.description}
                    maxLength={500}
                    disabled={saving || !permitted}
                    onChange={(event) => setDraft({ ...draft, description: event.target.value })}
                  />
                </div>
                <div className="grid gap-2">
                  <Label htmlFor={formId + "-instructions"}>{gt`Instructions`}</Label>
                  <Textarea
                    id={formId + "-instructions"}
                    value={draft.instructions}
                    maxLength={32000}
                    rows={5}
                    disabled={saving || !permitted}
                    onChange={(event) => setDraft({ ...draft, instructions: event.target.value })}
                  />
                </div>

                <div className="grid gap-2">
                  <Label render={<span />}>{gt`Model configuration`}</Label>
                  <Select
                    value={draft.modelKind}
                    disabled={saving || !permitted}
                    onValueChange={(value) => {
                      if (value !== "direct" && value !== "virtual") return;
                      setDraft({
                        ...draft,
                        modelKind: value,
                        virtualModelId:
                          value === "virtual"
                            ? draft.virtualModelId || (virtualModelEntries[0]?.[0] ?? "")
                            : draft.virtualModelId,
                      });
                    }}
                  >
                    <SelectTrigger aria-label={gt`Agent model mode`}>
                      <SelectValue>
                        {draft.modelKind === "virtual" ? gt`Virtual model pool` : gt`Direct model`}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      <SelectItem value="direct">{gt`Direct model`}</SelectItem>
                      <SelectItem value="virtual">{gt`Virtual model pool`}</SelectItem>
                    </SelectPopup>
                  </Select>

                  {draft.modelKind === "virtual" ? (
                    virtualModelEntries.length === 0 ? (
                      <p className="text-sm text-muted-foreground">
                        {gt`No virtual models configured yet. Create one in Settings → Models.`}
                      </p>
                    ) : (
                      <div className="grid gap-1.5">
                        <Select
                          value={draft.virtualModelId}
                          disabled={saving || !permitted}
                          onValueChange={(value) => {
                            if (value !== null) setDraft({ ...draft, virtualModelId: value });
                          }}
                        >
                          <SelectTrigger aria-label={gt`Virtual model pool`}>
                            <SelectValue>
                              {selectedVirtualMeta
                                ? selectedVirtualMeta.name
                                : gt`Choose virtual model`}
                            </SelectValue>
                          </SelectTrigger>
                          <SelectPopup>
                            {virtualModelEntries.map(([vmId, entry]) => {
                              const meta = virtualModelMeta(
                                vmId,
                                entry,
                                props.environmentId,
                                t,
                                gt,
                              );
                              return (
                                <SelectItem key={vmId} value={vmId}>
                                  {gt`${{ name: meta.name }} · ${{ strategy: meta.strategy }} · ${{ count: meta.count }}`}
                                </SelectItem>
                              );
                            })}
                          </SelectPopup>
                        </Select>
                        {selectedVirtualMeta ? (
                          <p className="text-xs text-muted-foreground">
                            {gt`Strategy: ${{ strategy: selectedVirtualMeta.strategy }} · Candidates: ${{ count: selectedVirtualMeta.count }}`}
                          </p>
                        ) : null}
                      </div>
                    )
                  ) : (
                    <div className="grid gap-2">
                      {selectablePeers.length > 0 || isRemoteDraft ? (
                        <Select
                          value={draft.targetEnvironmentId ?? props.environmentId}
                          disabled={saving || !permitted}
                          onValueChange={(value) => {
                            if (value === null) return;
                            const nextEnv =
                              value === props.environmentId ? undefined : (value as EnvironmentId);
                            setDraft({
                              ...draft,
                              targetEnvironmentId: nextEnv,
                              directSelection: null,
                            });
                          }}
                        >
                          <SelectTrigger aria-label={gt`Target machine`}>
                            <SelectValue>
                              {isRemoteDraft
                                ? (selectedPeer?.label ??
                                  linkedEnvironments.get(draft.targetEnvironmentId!) ??
                                  draft.targetEnvironmentId)
                                : gt`This machine (${{ environment: props.label }})`}
                            </SelectValue>
                          </SelectTrigger>
                          <SelectPopup>
                            <SelectItem value={props.environmentId}>
                              {gt`This machine (${{ environment: props.label }})`}
                            </SelectItem>
                            {selectablePeers.map((peer) => (
                              <SelectItem key={peer.environmentId} value={peer.environmentId}>
                                {peer.label}
                              </SelectItem>
                            ))}
                          </SelectPopup>
                        </Select>
                      ) : null}

                      {isRemoteDraft ? (
                        remoteModelChoices.length === 0 ? (
                          <p className="text-sm text-muted-foreground">
                            {peerCatalog.isPending
                              ? gt`Loading models from linked machine…`
                              : gt`No runnable models found on this linked machine.`}
                          </p>
                        ) : (
                          <Select
                            value={
                              draft.directSelection
                                ? `${draft.directSelection.instanceId}\u0000${draft.directSelection.model}`
                                : ""
                            }
                            disabled={saving || !permitted}
                            onValueChange={(value) => {
                              if (!value) return;
                              const matched = remoteModelChoices.find(
                                (choice) => choice.key === value,
                              );
                              if (!matched) return;
                              setDraft({
                                ...draft,
                                directSelection: {
                                  instanceId: matched.instanceId,
                                  model: matched.model,
                                },
                              });
                            }}
                          >
                            <SelectTrigger aria-label={gt`Remote provider and model`}>
                              <SelectValue>
                                {draft.directSelection
                                  ? (remoteModelChoices.find(
                                      (choice) =>
                                        choice.instanceId === draft.directSelection?.instanceId &&
                                        choice.model === draft.directSelection?.model,
                                    )?.label ??
                                    `${draft.directSelection.instanceId} · ${draft.directSelection.model}`)
                                  : gt`Choose model`}
                              </SelectValue>
                            </SelectTrigger>
                            <SelectPopup>
                              {remoteModelChoices.map((choice) => (
                                <SelectItem key={choice.key} value={choice.key}>
                                  {choice.label}
                                </SelectItem>
                              ))}
                            </SelectPopup>
                          </Select>
                        )
                      ) : activeInstanceId === undefined ? (
                        <p className="text-sm text-muted-foreground">
                          {gt`No available models. Set up a provider first.`}
                        </p>
                      ) : (
                        <ProviderModelPicker
                          environmentId={props.environmentId}
                          activeInstanceId={activeInstanceId}
                          model={draft.directSelection?.model ?? ""}
                          {...(draft.directSelection === null
                            ? { triggerLabel: gt`Choose model` }
                            : {})}
                          settingLabel={gt`Provider and model`}
                          triggerClassName={
                            SETTINGS_PICKER_TRIGGER_CLASSNAME + " w-full sm:max-w-none"
                          }
                          lockedProvider={null}
                          instanceEntries={entries}
                          modelOptionsByInstance={modelOptions}
                          isComposerOwned={false}
                          triggerSuffix={effort.suffix}
                          triggerDetail={effort.detail}
                          effortColumn={<ComposerEffortColumn traits={traits} />}
                          footer={<ComposerPickerFooter traits={traits} />}
                          disabled={saving || !permitted}
                          onInstanceModelChange={(instanceId, model) =>
                            setDraft({
                              ...draft,
                              directSelection:
                                draft.directSelection?.instanceId === instanceId &&
                                draft.directSelection.model === model
                                  ? draft.directSelection
                                  : { instanceId, model },
                            })
                          }
                        />
                      )}
                    </div>
                  )}
                </div>

                <ToolScopeEditor
                  idPrefix={formId + "-skills"}
                  label={gt`Skills scope`}
                  value={draft.skills}
                  knownNames={availableSkills}
                  disabled={saving || !permitted}
                  error={skillsError}
                  onChange={(skills) => setDraft({ ...draft, skills })}
                />

                <ToolScopeEditor
                  idPrefix={formId + "-mcp"}
                  label={gt`MCP servers scope`}
                  value={draft.mcp}
                  knownNames={availableMcpServers}
                  disabled={saving || !permitted}
                  error={mcpError}
                  onChange={(mcp) => setDraft({ ...draft, mcp })}
                />
              </form>
            </DialogPanel>
          )}
          <DialogFooter variant="bare">
            <Button variant="outline" disabled={saving} onClick={() => setDraft(null)}>
              {gt`Cancel`}
            </Button>
            <Button type="submit" form={formId} disabled={!canSave}>
              {saving ? <Spinner /> : null}
              {saving
                ? gt`Saving…`
                : editing
                  ? gt`Save changes`
                  : gt({ context: "personal agent" })`Add agent`}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>

      <AlertDialog
        open={removing !== null}
        onOpenChange={(open) => {
          if (!open && !saving) setRemoving(null);
        }}
      >
        <AlertDialogPopup finalFocus={finalFocus}>
          <AlertDialogHeader>
            <AlertDialogTitle>{gt`Delete agent?`}</AlertDialogTitle>
            <AlertDialogDescription>
              {gt`Delete ${{ name: removing?.name ?? "" }}? Existing threads keep their frozen agent snapshot.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" disabled={saving} />}>
              {gt`Cancel`}
            </AlertDialogClose>
            <Button
              variant="destructive"
              disabled={saving || !permitted}
              onClick={() => {
                if (removing) void writeAgents({ [removing.id]: null });
              }}
            >
              {saving ? <Spinner /> : null}
              {gt`Delete`}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}
