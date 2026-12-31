import { copyFile, removeStaleCopies } from "./methods/copyFile.ts";
import { startFileDrag } from "./methods/fileDrag.ts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import * as DesktopLocalEnvironmentAuth from "../backend/DesktopLocalEnvironmentAuth.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as IpcChannels from "./channels.ts";

import { receiveProviderAuthCallback, cancelProviderAuthCallback } from "./methods/providerAuth.ts";
import {
  appleSpeechAvailable,
  appleSpeechPrepare,
  appleSpeechTranscribe,
} from "./methods/appleSpeech.ts";
import * as DesktopIpc from "./DesktopIpc.ts";
import { installNotificationBadge } from "./methods/notificationBadge.ts";
import { getClientSettings, setClientSettings } from "./methods/clientSettings.ts";
import { noiseMedia } from "./methods/noiseMedia.ts";
import { getConnectionCatalog, setConnectionCatalog } from "./methods/connectionCatalog.ts";
import {
  getHostEnvironmentId,
  getLocalEnvironmentEnabled,
  setLocalEnvironmentEnabled,
} from "./methods/localEnvironment.ts";
import {
  getAdvertisedEndpoints,
  getServerExposureState,
  setServerExposureMode,
  setTailscaleServeEnabled,
} from "./methods/serverExposure.ts";
import {
  bootstrapSshBearerSession,
  clearCloudSandboxConfig,
  cloudSandboxEnabled,
  disconnectSshEnvironment,
  discoverSshHosts,
  ensureSshEnvironment,
  fetchSshEnvironmentDescriptor,
  fetchSshSessionState,
  getCloudSandboxConfig,
  installSshPublicKey,
  listManagedSshConfigHosts,
  probeSshTarget,
  promoteCloudSandboxHost,
  removeSshConfigHost,
  resetCloudSandboxConfig,
  releaseSshTunnelClaim,
  resolveSshHost,
  resolveSshHostKeyPrompt,
  resolveSshPasswordPrompt,
  saveCloudSandboxConfig,
  trustSshHostKey,
  upsertSshConfigHost,
} from "./methods/sshEnvironment.ts";
import {
  checkForUpdate,
  downloadUpdate,
  getUpdateState,
  installUpdate,
  setAutoInstallUpdates,
  setUpdateChannel,
} from "./methods/updates.ts";
import {
  getAppBranding,
  getDatabaseMigrationProgress,
  getLocalEnvironmentBootstraps,
  getLocalEnvironmentBearerToken,
  getSystemLocale,
  getPreferredSystemLanguages,
  getPrimaryPasteEnabled,
  getWindowFullscreenState,
  openExternal,
  readMedia,
  writeClipboardPng,
  restartAudioService,
  openSystemSettings,
  checkSystemPermission,
  pasteAsText,
  probeRemoteEditors,
  flushLocalStorage,
  revealWindow,
  allowThreadPopout,
  revealThreadPopout,
  pickFolder,
  pickProjectFavicon,
  pickThemeFiles,
  setTheme,
  syncHtmlFullscreen,
} from "./methods/window.ts";
import * as PreviewIpc from "./methods/preview.ts";
import * as AppActivationIpc from "./methods/appActivation.ts";
import * as WebLinksIpc from "./methods/webLinks.ts";
import {
  completeLegacyLocalStorage,
  takeLegacyLocalStorage,
} from "./methods/legacyLocalStorage.ts";
import {
  getCliCommandState,
  installCliCommand,
  uninstallCliCommand,
  addCliCommandToPath,
} from "./methods/cliCommand.ts";

export const installDesktopIpcHandlers = Effect.fn("desktop.ipc.installHandlers")(function* () {
  const ipc = yield* DesktopIpc.DesktopIpc;
  const localAuth = yield* DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  yield* installNotificationBadge();
  yield* PreviewIpc.installPreviewEventForwarding();
  yield* localAuth.tokenChanges.pipe(
    Stream.runForEach(() =>
      electronWindow.sendAll(IpcChannels.LOCAL_ENVIRONMENT_BEARER_TOKEN_CHANGED_CHANNEL),
    ),
    Effect.forkScoped,
  );

  yield* ipc.handle(AppActivationIpc.setReady);
  yield* ipc.handle(AppActivationIpc.complete);
  yield* ipc.handle(WebLinksIpc.setReady);

  yield* ipc.handleSync(takeLegacyLocalStorage);
  yield* ipc.handle(completeLegacyLocalStorage);
  yield* ipc.handleSync(getAppBranding);
  yield* ipc.handle(getDatabaseMigrationProgress);
  yield* ipc.handleSync(getSystemLocale);
  yield* ipc.handleSync(getPreferredSystemLanguages);
  yield* ipc.handleSync(getPrimaryPasteEnabled);
  yield* ipc.handleSync(getWindowFullscreenState);
  yield* ipc.handleSync(getLocalEnvironmentBootstraps);
  yield* ipc.handle(getLocalEnvironmentBootstraps);
  yield* ipc.handleSync(getLocalEnvironmentEnabled);
  yield* ipc.handle(setLocalEnvironmentEnabled);
  yield* ipc.handle(getHostEnvironmentId);
  yield* ipc.handle(getLocalEnvironmentBearerToken);

  yield* ipc.handle(startFileDrag);
  yield* ipc.handle(copyFile);
  yield* removeStaleCopies.pipe(Effect.forkScoped);
  yield* ipc.handle(restartAudioService);
  yield* ipc.handle(getClientSettings);
  yield* ipc.handle(setClientSettings);
  yield* ipc.handle(getConnectionCatalog);
  yield* ipc.handle(noiseMedia);
  yield* ipc.handle(setConnectionCatalog);

  yield* ipc.handle(discoverSshHosts);
  yield* ipc.handle(resolveSshHost);
  yield* ipc.handle(probeSshTarget);
  yield* ipc.handle(trustSshHostKey);
  yield* ipc.handle(installSshPublicKey);
  yield* ipc.handle(listManagedSshConfigHosts);
  yield* ipc.handle(upsertSshConfigHost);
  yield* ipc.handle(removeSshConfigHost);
  yield* ipc.handle(promoteCloudSandboxHost);
  yield* ipc.handle(ensureSshEnvironment);
  yield* ipc.handle(cloudSandboxEnabled);
  yield* ipc.handle(getCloudSandboxConfig);
  yield* ipc.handle(saveCloudSandboxConfig);
  yield* ipc.handle(clearCloudSandboxConfig);
  yield* ipc.handle(resetCloudSandboxConfig);
  yield* ipc.handle(disconnectSshEnvironment);
  yield* ipc.handle(releaseSshTunnelClaim);
  yield* ipc.handle(fetchSshEnvironmentDescriptor);
  yield* ipc.handle(bootstrapSshBearerSession);
  yield* ipc.handle(fetchSshSessionState);
  yield* ipc.handle(resolveSshPasswordPrompt);
  yield* ipc.handle(resolveSshHostKeyPrompt);

  yield* ipc.handle(getServerExposureState);
  yield* ipc.handle(setServerExposureMode);
  yield* ipc.handle(setTailscaleServeEnabled);
  yield* ipc.handle(getAdvertisedEndpoints);

  yield* ipc.handle(pickFolder);
  yield* ipc.handle(pickProjectFavicon);
  yield* ipc.handle(pickThemeFiles);
  yield* ipc.handle(setTheme);
  yield* ipc.handle(openExternal);
  yield* ipc.handle(readMedia);
  yield* ipc.handle(writeClipboardPng);
  yield* ipc.handle(receiveProviderAuthCallback);
  yield* ipc.handle(cancelProviderAuthCallback);
  yield* ipc.handle(openSystemSettings);
  yield* ipc.handle(checkSystemPermission);
  yield* ipc.handle(appleSpeechAvailable);
  yield* ipc.handle(appleSpeechPrepare);
  yield* ipc.handle(appleSpeechTranscribe);
  yield* ipc.handle(pasteAsText);
  yield* ipc.handle(flushLocalStorage);
  yield* ipc.handle(revealWindow);
  yield* ipc.handle(allowThreadPopout);
  yield* ipc.handle(revealThreadPopout);
  yield* ipc.handle(syncHtmlFullscreen);
  yield* ipc.handle(probeRemoteEditors);
  yield* ipc.handle(getUpdateState);
  yield* ipc.handle(setUpdateChannel);
  yield* ipc.handle(setAutoInstallUpdates);
  yield* ipc.handle(downloadUpdate);
  yield* ipc.handle(installUpdate);
  yield* ipc.handle(checkForUpdate);
  yield* ipc.handle(getCliCommandState);
  yield* ipc.handle(installCliCommand);
  yield* ipc.handle(uninstallCliCommand);
  yield* ipc.handle(addCliCommandToPath);
  for (const previewMethod of PreviewIpc.methods) {
    // Explicit types preserve the error/service union of these heterogeneous preview methods.
    yield* ipc.handle<
      Effect.Error<ReturnType<(typeof PreviewIpc.methods)[number]["handler"]>>,
      Effect.Services<ReturnType<(typeof PreviewIpc.methods)[number]["handler"]>>
    >(previewMethod);
  }
  yield* ipc.handle(PreviewIpc.listBrowserImportSources);
  yield* ipc.handle(PreviewIpc.importBrowserCookies);
  yield* ipc.handle(PreviewIpc.configureZenCookieAutoSync);
  yield* ipc.handle(PreviewIpc.getZenCookieAutoSyncStatus);
  yield* ipc.handle(PreviewIpc.syncZenCookiesNow);
});
