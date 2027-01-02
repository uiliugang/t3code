// oxlint-disable-next-line effecttsgo/node-builtin-import -- Vite config hashes local Babel config files synchronously at load time.
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Vite config hashes local Babel config files synchronously at load time.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeURL from "node:url";
import { defineConfig, normalizePath } from "vite-plus";
import "vite-plus/test/config";

import { testWorkerLimit } from "../../packages/shared/src/testing/workerLimit.ts";

const compilerCheck = "src/reactCompilerCoverage.test.ts";
const unitSetup = [
  "./src/i18n/testing.ts",
  "../../packages/shared/src/testing/providerEnv.ts",
  "../../packages/shared/src/testing/gitEnv.ts",
];

const reactTests = [
  "src/state/assets.lifecycle.test.tsx",
  "src/features/settings/ProviderDraftGuard.test.tsx",
  "src/features/browser/LocalPreviewRouteScreen.test.tsx",
  "src/features/threads/ThreadGuestShareSheet.test.tsx",
  "src/features/threads/useSubmitAfterNativeImages.test.tsx",
  "src/features/threads/useHandoffProject.test.tsx",
  "src/features/threads/git/GitBranchesSheet.test.tsx",
  "src/features/threads/git/GitConfirmSheet.test.tsx",
  "src/features/threads/git/GitCommitSheet.test.tsx",
  "src/features/threads/new-task-flow-provider.test.tsx",
  "src/features/threads/NewTaskRouteScreen.test.tsx",
  "src/features/tags/mobileTagGrouping.test.tsx",
  "src/features/layout/workspace/workspace-tabs-state.test.ts",
  "src/features/layout/workspace/AndroidWorkspaceSidebar.test.tsx",
  "src/features/layout/workspace/WorkspaceListHeader.android.test.tsx",
  "src/state/use-thread-pr.demand.test.tsx",
  "src/features/threads/git/GitBranchesSheet.occupancy.test.tsx",
  "src/features/threads/git/GitBranchesSheet.pagination.test.tsx",
  "src/features/files/useFileTreeEntries.test.tsx",
  "src/features/files/source-file-document.test.ts",
  "src/features/projects/AddProjectScreen.test.ts",
  "src/lib/useMediaVideoPlayback.test.tsx",
  "src/features/pull-requests/usePullRequestEnvironmentFallback.test.tsx",
  "src/lib/filePreview.test.ts",
  "src/features/threads/thread-inspector-navigation.test.tsx",
  "src/features/diffs/nativeReviewDiffSurface.test.tsx",
  "src/features/pull-requests/usePullRequestDiff.test.tsx",
  "src/features/pull-requests/PullRequestFiles.test.tsx",
  "src/components/ProjectFavicon.test.tsx",
  "src/components/ui/Dialog.android.test.tsx",
  "src/components/ui/Sheet.android.test.tsx",
  "src/components/ui/ListToggleRow.test.tsx",
  "src/features/pull-requests/usePullRequestList.test.tsx",
  "src/features/pull-requests/PullRequestInlineCommentScreen.test.tsx",
  "src/components/ui/AppBar.android.test.tsx",
  "src/components/ui/AppBar.test.tsx",
  "src/components/ui/SearchField.test.tsx",
  "src/components/ui/AndroidAnchoredMenu.android.test.tsx",
  "src/components/ui/AndroidSearchableScopeSheet.android.test.tsx",
  "src/components/ui/IconButton.android.test.tsx",
  "src/components/ComposerToolbar.test.tsx",
  "src/features/threads/ComposerAttachmentButton.test.tsx",
  "src/features/files/ZipArchiveView.test.tsx",
  "src/features/files/WorkspaceFileWebPreview.test.tsx",
  "src/features/pull-requests/guide/useReviewGuide.test.tsx",
  "src/features/settings/SettingsServerControlsRouteScreen.test.tsx",
  "src/features/settings/SettingsClientStorageRouteScreen.test.tsx",
  "src/features/settings/SettingsLegalRouteScreen.test.tsx",
  "src/features/settings/SettingsBotRouteScreen.test.tsx",
  "src/features/settings/BotPetCreatorSheet.test.ts",
  "src/state/botPets.test.ts",
  "src/features/bot/BotBriefSheet.test.tsx",
  "src/features/settings/settings-environment-filter.test.tsx",
  "src/features/settings/ClaudeByokProviderSettings.test.tsx",
  "src/features/settings/CloudVoiceSection.test.tsx",
  "src/features/settings/SettingsProviderAccountsRouteScreen.test.tsx",
  "src/features/settings/TextGeneratorsSettings.test.tsx",
  "src/features/settings/ClaudeInstallationControls.test.tsx",
  "src/features/settings/ProviderSwipeRow.test.tsx",
  "src/features/requirements/ProjectSourcesRow.test.tsx",
  "src/features/settings/WechatSettingsSection.test.tsx",
  "src/features/settings/SettingsScheduledTasksRouteScreen.test.tsx",
  "src/features/settings/components/BranchNamingSettings.test.tsx",
  "src/features/settings/components/SettingsDragHandle.test.tsx",
  "src/features/settings/components/SourceControlToolsSection.test.tsx",
  "src/features/threads/ProviderHeaderUsageBadge.test.tsx",
  "src/features/threads/ThreadMarkdownImage.test.tsx",
  "src/components/ui/FilePreviewSession.test.tsx",
  "src/features/threads/UsageLimitRecoveryCard.test.tsx",
  "src/features/usage/UsageQuotaLogin.test.tsx",
  "src/features/usage/UsageHttpQuotaSource.test.tsx",
  "src/features/threads/PendingUserInputCard.test.tsx",
  "src/features/threads/HtmlRenderWebView.test.tsx",
  "src/features/threads/NewTaskDraftRouteScreen.test.tsx",
  "src/native/NativeHeaderToolbar.test.tsx",
  "src/components/ComposerEditor.ios.test.tsx",
  "src/native/V5StackHeader.ios.test.tsx",
  "src/native/createV5StackNavigator.ios.test.tsx",
  "src/native/useRetryingImageSource.test.tsx",
  "src/native/EnrichedMarkdownText.test.tsx",
  "src/state/queries.debounce.test.tsx",
  "src/state/use-vcs-action-state.test.tsx",
  "src/features/terminal/useTerminalExitNavigation.test.tsx",
  "src/features/threads/use-composer-command-menu.select.test.tsx",
  "src/features/threads/ThreadScreenHost.test.tsx",
  "src/features/threads/useThreadList.test.tsx",
  "src/features/threads/useComposerPrediction.test.tsx",
  "src/features/home/home-list-options.test.tsx",
  "src/features/home/AndroidHomeFab.android.test.tsx",
  "src/features/home/WorkspaceConnectionTitle.test.tsx",
  "src/features/home/HomeListFilterMenus.test.tsx",
  "src/features/home/home-route-visibility.test.tsx",
  "src/features/settings/useSettingsPageBack.test.tsx",
  "src/features/archive/ArchivedThreadsRouteScreen.test.tsx",
  "src/features/bot/BotTabScreen.test.tsx",
  "src/features/bot/BotSupervisionScreen.test.tsx",
  "src/features/layout/workspace/useSearchScrollRestoration.test.tsx",
  "src/features/connection/useRetryEnvironment.test.tsx",
  "src/features/connection/ConnectionsNewRouteScreen.test.tsx",
  "src/features/devices/device-stream.browser.test.ts",
  "src/features/browser/PreviewStreamWebView.test.tsx",
  "src/features/keyboard/keyboardControllerState.test.tsx",
  "src/widgets/SubscriptionUsageCoordinator.test.tsx",
];

const sourceRoot = `${normalizePath(NodeURL.fileURLToPath(new URL("./src", import.meta.url)))}/`;
const require = NodeModule.createRequire(import.meta.url);
const babel: {
  transformAsync: (
    code: string,
    options: Record<string, unknown>,
  ) => Promise<{ code?: string | null; map?: { mappings: string } | null } | null>;
} = require("@babel/core");
const babelConfig = require("./babel.config.js")({ cache: () => {} });
// babel.config.js and package.json (reanimated / expo preset flags) are loaded dynamically, so
// Vite does not add them to configFileDependencies; fold their digest into the plugin name so
// Vitest's FileSystemModuleCache invalidates whenever Babel transform settings change.
const babelConfigDigest = NodeCrypto.createHash("sha256")
  .update(NodeFS.readFileSync(new URL("./babel.config.js", import.meta.url)))
  .update("\0")
  .update(NodeFS.readFileSync(new URL("./package.json", import.meta.url)))
  .digest("hex")
  .slice(0, 12);
const testPlatform = process.env.T3_MOBILE_TEST_PLATFORM === "android" ? "android" : "ios";

// Keep local `vp run --filter @t3tools/mobile test` on one Vitest command unless TEST_PACKAGES is set.
const splitCompiler = process.env.TEST_PACKAGES !== undefined;
const mobileTestShard = process.env.T3_MOBILE_TEST_SHARD?.trim() || "";
if (mobileTestShard) {
  const match = /^(\d+)\/(\d+)$/.exec(mobileTestShard);
  const index = match ? Number(match[1]) : 0;
  const total = match ? Number(match[2]) : 0;
  if (!match || index < 1 || total < 1 || index > total) {
    throw new Error(`Invalid T3_MOBILE_TEST_SHARD: ${mobileTestShard}`);
  }
}
const testCache = {
  // Vitest reads and rewrites these caches while running otherwise unchanged tests.
  input: [{ auto: true }, "!**/node_modules/.vite/**", "!**/node_modules/.vitest-cache/**"],
  output: [],
  env: ["T3_MOBILE_TEST_PLATFORM"],
  untrackedEnv: ["GITHUB_ACTIONS", "GITHUB_STEP_SUMMARY"],
};
const runtimeTestCache = {
  ...testCache,
  env: [...testCache.env, "T3_MOBILE_TEST_SHARD"],
};

export default defineConfig({
  run: {
    tasks: {
      test: splitCompiler
        ? { command: [], dependsOn: ["test:compiler", "test:runtime"] }
        : { command: "vp test run", cache: testCache },
      "test:runtime": {
        command: mobileTestShard
          ? `vp test run --project unit --project react --shard ${mobileTestShard}`
          : "vp test run --project unit --project react",
        cache: runtimeTestCache,
      },
      "test:compiler": {
        command: "vp test run --project compiler",
        cache: testCache,
      },
    },
  },
  resolve: {
    // gt-react-native loads react-native; its testing entry does not, and renders English with no provider.
    alias: [{ find: /^gt-react-native$/, replacement: "gt-react-native/testing" }],
  },
  test: {
    ...testWorkerLimit(),
    hookTimeout: 60_000,
    testTimeout: 60_000,
    projects: [
      // CI can reuse the source compilation results independently of runtime imports.
      {
        extends: true,
        test: {
          name: "compiler",
          include: [compilerCheck],
          setupFiles: unitSetup,
        },
      },
      {
        extends: true,
        test: {
          name: "unit",
          include: ["**/*.test.{ts,tsx,mjs}"],
          exclude: ["**/node_modules/**", compilerCheck, ...reactTests],
          setupFiles: unitSetup,
        },
      },
      {
        extends: true,
        plugins: [
          {
            name: "mobile-generated-stream-mock",
            resolveId(id) {
              if (id === "@t3tools/mobile-preview-stream") return id;
            },
          },
          {
            name: `mobile-release-react-compiler-${testPlatform}-${babelConfigDigest}`,
            enforce: "pre",
            async transform(code, id) {
              if (
                !normalizePath(id).startsWith(sourceRoot) ||
                !/\.tsx?$/.test(id) ||
                /\.test\.tsx?$/.test(id)
              ) {
                return;
              }
              const result = await babel.transformAsync(code, {
                ...babelConfig,
                presets: babelConfig.presets.map(([name, options]: [string, object]) => [
                  require.resolve(name),
                  // Vite runs in Node; inline Babel helpers instead of Metro runtime imports.
                  { ...options, enableBabelRuntime: false },
                ]),
                filename: id,
                babelrc: false,
                configFile: false,
                sourceMaps: true,
                caller: {
                  name: "metro",
                  bundler: "metro",
                  platform: testPlatform,
                  isDev: false,
                  isServer: false,
                  isNodeModule: false,
                  supportsStaticESM: true,
                  supportsReactCompiler: true,
                },
              });
              if (result?.code) return { code: result.code, map: result.map };
            },
          },
        ],
        test: {
          name: "react",
          include: reactTests,
          // Native components mock React Native and render through react-dom in these tests.
          environment: "jsdom",
          setupFiles: [
            "./src/i18n/testing.ts",
            "../../packages/shared/src/testing/providerEnv.ts",
            "../../packages/shared/src/testing/gitEnv.ts",
          ],
        },
      },
    ],
  },
});
