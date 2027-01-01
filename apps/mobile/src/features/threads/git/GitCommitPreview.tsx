import { useAtomValue } from "@effect/atom-react";
import {
  revisionedQuery,
  workingTreeStatusRevision,
} from "@t3tools/client-runtime/state/revisionedQuery";
import {
  isFileDiffCollapsed,
  withFileDiffFold,
  type FileDiffFoldChoices,
} from "@t3tools/client-runtime/pull-request-diff-fold";
import {
  AuthFilesystemReadScope,
  type EnvironmentId,
  type ThreadRepositoryTarget,
  type VcsStatusResult,
} from "@t3tools/contracts";
import { useGT, useLocale, useMessages } from "gt-react-native";
import { useMemo, useState } from "react";
import { View } from "react-native";

import { AppActivityIndicator } from "../../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { diffFilesCollapsedAtom } from "../../../state/diff-preferences";
import { useEnvironmentQuery } from "../../../state/query";
import { reviewEnvironment } from "../../../state/review";
import { useEnvironmentScope } from "../../../state/session";
import { resolveNativeReviewDiffView } from "../../diffs/nativeReviewDiffSurface";
import {
  getCachedNativeReviewDiffData,
  NATIVE_REVIEW_DIFF_CONTENT_WIDTH,
} from "../../review/nativeReviewDiffAdapter";
import type { ReviewSectionItem } from "../../review/reviewModel";
import { useNativeReviewDiffBridge } from "../../review/useNativeReviewDiffBridge";
import { useReviewFileData } from "../../review/useReviewDiffData";
import { useAppearancePreferences } from "../../settings/appearance/AppearancePreferencesProvider";
import { useAppearanceCodeSurface } from "../../settings/appearance/useAppearanceCodeSurface";

interface CommitPreviewProps {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly repositoryTarget: ThreadRepositoryTarget | undefined;
  readonly status: VcsStatusResult;
  readonly excluded: ReadonlySet<string>;
}

export function GitCommitPreview(props: CommitPreviewProps) {
  const gt = useGT();
  const canRead = useEnvironmentScope(props.environmentId, AuthFilesystemReadScope);
  const [open, setOpen] = useState(false);
  if (!canRead) return null;
  return (
    <View className="gap-2">
      <Button
        icon="file.diff"
        label={open ? gt`Hide preview` : gt`Preview selected changes`}
        fullWidth
        onPress={() => setOpen(!open)}
      />
      {open ? <SelectedChanges {...props} /> : null}
    </View>
  );
}

function SelectedChanges({
  environmentId,
  cwd,
  repositoryTarget,
  status,
  excluded,
}: CommitPreviewProps) {
  const gt = useGT();
  const resolve = useMessages();
  const locale = useLocale();
  const { themeAppearance } = useAppearancePreferences();
  const { nativeReviewDiffStyle } = useAppearanceCodeSurface();
  const query = reviewEnvironment.diffPreview({
    environmentId,
    input: { cwd, sourceKind: "working-tree", ...(repositoryTarget ? { repositoryTarget } : {}) },
  });
  const revision = workingTreeStatusRevision(status);
  const preview = useEnvironmentQuery(
    revisionedQuery(query, null, revision === undefined ? {} : { detail: revision }),
  );
  const source = preview.data?.sources.find((entry) => entry.kind === "working-tree");
  const selected = useMemo(
    () =>
      new Set(
        status.workingTree.files
          .filter((file) => !excluded.has(file.path))
          .map((file) => file.path),
      ),
    [status.workingTree.files, excluded],
  );
  const section = useMemo<ReviewSectionItem | null>(() => {
    if (!source || source.kind !== "working-tree") return null;
    const files = source.files?.filter((file) => selected.has(file.path));
    return {
      id: source.id,
      kind: source.kind,
      title: source.title,
      subtitle: null,
      diff: source.diff,
      isLoading: false,
      source: { ...source, kind: source.kind, ...(files ? { files } : {}) },
    };
  }, [source, selected]);
  const { displayDiff, loadVisibleFile } = useReviewFileData(
    {
      threadKey: null,
      environmentId,
      cwd,
      repositoryTarget,
      selectedSection: section,
      repositoryFilter: null,
    },
    false,
  );
  const data = useMemo(() => {
    const parsedDiff =
      displayDiff.kind === "files"
        ? { ...displayDiff, files: displayDiff.files.filter((file) => selected.has(file.path)) }
        : displayDiff;
    return getCachedNativeReviewDiffData({ parsedDiff, resolve, locale });
  }, [displayDiff, selected, resolve, locale]);
  const startsFolded = useAtomValue(diffFilesCollapsedAtom) ? "folded" : null;
  const [choices, setChoices] = useState<FileDiffFoldChoices>(() => new Map());
  const [viewed, setViewed] = useState<ReadonlySet<string>>(() => new Set());
  const collapsed = data.files
    .filter((file) => isFileDiffCollapsed(file.id, startsFolded, choices, viewed.has(file.id)))
    .map((file) => file.id);
  const bridge = useNativeReviewDiffBridge({
    threadKey: null,
    sectionId: section?.id ?? null,
    diff: section?.diff,
    data,
    collapsedFileIds: collapsed,
    viewedFileIds: [...viewed],
    selectedRowIds: [],
    canHighlight: true,
  });
  const NativeDiff = resolveNativeReviewDiffView();
  if (preview.error)
    return (
      <View>
        <Text accessibilityRole="alert" className="text-danger-foreground">
          {preview.error}
        </Text>
        <Button label={gt`Try again`} onPress={preview.refresh} />
      </View>
    );
  if (preview.isPending && !data.files.length) return <AppActivityIndicator />;
  if (!NativeDiff || !data.files.length) return <Text>{gt`Could not display file preview.`}</Text>;
  return (
    <View className="gap-2">
      {selected.size > new Set(data.files.map((file) => file.path)).size ||
      (source?.truncated && !source.files) ? (
        <Text className="text-warning-foreground">{gt`Some selected changes are missing from this preview.`}</Text>
      ) : null}
      {/* oxlint-disable-next-line react/static-components -- Expo returns a cached native component. */}
      <NativeDiff
        style={{ height: 320 }}
        appearanceScheme={themeAppearance}
        rowHeight={nativeReviewDiffStyle.rowHeight}
        contentWidth={NATIVE_REVIEW_DIFF_CONTENT_WIDTH}
        rowsJson={bridge.rowsJson}
        themeJson={bridge.themeJson}
        styleJson={bridge.styleJson}
        collapsedFileIdsJson={bridge.collapsedFileIdsJson}
        viewedFileIdsJson={bridge.viewedFileIdsJson}
        tokensPatchJson={bridge.tokensPatchJson}
        tokensResetKey={bridge.tokensResetKey}
        onDebug={bridge.onDebug}
        onVisibleFileChange={({ nativeEvent }) => loadVisibleFile(nativeEvent.fileId ?? null)}
        onToggleFile={({ nativeEvent: { fileId } }) => {
          if (!fileId) return;
          if (collapsed.includes(fileId)) loadVisibleFile(fileId, true);
          setChoices((current) => withFileDiffFold(current, fileId, !collapsed.includes(fileId)));
        }}
        onToggleViewedFile={({ nativeEvent: { fileId } }) => {
          if (!fileId) return;
          const next = new Set(viewed);
          if (!next.delete(fileId)) next.add(fileId);
          setViewed(next);
          setChoices((current) => withFileDiffFold(current, fileId, next.has(fileId)));
        }}
      />
    </View>
  );
}
