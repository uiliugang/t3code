import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { fileDisplayName } from "@t3tools/shared/path";

import * as Schema from "effect/Schema";
import type { DeviceHostSummary, DeviceSummary, EnvironmentId } from "@t3tools/contracts";
import { Package, Play, Smartphone } from "lucide-react";
import { T, useGT, useMessages } from "gt-react";
import { useId, useRef, useState } from "react";
import {
  captureDeviceScreenshot,
  DeviceScreenshotError,
} from "@t3tools/client-runtime/device/screenshot";
import { Button } from "~/components/ui/button";
import { DiscoveryList } from "~/components/ui/discovery-list";
import { Input } from "~/components/ui/input";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { Spinner } from "~/components/ui/spinner";
import { refreshDeviceHubAccess, useDeviceHubAccess } from "~/state/device";
import { DeviceControlsRail } from "./DeviceControlsRail";
import { DeviceStreamView } from "./DeviceStreamView";
import { DeviceToolsPanel } from "./DeviceToolsPanel";
import { type DeviceControls, useDeviceControls } from "./useDeviceControls";

const isDeviceScreenshotError = Schema.is(DeviceScreenshotError);

const DOWNLOAD_URL_LIFETIME_MS = 60_000;

export function DeviceWorkspace(props: {
  environmentId: EnvironmentId;
  device: DeviceSummary;
  hostLabel: string;
  hostKind: DeviceHostSummary["kind"] | undefined;
  hostDiagnostics: string | undefined;
  visible: boolean;
  onFloat: () => void;
  onClose: () => void;
  onPowerOff: () => void;
}) {
  const m = useMessages();
  const gt = useGT();
  const streamViewId = useId();
  const [toolsOpen, setToolsOpen] = useState(false);
  const [axOverlay, setAxOverlay] = useState(false);
  const [screenshotPending, setScreenshotPending] = useState(false);
  const [screenshotError, setScreenshotError] = useState<string | null>(null);
  // A capture always finishes, even if the panel hides or closes meanwhile; the user asked for it.
  const capturing = useRef(false);
  const access = useDeviceHubAccess(props.environmentId, props.device.hostId);
  // Settings and tools run commands on the device's own machine, which Expo and Simlock do not expose.
  const runsHostCommands =
    props.hostKind === "local" || props.hostKind === "ssh" || props.hostKind === "apksim";
  const controls = useDeviceControls({
    ...props,
    access,
    visible: props.visible && runsHostCommands,
  });
  const awaitingApk = props.hostKind === "apksim" && controls.detail?.loadedApk === null;
  const pauseStreamForApk =
    awaitingApk || (props.hostKind === "apksim" && controls.detail === null && !controls.error);
  const streamId =
    props.hostKind === "apksim"
      ? `${streamViewId}:${controls.detail?.loadedApk ?? ""}`
      : streamViewId;
  const saveScreenshot = () => {
    if (!access || capturing.current || !props.visible) return;
    capturing.current = true;
    setScreenshotPending(true);
    setScreenshotError(null);
    return captureDeviceScreenshot(
      { access, platform: props.device.platform, deviceId: props.device.id },
      // Never aborted: see `capturing` above.
      new AbortController().signal,
    )
      .then((image) => {
        const url = URL.createObjectURL(image);
        const link = document.createElement("a");
        link.href = url;
        link.download = `${props.device.name.replace(/[^a-z0-9-]/gi, "-")}-${Date.now()}.png`;
        document.body.append(link);
        link.click();
        link.remove();
        // The browser reads the blob after the click returns.
        window.setTimeout(() => URL.revokeObjectURL(url), DOWNLOAD_URL_LIFETIME_MS);
      })
      .catch((cause: unknown) => {
        if (isDeviceScreenshotError(cause) && cause.status === 401)
          refreshDeviceHubAccess(props.environmentId);
        setScreenshotError(
          thrownErrorMessage(cause, m) ?? gt`Screenshot capture failed. Try again.`,
        );
      })
      .finally(() => {
        capturing.current = false;
        setScreenshotPending(false);
      });
  };
  return (
    <>
      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
        {screenshotError || (controls.error && !toolsOpen && !awaitingApk) ? (
          <p role="alert" className="px-3 py-2 text-xs text-destructive">
            {screenshotError ?? controls.error}
          </p>
        ) : null}
        <div className="relative min-h-0 flex-1">
          <DeviceStreamView
            environmentId={props.environmentId}
            platform={props.device.platform}
            deviceName={props.device.name}
            deviceDescription={`${props.hostLabel} · ${props.device.version}`}
            deviceId={props.device.id}
            hostId={props.device.hostId}
            viewId={streamId}
            visible={props.visible && !pauseStreamForApk}
            serveSimOnly={props.hostKind === "simlock"}
            axOverlay={axOverlay}
            allowPhoneView
            renderControls={(view) => (
              <DeviceControlsRail
                platform={props.device.platform}
                hostKind={props.hostKind}
                handle={view.handle}
                view={view}
                controls={controls}
                screenshotPending={screenshotPending}
                onScreenshot={() => void saveScreenshot()}
                toolsOpen={toolsOpen}
                onTools={() => setToolsOpen(!toolsOpen)}
                onFloat={props.onFloat}
                onClose={props.onClose}
                onPowerOff={props.onPowerOff}
              />
            )}
          />
          {awaitingApk ? <ApksimApkLauncherOverlay controls={controls} /> : null}
        </div>
      </div>
      {toolsOpen ? (
        <DeviceToolsPanel
          device={props.device}
          hostKind={props.hostKind}
          controls={controls}
          hostDiagnostics={props.hostDiagnostics}
          access={access}
          axOverlay={axOverlay}
          onAxOverlayChange={setAxOverlay}
          onClose={() => setToolsOpen(false)}
          className="absolute inset-y-0 right-0 z-10 w-full max-w-72 border-l shadow-lg @[700px]:static @[700px]:w-72 @[700px]:shrink-0 @[700px]:shadow-none"
        />
      ) : null}
    </>
  );
}

function ApksimApkLauncherOverlay(props: { readonly controls: DeviceControls }) {
  const gt = useGT();
  const [apkPathInput, setApkPathInput] = useState("");
  const [launchingPath, setLaunchingPath] = useState<string | null>(null);
  const workspaceApks = [...new Set(props.controls.detail?.workspaceApks ?? [])];
  const trimmedInput = apkPathInput.trim();

  const launch = async (apkPath: string) => {
    const trimmed = apkPath.trim();
    if (!trimmed) return;
    setLaunchingPath(trimmed);
    const loaded = await props.controls.act({ type: "loadApk", apkPath: trimmed });
    setLaunchingPath(null);
    if (loaded && trimmed === apkPathInput.trim()) setApkPathInput("");
  };

  return (
    <div className="scrollbar-gutter-both absolute inset-0 flex overflow-y-auto bg-background py-8 pl-6 pr-20">
      <div className="m-auto flex w-full max-w-md flex-col gap-5">
        <div className="flex flex-col items-center gap-2 text-center">
          <div className="grid size-11 place-items-center rounded-xl border border-border/60 bg-muted/30">
            <Smartphone className="size-5 text-muted-foreground" />
          </div>
          <h2 className="text-base font-medium text-foreground">
            <T>Launch an Android APK</T>
          </h2>
          <p className="text-xs text-muted-foreground">
            <T>
              This apksim instance is ready to launch an Android APK. Choose a workspace build or
              enter the path to an APK package.
            </T>
          </p>
        </div>

        {workspaceApks.length > 0 ? (
          <section className="space-y-2">
            <h3 className="text-xs font-medium text-muted-foreground">
              <T>Workspace APKs</T>
            </h3>
            <DiscoveryList>
              {workspaceApks.map((apkPath) => {
                const name = fileDisplayName(apkPath);
                const launchingThis = launchingPath === apkPath && props.controls.pending;
                return (
                  <div key={apkPath} className="flex items-center gap-3 px-3 py-2.5">
                    <span className="grid size-8 shrink-0 place-items-center rounded-md border border-border/60">
                      <Package className="size-4 text-muted-foreground" />
                    </span>
                    <div className="flex min-w-0 flex-1 flex-col">
                      <span
                        data-privacy="project"
                        className="truncate text-sm font-medium text-foreground"
                      >
                        {name}
                      </span>
                      <SharedTooltipTrigger
                        label={<span data-privacy="project">{apkPath}</span>}
                        render={
                          <span
                            data-privacy="project"
                            className="truncate font-mono text-xs text-muted-foreground"
                          />
                        }
                      >
                        {apkPath}
                      </SharedTooltipTrigger>
                    </div>
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={props.controls.disabled}
                      aria-label={gt`Launch ${{ name }}`}
                      onClick={() => void launch(apkPath)}
                    >
                      {launchingThis ? <Spinner size="xs" /> : <Play />}
                      <T>Launch</T>
                    </Button>
                  </div>
                );
              })}
            </DiscoveryList>
          </section>
        ) : null}

        <form
          className="flex gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            void launch(apkPathInput);
          }}
        >
          <Input
            size="sm"
            font="mono"
            className="min-w-0 flex-1"
            aria-label={gt`APK path`}
            placeholder={gt`Path to .apk, .apks, or .xapk`}
            value={apkPathInput}
            disabled={props.controls.disabled}
            onChange={(event) => setApkPathInput(event.target.value)}
          />
          <Button
            type="submit"
            size="sm"
            disabled={props.controls.disabled || trimmedInput.length === 0}
          >
            {launchingPath !== null && launchingPath === trimmedInput && props.controls.pending ? (
              <Spinner size="xs" />
            ) : null}
            <T>Launch APK</T>
          </Button>
        </form>

        {props.controls.error ? (
          <p
            role="alert"
            className="max-h-40 overflow-y-auto whitespace-pre-wrap break-words rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
          >
            {props.controls.error}
          </p>
        ) : null}
      </div>
    </div>
  );
}
