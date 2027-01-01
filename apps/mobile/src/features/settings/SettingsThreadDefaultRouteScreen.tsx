import { LegendList } from "@legendapp/list/react-native";
import { type StaticScreenProps, useNavigation, usePreventRemove } from "@react-navigation/native";
import { getAddProjectInitialQuery } from "@t3tools/client-runtime/operations/projects";
import {
  AuthFilesystemReadScope,
  AuthSettingsWriteScope,
  type ServerSettingsPatch,
  type SettingsModelSelection,
} from "@t3tools/contracts";
import { virtualModelName, virtualModelReference } from "@t3tools/shared/virtualModels";
import { useGT, useMessages } from "gt-react-native";
import { useRef, useState, type ReactNode } from "react";
import { Keyboard, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListInputRow } from "../../components/ui/ListInputRow";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { useSearchToolbarInset } from "../../components/ui/useBarInset";
import { useUiTranslation } from "../../lib/useUiTranslation";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { filesystemEnvironment } from "../../state/filesystem";
import { readEnvironmentScope, useEnvironmentsWithScope } from "../../state/session";
import { useAtomQueryRunner } from "../../state/use-atom-query-runner";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";
import {
  managedSettingReason,
  planMobileScopedSettingsClear,
  planMobileScopedSettingsPatch,
  resolveMobileSettingsTargets,
  THREAD_DEFAULT_LABELS,
  threadDefaultsScopeKey,
  uniformMobileSetting,
  type ScopedMobileSettingsTarget,
  type ThreadDefaultKey,
} from "./settings-scoped-server";
import { useSettingsWriter } from "./useSettingsWriter";
import { useThreadDefaultModels } from "./useThreadDefaultModels";

type Params = { readonly setting: ThreadDefaultKey; readonly scopeKey: string };

function DefaultModelPicker(props: {
  readonly title: string;
  readonly subtitle: string;
  readonly targets: readonly ScopedMobileSettingsTarget[];
  readonly saving: boolean;
  readonly inherit: ReactNode;
  readonly save: (selection: SettingsModelSelection | null) => void;
}) {
  const gt = useGT();
  const t = useUiTranslation();
  const insets = useSafeAreaInsets();
  const [query, setQuery] = useState("");
  const search = {
    value: query,
    onChangeText: setQuery,
    placeholder: gt`Find a model`,
    clearAccessibilityLabel: gt`Clear model search`,
    mode: "inline" as const,
    compactToolbar: true,
  };
  const inset = useSearchToolbarInset(search);
  const { catalogs, model, unavailable } = useThreadDefaultModels(props.targets);
  const first = catalogs[0]!;
  const current = model?.saved;
  const choices = [
    ...Object.entries(first.settings.virtualModels ?? {}).map(([id, entry]) => ({
      label: entry.name ?? virtualModelName(id, t),
      detail: t("Virtual models"),
      selection: virtualModelReference(id),
    })),
    ...first.options().map(({ label, providerLabel, selection }) => ({
      label,
      detail:
        providerLabel === selection.instanceId
          ? providerLabel
          : `${providerLabel} · ${selection.instanceId}`,
      selection,
    })),
  ].filter(({ selection }) => catalogs.every((catalog) => catalog.supportsRoots(selection)));
  const needle = query.trim().toLocaleLowerCase();
  const rows = !needle
    ? choices
    : choices.filter(({ label, detail, selection }) =>
        [label, detail, selection.model].some((value) =>
          value.toLocaleLowerCase().includes(needle),
        ),
      );
  const choose = (selection: SettingsModelSelection) => {
    const shown = first.config?.providers.find((p) => p.instanceId === selection.instanceId);
    const missing = catalogs.filter((catalog) => {
      const provider = catalog.providerForPick(selection);
      return (
        !provider ||
        (!selection.virtualModelId &&
          (provider.driver !== shown?.driver ||
            (provider.customModelsOnly === true) !== (shown?.customModelsOnly === true)))
      );
    });
    if (missing.length) {
      Dialog.alert(
        gt`Model unavailable`,
        gt`Choose a model available on ${{ environments: missing.map(({ label }) => label).join(", ") }}, or select fewer environments.`,
      );
      return;
    }
    props.save(selection);
  };
  return (
    <SettingsScreen
      title={props.title}
      subtitle={props.subtitle}
      search={search}
      guardBack={props.saving}
    >
      <LegendList
        renderScrollComponent={NativeScrollView}
        className="flex-1"
        data={rows}
        estimatedItemSize={64}
        keyExtractor={({ selection }) => JSON.stringify([selection.instanceId, selection.model])}
        keyboardShouldPersistTaps="handled"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={{
          paddingHorizontal: 16,
          paddingTop: 16,
          paddingBottom: Math.max(insets.bottom, inset) + 16,
        }}
        ListHeaderComponent={
          <View className="gap-3 pb-3">
            {unavailable ? (
              <Text className="text-danger-foreground">
                {gt`Default model unavailable on ${{ environments: unavailable }}.`}
              </Text>
            ) : null}
            {props.inherit}
            {!needle ? (
              <SettingsSection>
                <ListChoiceRow
                  label={gt`Automatic`}
                  selected={current === null}
                  disabled={props.saving}
                  onPress={() => props.save(null)}
                />
              </SettingsSection>
            ) : null}
          </View>
        }
        ListEmptyComponent={
          <Text className="p-4 text-center text-foreground-muted">
            {needle ? gt`No matching models` : gt`No available models`}
          </Text>
        }
        renderItem={({ item, index }) => {
          const selected =
            current?.instanceId === item.selection.instanceId &&
            current.model === item.selection.model;
          return (
            <ListChoiceRow
              label={item.label}
              description={item.detail}
              selected={selected}
              separated={index > 0}
              disabled={props.saving}
              onPress={() => choose(selected && current ? current : item.selection)}
            />
          );
        }}
      />
    </SettingsScreen>
  );
}

export function SettingsThreadDefaultRouteScreen({ route }: StaticScreenProps<Params>) {
  const { setting, scopeKey } = route.params;
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const { selectedTargets, selectedProjectKey, projectGroups } = useSettingsEnvironmentFilter();
  const projectSelected = selectedProjectKey !== null;
  const members = projectGroups.find((group) => group.key === selectedProjectKey)?.members;
  const targets = resolveMobileSettingsTargets(
    selectedTargets,
    projectSelected ? (members?.map(({ project }) => project) ?? []) : null,
  );
  const writable = useEnvironmentsWithScope(selectedTargets, AuthSettingsWriteScope);
  const write = useSettingsWriter();
  const metadata = useAtomQueryRunner(filesystemEnvironment.getMetadata, {
    refresh: true,
    reportFailure: false,
  });
  const [initial] = useState(() =>
    setting === "defaultModelSelection" ? null : uniformMobileSetting(targets, setting),
  );
  const [text, setText] = useState(initial ?? "");
  const [edited, setEdited] = useState(false);
  const [retry, setRetry] = useState(false);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const busy = useRef(false);
  const saved = useRef(false);
  const dirty = edited && (retry || text.trim() !== initial);
  usePreventRemove(saving || dirty, ({ data }) => {
    if (saved.current) navigation.dispatch(data.action);
    else if (!busy.current) {
      Dialog.confirm({
        title: gt`Discard unsaved changes?`,
        cancelText: gt`Keep editing`,
        confirmText: gt`Discard changes`,
        destructive: true,
        onConfirm: () => navigation.dispatch(data.action),
      });
    }
  });

  const title = m(THREAD_DEFAULT_LABELS[setting]);
  const folder = setting === "addProjectBaseDirectory";
  const blocked =
    targets.length === 0 || threadDefaultsScopeKey(targets) !== scopeKey
      ? gt`The settings selection changed. Reopen this setting to continue.`
      : targets.some(
            ({ environment }) =>
              !writable.has(environment.environmentId) ||
              (projectSelected &&
                (folder ||
                  environment.serverConfig.environment.capabilities.projectSettingsOverrides !==
                    true)),
          )
        ? gt`Read-only`
        : managedSettingReason(targets, [setting], m);
  if (blocked) {
    return (
      <SettingsScreen title={title}>
        <Text className="p-5 text-foreground-muted">{blocked}</Text>
      </SettingsScreen>
    );
  }

  const save = async (patch: ServerSettingsPatch | "inherit") => {
    if (patch !== "inherit" && patch.addProjectBaseDirectory) {
      const path = getAddProjectInitialQuery(patch.addProjectBaseDirectory);
      const errors = await Promise.all(
        targets.map(async ({ environment: { environmentId, label } }) => {
          if (!readEnvironmentScope(environmentId, AuthFilesystemReadScope)) {
            return gt`${{ environment: label }}: This connection cannot browse host folders.`;
          }
          const result = await metadata({ environmentId, input: { paths: [path] } });
          return result._tag === "Success" && result.value.entries[0]?.kind === "directory"
            ? null
            : gt`${{ environment: label }}: Choose an existing, accessible folder.`;
        }),
      );
      if (errors.some(Boolean)) {
        setProblem(errors.filter(Boolean).join("\n"));
        return;
      }
    }
    if (
      !targets.every(({ environment }) =>
        readEnvironmentScope(environment.environmentId, AuthSettingsWriteScope),
      )
    ) {
      Dialog.alert(gt`Read-only`);
      return;
    }
    const writes =
      patch === "inherit"
        ? setting === "addProjectBaseDirectory"
          ? []
          : planMobileScopedSettingsClear(targets, [setting])
        : planMobileScopedSettingsPatch(targets, projectSelected, patch);
    if (writes.length && (await write(targets, writes))) {
      saved.current = true;
      navigation.goBack();
    } else {
      // A failed write can already have reached part of the selection.
      setRetry(true);
    }
  };

  const submit = (patch: ServerSettingsPatch | "inherit") => {
    if (busy.current) return;
    busy.current = true;
    setSaving(true);
    setProblem(null);
    Keyboard.dismiss();
    return save(patch).finally(() => {
      busy.current = false;
      setSaving(false);
    });
  };

  const inherit =
    projectSelected &&
    setting !== "addProjectBaseDirectory" &&
    targets.some(
      ({ settings, projectId }) =>
        projectId !== null && settings.projectSettingsOverrides[projectId]?.[setting] !== undefined,
    ) ? (
      <Button
        label={gt`Use environment defaults`}
        tone="text"
        disabled={saving}
        onPress={() => void submit("inherit")}
      />
    ) : null;
  const subtitle = [...new Set(targets.map(({ environment }) => environment.label))].join(", ");
  if (setting === "defaultModelSelection") {
    return (
      <DefaultModelPicker
        title={title}
        subtitle={subtitle}
        targets={targets}
        saving={saving}
        inherit={inherit}
        save={(defaultModelSelection) => void submit({ defaultModelSelection })}
      />
    );
  }
  return (
    <SettingsScreen title={title} subtitle={subtitle} guardBack={saving || dirty}>
      <ScreenScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
        contentContainerClassName="gap-4 p-5"
      >
        <SettingsSection
          problem={problem ?? undefined}
          footer={
            folder
              ? gt`Add project starts in this folder. Leave empty to use ${{ path: "~/" }}.`
              : gt`Appended to the prompt for new and regenerated thread titles.`
          }
        >
          <ListInputRow
            accessibilityLabel={title}
            autoFocus
            value={text}
            multiline={!folder}
            disabled={saving}
            {...(folder ? { keyboard: "verbatim" as const } : {})}
            placeholder={
              initial === null
                ? gt({ context: "values differ across targets" })`Mixed`
                : folder
                  ? "~/"
                  : gt`Keep titles to a few words. Lead with the main subject.`
            }
            onChangeText={(value) => {
              setEdited(true);
              setText(value);
              setProblem(null);
            }}
          />
        </SettingsSection>
        <Button
          label={gt`Save`}
          tone="primary"
          loading={saving}
          disabled={!dirty}
          onPress={() => void submit({ [setting]: text.trim() })}
        />
        {inherit}
      </ScreenScrollView>
    </SettingsScreen>
  );
}
