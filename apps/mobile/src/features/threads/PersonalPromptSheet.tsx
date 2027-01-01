import { createPersonalPromptBrowser } from "@t3tools/client-runtime/state/personal-prompts";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useState, useSyncExternalStore } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { Sheet } from "../../components/ui/Sheet";
import { appAtomRegistry } from "../../state/atom-registry";
import { orchestrationEnvironment } from "../../state/orchestration";
import { environmentPresentations } from "../../state/presentation";
import { mobilePreferencesAtom } from "../../state/preferences";
import { environmentSession } from "../../state/session";
import { environmentShell } from "../../state/shell";

export function PersonalPromptSheet(props: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  sessionId: string;
  draft: string;
  valid: () => boolean;
  onInsert: (body: string) => boolean;
  onClose: (inserted: string) => void;
}) {
  const gt = useGT();
  const [inserted, setInserted] = useState("");
  const [browser] = useState(() =>
    createPersonalPromptBrowser({
      environmentId: props.environmentId,
      projectId: props.projectId,
      sessionId: props.sessionId,
      draft: props.draft,
      registry: appAtomRegistry,
      commands: orchestrationEnvironment,
      presentations: environmentPresentations,
      sessions: environmentSession,
      shell: environmentShell.stateValueAtom,
      enabled: () => {
        const settings = appAtomRegistry.get(mobilePreferencesAtom);
        return settings._tag === "Success" && settings.value.personalPromptsEnabled === true;
      },
      subscribeSettings: (listener) => appAtomRegistry.subscribe(mobilePreferencesAtom, listener),
    }),
  );
  const state = useSyncExternalStore(browser.subscribe, browser.snapshot);
  const { rows, selected, scope, query, status, body, issue, busy } = state;
  const current = rows[selected];
  const notice =
    issue === "draft" || status === "expired"
      ? gt`Return to the composer and select a prompt again.`
      : issue === "length"
        ? gt`This prompt would exceed the message limit.`
        : issue === "preview" || status === "failed"
          ? gt`Could not load prompt history.`
          : status === "partial"
            ? gt`Some environments are unavailable.`
            : status === "loading"
              ? gt`Searching…`
              : rows.length
                ? null
                : query
                  ? gt`No matching prompts`
                  : scope === "favorites"
                    ? gt`No favorites yet`
                    : gt`No prompt history yet`;
  return (
    <Sheet
      title={gt`Prompt history`}
      fullHeight
      open={!inserted}
      onClose={() => {
        browser.dismiss();
        props.onClose(inserted);
      }}
      dismissDisabled={busy && !inserted}
      confirm={{
        label: gt`Insert`,
        disabled: busy || !body || !current?.target.writable,
        onPress: () =>
          void browser.apply({ type: "insert" }, props.valid, (text) => {
            if (!props.onInsert(text)) return false;
            setInserted(text);
            return true;
          }),
      }}
    >
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        contentContainerClassName="gap-3 px-5 pt-3 pb-10"
      >
        <TextInput
          accessibilityLabel={gt`Search prompts`}
          placeholder={gt`Search prompts`}
          autoFocus
          autoCapitalize="none"
          autoCorrect={false}
          maxLength={500}
          editable={!busy}
          value={query}
          onChangeText={(next) => browser.search(next, scope)}
        />
        <SegmentedControl
          role="tab"
          selected={scope}
          options={
            [
              { value: "project", label: gt`Current project` },
              { value: "all", label: gt`All projects` },
              { value: "favorites", label: gt`Favorites` },
            ] as const
          }
          onSelect={(next) => {
            if (!busy) browser.search(query, next);
          }}
        />
        {notice && (
          <Text accessibilityLiveRegion="polite" className="text-sm text-foreground-muted">
            {notice}
          </Text>
        )}
        {status === "failed" || status === "partial" || issue === "preview" ? (
          <Button label={gt`Retry`} disabled={busy} onPress={browser.retry} />
        ) : null}
        {current && (
          <>
            <ScrollView
              nestedScrollEnabled
              keyboardShouldPersistTaps="handled"
              className="max-h-52"
            >
              {rows.map((row, index) => (
                <Pressable
                  key={row.digest}
                  accessibilityRole="button"
                  accessibilityState={{ selected: selected === index }}
                  disabled={busy}
                  onPress={() => void browser.preview(index)}
                  className={
                    index === selected
                      ? "gap-1 rounded-lg bg-muted px-3 py-2"
                      : "gap-1 px-3 py-2 active:opacity-70"
                  }
                >
                  {row.name ? (
                    <Text numberOfLines={1} className="font-t3-medium text-sm text-foreground">
                      {row.name}
                    </Text>
                  ) : null}
                  <Text numberOfLines={2} className="text-sm text-foreground">
                    {row.snippet}
                  </Text>
                  <Text numberOfLines={2} className="text-xs text-foreground-muted">
                    {row.project} · {row.target.label} · {new Date(row.time).toLocaleString()}
                  </Text>
                </Pressable>
              ))}
              {state.more && (
                <Button label={gt`Load more`} disabled={busy} onPress={browser.more} />
              )}
            </ScrollView>
            <View className="gap-2 border-t border-border pt-3">
              {current.omitted && (
                <Text className="text-sm text-foreground-muted">{gt`Previous attachments and references are omitted.`}</Text>
              )}
              <Text selectable className="text-base text-foreground">
                {body ?? (issue ? "" : gt`Loading…`)}
              </Text>
            </View>
          </>
        )}
      </ScrollView>
    </Sheet>
  );
}
