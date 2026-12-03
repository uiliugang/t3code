import { useFocusEffect } from "@react-navigation/native";
import {
  resolveDraftProjectSelection,
  type ResolvedDraftProjectSelection,
} from "@t3tools/client-runtime/operations/create-workspace";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { AuthSettingsWriteScope, type EnvironmentId } from "@t3tools/contracts";
import { formatProjectDisplayName } from "@t3tools/shared/projectPresentation";
import { useGT, useMessages } from "gt-react-native";
import { useCallback, useRef, useState } from "react";
import { Keyboard, Pressable, type TextInputInstance, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppBar } from "../../components/ui/AppBar";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { SearchField } from "../../components/ui/SearchField";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { useHardwareBack } from "../../lib/backHandler";
import { cn } from "../../lib/cn";
import { useProjectPresentation } from "../../lib/useProjectPresentation";
import { scopedProjectKey } from "../../lib/scopedEntities";
import { readEnvironmentScope } from "../../state/session";

export type WorkspaceProjectSelection = ResolvedDraftProjectSelection<EnvironmentProject>;

export function NewTaskMultipleProjectsPicker(props: {
  readonly candidates: readonly EnvironmentProject[];
  readonly projects: readonly EnvironmentProject[];
  readonly environmentLabels: ReadonlyMap<EnvironmentId, string>;
  readonly onCancel: () => void;
  readonly onApply: (selection: WorkspaceProjectSelection, signal: AbortSignal) => Promise<void>;
}) {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const { capitalizeProjectNames } = useProjectPresentation();
  const [search, setSearch] = useState("");
  const inputRef = useRef<TextInputInstance>(null);
  const [selectedKeys, setSelectedKeys] = useState<readonly string[]>([]);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pending = useRef<AbortController | null>(null);
  useFocusEffect(useCallback(() => () => pending.current?.abort(), []));

  const cancel = () => {
    pending.current?.abort();
    Keyboard.dismiss();
    props.onCancel();
  };
  useHardwareBack(true, () => {
    cancel();
    return true;
  });

  const entries = props.candidates.map((project) => ({
    project,
    key: scopedProjectKey(project.environmentId, project.id),
  }));
  const byKey = new Map(entries.map(({ key, project }) => [key, project]));
  const selected = selectedKeys.flatMap((key) => byKey.get(key) ?? []);
  const environmentId = selected[0]?.environmentId;
  const selectionAvailable = selected.length === selectedKeys.length;
  const selection = selectionAvailable
    ? resolveDraftProjectSelection(selected, props.projects)
    : null;
  const showEnvironments =
    new Set(props.candidates.map((project) => project.environmentId)).size > 1;
  const query = search.trim().toLowerCase();
  const visible = entries.filter(
    ({ project }) =>
      (environmentId === undefined || project.environmentId === environmentId) &&
      (project.title.toLowerCase().includes(query) ||
        project.workspaceRoot.toLowerCase().includes(query)),
  );

  const choose = (key: string, project: EnvironmentProject) => {
    if (pending.current || (environmentId && environmentId !== project.environmentId)) return;
    setError(null);
    const validKeys = selectedKeys.filter((key) => byKey.has(key));
    if (validKeys.includes(key)) {
      setSelectedKeys(validKeys.filter((selectedKey) => selectedKey !== key));
    } else if (resolveDraftProjectSelection([...selected, project], props.projects)) {
      setSelectedKeys([...validKeys, key]);
    } else {
      setError(gt("Choose up to 16 repositories from one environment."));
    }
  };

  const apply = async () => {
    if (pending.current || !selection || !environmentId) return;
    const resolved = resolveDraftProjectSelection(selected, props.projects, {
      includeSetupScripts: readEnvironmentScope(environmentId, AuthSettingsWriteScope),
    });
    if (!resolved) return;
    const request = new AbortController();
    pending.current = request;
    Keyboard.dismiss();
    setApplying(true);
    setError(null);
    try {
      await props.onApply(resolved, request.signal);
    } catch (cause) {
      if (!request.signal.aborted) {
        setError(errorDisplayMessage(cause, m) ?? gt("Could not open the workspace. Try again."));
      }
    }
    pending.current = null;
    setApplying(false);
  };

  const feedback = !selectionAvailable
    ? gt("A selected project is no longer available. Choose projects again.")
    : error;

  return (
    <View className="flex-1 bg-sheet">
      <AppBar title={gt("Select multiple projects")} onBack={cancel} hideBottomBorder />
      <ScreenContent>
        <View className="w-full max-w-[720px] flex-row self-center px-4 pt-4">
          <SearchField
            inputRef={inputRef}
            autoFocus={false}
            accessibilityLabel={gt("Search projects")}
            clearAccessibilityLabel={gt("Clear search")}
            placeholder={gt("Search projects")}
            value={search}
            onChangeText={setSearch}
          />
        </View>
        <ScreenScrollView
          className="flex-1"
          contentContainerClassName="gap-1 px-4 py-4"
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
        >
          {visible.map(({ key, project }) => {
            const checked = selectedKeys.includes(key);
            const primary = key === selectedKeys[0];
            const environmentLabel = showEnvironments
              ? props.environmentLabels.get(project.environmentId)
              : undefined;
            const primaryLabel = primary ? gt("Primary project") : undefined;
            return (
              <Pressable
                key={key}
                accessibilityRole="checkbox"
                accessibilityLabel={[
                  project.title,
                  project.workspaceRoot,
                  environmentLabel,
                  primaryLabel,
                ]
                  .filter(Boolean)
                  .join(", ")}
                accessibilityState={{ checked, disabled: applying }}
                disabled={applying}
                onPress={() => choose(key, project)}
                className={cn(
                  "min-h-16 flex-row items-center gap-3 rounded-xl px-3 py-3 active:bg-subtle",
                  checked && "bg-subtle",
                )}
              >
                <View className="min-w-0 flex-1 gap-1">
                  <View className="flex-row items-center gap-2">
                    <Text className="min-w-0 flex-1 text-base font-t3-medium" numberOfLines={1}>
                      {formatProjectDisplayName(project.title, capitalizeProjectNames)}
                    </Text>
                    {primaryLabel ? (
                      <Text className="shrink text-xs text-foreground-muted">{primaryLabel}</Text>
                    ) : null}
                  </View>
                  <Text
                    className="text-xs text-foreground-muted"
                    numberOfLines={1}
                    ellipsizeMode="middle"
                  >
                    {project.workspaceRoot}
                  </Text>
                  {environmentLabel ? (
                    <Text className="text-xs text-foreground-muted" numberOfLines={1}>
                      {environmentLabel}
                    </Text>
                  ) : null}
                </View>
                <View
                  accessibilityElementsHidden
                  importantForAccessibility="no-hide-descendants"
                  className={cn(
                    "size-6 shrink-0 items-center justify-center rounded-md border",
                    checked ? "border-focus" : "border-foreground-muted",
                  )}
                >
                  {checked ? (
                    <SymbolView name="checkmark" size={18} tintColorClassName="accent-focus" />
                  ) : null}
                </View>
              </Pressable>
            );
          })}
          {visible.length === 0 ? (
            <Text className="px-3 py-4 text-center text-foreground-muted">
              {gt("No matching projects")}
            </Text>
          ) : null}
        </ScreenScrollView>
        <View
          className="w-full max-w-[720px] gap-2 self-center px-4 pt-2"
          style={{ paddingBottom: Math.max(16, insets.bottom) }}
        >
          {selected.length > 1 ? (
            <Text accessibilityLiveRegion="polite" className="text-sm text-foreground-muted">
              {gt("{count} projects selected", { count: selected.length })}
            </Text>
          ) : null}
          {feedback ? (
            <Text accessibilityLiveRegion="polite" className="text-sm text-danger-foreground">
              {feedback}
            </Text>
          ) : null}
          <View className="flex-row items-stretch gap-2">
            <View>
              <Button label={gt("Cancel")} stretch onPress={cancel} />
            </View>
            <View className="min-w-0 flex-1">
              <Button
                label={
                  selection?.kind === "adhoc-group"
                    ? gt("Create workspace and continue")
                    : gt("Continue")
                }
                tone="primary"
                fullWidth
                stretch
                disabled={!selection}
                loading={applying}
                onPress={() => void apply()}
              />
            </View>
          </View>
        </View>
      </ScreenContent>
    </View>
  );
}
