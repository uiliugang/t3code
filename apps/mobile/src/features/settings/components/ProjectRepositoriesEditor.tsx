import { useAtomValue } from "@effect/atom-react";
import { serverEnvironment } from "../../../state/server";
import {
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
  WorkspaceRootId,
  type ProjectWorkspaceRoot,
} from "@t3tools/contracts";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useState } from "react";
import { View } from "react-native";
import { AppText, AppTextInput } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import * as Dialog from "../../../components/ui/Dialog";
import { useUiTranslation } from "../../../lib/useUiTranslation";
import { uuidv4 } from "../../../lib/uuid";
import { projectEnvironment } from "../../../state/projects";
import { useAtomCommand } from "../../../state/use-atom-command";
import { useEnvironmentScope } from "../../../state/session";
import { SettingsSection } from "./SettingsSection";
import { useSettingsEnvironmentFilter } from "../settings-environment-filter";
import { derivePhysicalProjectKey } from "@t3tools/client-runtime/state/project-grouping";

export function ProjectRepositoriesEditor({ project }: { project: EnvironmentProject }) {
  const { selectedProjectKey, getSelectedProjectKey, selectProject } =
    useSettingsEnvironmentFilter();
  const config = useAtomValue(serverEnvironment.configValueAtom(project.environmentId));
  const permission = useEnvironmentScope(project.environmentId, AuthOrchestrationOperateScope);
  const canWriteSettings = useEnvironmentScope(project.environmentId, AuthSettingsWriteScope);
  const t = useUiTranslation();
  const allowed = permission && config?.environment.capabilities.multiRepositoryWorkspaces === true;
  const update = useAtomCommand(projectEnvironment.update, { reportFailure: false });
  const [roots, setRoots] = useState<ReadonlyArray<ProjectWorkspaceRoot>>(
    () =>
      project.workspaceConfig?.roots ?? [
        {
          id: WorkspaceRootId.make(uuidv4()),
          alias: project.title,
          sourcePath: project.workspaceRoot,
          description: "",
          accessIntent: "write",
          defaultSelected: true,
          ...(project.scripts.find((script) => script.runOnWorktreeCreate)
            ? { setupScript: project.scripts.find((script) => script.runOnWorktreeCreate)! }
            : {}),
        },
      ],
  );
  const [version, setVersion] = useState(project.workspaceConfig?.version ?? 0);
  const [saving, setSaving] = useState(false);
  const change = (id: WorkspaceRootId, patch: Partial<ProjectWorkspaceRoot>) =>
    setRoots((current) => current.map((root) => (root.id === id ? { ...root, ...patch } : root)));
  const valid =
    roots.length >= 1 &&
    roots.some((root) => root.defaultSelected) &&
    roots.every((root) => root.alias.trim() && root.sourcePath.trim()) &&
    new Set(roots.map((root) => root.alias.trim())).size === roots.length;
  const canSaveRoots =
    allowed &&
    !saving &&
    valid &&
    (canWriteSettings ||
      (!roots.some((root) => root.setupScript !== undefined) &&
        !(project.workspaceConfig?.roots.some((root) => root.setupScript !== undefined) ?? false)));
  const save = async () => {
    if (!canSaveRoots) return;
    setSaving(true);
    const legacyPrimaryRoot = config?.environment.capabilities.repositoryTags !== true;
    const primaryRoot =
      roots.find(
        (root) => root.id === project.workspaceConfig?.primaryRootId && root.defaultSelected,
      ) ??
      roots.find((root) => root.defaultSelected) ??
      roots[0]!;
    const result = await update({
      environmentId: project.environmentId,
      input: {
        projectId: project.id,
        ...(roots.length === 1 || legacyPrimaryRoot
          ? { workspaceRoot: primaryRoot.sourcePath }
          : {}),
        workspaceConfig: {
          roots,
          ...(legacyPrimaryRoot ? { primaryRootId: primaryRoot.id } : {}),
        },
        expectedWorkspaceVersion: version,
      },
    }).finally(() => {
      setSaving(false);
    });
    if (result._tag === "Success") {
      setVersion(result.value.workspaceConfig?.version ?? version);
      if (getSelectedProjectKey() === selectedProjectKey)
        selectProject(
          derivePhysicalProjectKey({ ...result.value, environmentId: project.environmentId }),
        );
      Dialog.alert(t("Repositories saved"));
    } else if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      Dialog.alert(
        t("Failed to save repositories"),
        t(error instanceof Error ? error.message : "An error occurred."),
      );
    }
  };
  return (
    <SettingsSection title={t("Repositories")}>
      <View className="gap-4 p-4">
        <AppText className="text-sm text-foreground-muted">
          {t("New tasks use these repositories. Existing tasks keep their bound group.")}
        </AppText>
        {roots.map((root) => (
          <View key={root.id} className="gap-3 rounded-xl border border-border p-3">
            <AppText>{t("Repository name")}</AppText>
            <AppTextInput
              accessibilityLabel={t("Repository name")}
              editable={allowed && !saving}
              value={root.alias}
              onChangeText={(alias) => change(root.id, { alias })}
            />
            <AppText>{t("Directory on this environment")}</AppText>
            <AppTextInput
              accessibilityLabel={t("Repository directory")}
              autoCapitalize="none"
              autoCorrect={false}
              editable={allowed && !saving}
              value={root.sourcePath}
              onChangeText={(sourcePath) => change(root.id, { sourcePath })}
            />
            <AppText>{t("Repository context")}</AppText>
            <AppTextInput
              accessibilityLabel={t("Repository context")}
              multiline
              numberOfLines={2}
              textAlignVertical="top"
              className="min-h-27"
              maxLength={2000}
              editable={allowed && !saving}
              value={root.description}
              onChangeText={(description) => change(root.id, { description })}
            />
            <AppText>{t("Default base ref")}</AppText>
            <AppTextInput
              accessibilityLabel={t("Default base ref")}
              autoCapitalize="none"
              editable={allowed && !saving}
              placeholder="HEAD"
              value={root.defaultBaseRef ?? ""}
              onChangeText={(value) => {
                const { defaultBaseRef: _base, ...rest } = root;
                setRoots((current) =>
                  current.map((entry) =>
                    entry.id === root.id
                      ? { ...rest, ...(value.trim() ? { defaultBaseRef: value } : {}) }
                      : entry,
                  ),
                );
              }}
            />
            <AppText>{t("Worktree setup command")}</AppText>
            <AppTextInput
              accessibilityLabel={t("Worktree setup command")}
              autoCapitalize="none"
              autoCorrect={false}
              editable={allowed && canWriteSettings && !saving}
              value={root.setupScript?.command ?? ""}
              onChangeText={(value) => {
                const { setupScript: _setup, ...rest } = root;
                setRoots((current) =>
                  current.map((entry) =>
                    entry.id === root.id
                      ? {
                          ...rest,
                          ...(value.trim()
                            ? {
                                setupScript: {
                                  id: `setup-${root.id}`,
                                  name: "Setup",
                                  command: value,
                                  icon: "configure" as const,
                                  runOnWorktreeCreate: true,
                                  async: false,
                                },
                              }
                            : {}),
                        }
                      : entry,
                  ),
                );
              }}
            />
            <Button
              label={t("Remove repository")}
              tone="danger"
              disabled={
                !allowed ||
                saving ||
                roots.length === 1 ||
                (!canWriteSettings && root.setupScript !== undefined)
              }
              onPress={() => setRoots((current) => current.filter((entry) => entry.id !== root.id))}
            />
          </View>
        ))}
        <Button
          label={t("Add repository")}
          disabled={!allowed || saving || roots.length >= 16}
          onPress={() =>
            setRoots((current) => [
              ...current,
              {
                id: WorkspaceRootId.make(uuidv4()),
                alias: "",
                sourcePath: "",
                description: "",
                accessIntent: "write",
                defaultSelected: true,
              },
            ])
          }
        />
        <Button
          label={t("Save repositories")}
          tone="primary"
          loading={saving}
          disabled={!canSaveRoots}
          onPress={() => void save()}
        />
      </View>
    </SettingsSection>
  );
}
