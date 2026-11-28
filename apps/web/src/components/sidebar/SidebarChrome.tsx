import { useUiTranslation } from "../../hooks/useUiTranslation";
import { isMeituanServiceEnabled } from "@t3tools/contracts";
import {
  ArrowLeftIcon,
  ChartNoAxesColumnIcon,
  ClipboardListIcon,
  SettingsIcon,
  EllipsisIcon,
  InboxIcon,
  PinIcon,
} from "lucide-react";
import type { ReactNode } from "react";
import { memo, useState } from "react";
import { useLocation, useNavigate } from "@tanstack/react-router";

import { useEnvironmentIdentificationMode } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { useConnectedEnvironmentIds, usePullRequestsSupported } from "../../state/environments";
import { prefetchRequirementIssues } from "@t3tools/client-runtime/state/requirement-board";
import { serverEnvironment } from "../../state/server";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { issueEnvironment } from "../../state/issues";
import { sourceControlEnvironment } from "../../state/sourceControl";
import { SidebarHumanActionInbox } from "./SidebarHumanActionInbox";
import { useSidebarPreferences } from "./sidebarPreferences";
import {
  Menu,
  MenuTrigger,
  MenuPopup,
  MenuItem,
  MenuCheckboxItem,
  MenuGroup,
  MenuGroupLabel,
  MenuSeparator,
} from "../ui/menu";
import { NavigationHistoryControls } from "../NavigationHistoryControls";
import {
  resolveEnvironmentIdentificationPillLabel,
  resolveSidebarStageBackdropVariant,
  SidebarStageBackdrop,
  useEnvironmentStageLabel,
} from "../SidebarStageBackdrop";
import { Badge } from "../ui/badge";
import {
  SidebarFooter,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarTrigger,
  useSidebar,
} from "../ui/sidebar";
import { readPullRequestListPreferences } from "../pullRequest/pullRequestListPreferences";
import { isSidebarUtilityPage, useNavigateToMainApp } from "./mainAppLocation";
import { SidebarThreadUndoNotice } from "./SidebarThreadUndoNotice";
import { SidebarProviderUpdatePill } from "./SidebarProviderUpdatePill";
import { SidebarUpdateArchitectureWarning, SidebarUpdatePill } from "./SidebarUpdatePill";
import { PullRequestGlyph } from "~/components/pullRequest/pullRequestIcons";
import { observeResize } from "~/lib/observeResize";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export const SidebarChromeHeader = memo(function SidebarChromeHeader({
  isElectron,
  workspace,
}: {
  isElectron: boolean;
  workspace: ReactNode;
}) {
  const t = useUiTranslation();
  const stageLabel = useEnvironmentStageLabel();
  const environmentIdentificationMode = useEnvironmentIdentificationMode();
  const backdropVariant = resolveSidebarStageBackdropVariant(
    stageLabel,
    environmentIdentificationMode,
  );
  const pillLabel =
    environmentIdentificationMode === "pill"
      ? resolveEnvironmentIdentificationPillLabel(stageLabel)
      : null;

  return (
    <>
      <div
        className={cn(
          "relative flex h-[var(--workspace-topbar-height)] shrink-0 flex-row items-center gap-2 pr-3",
          isElectron && "drag-region",
        )}
      >
        {backdropVariant ? <SidebarStageBackdrop variant={backdropVariant} /> : null}
        <div className="relative top-[calc(var(--workspace-controls-top)-env(safe-area-inset-top))] z-10 ml-[calc(var(--workspace-controls-left)+1px-env(safe-area-inset-left))] flex shrink-0 items-center md:hidden">
          <SidebarTrigger
            variant={backdropVariant ? "media-navigation" : "ghost"}
            className="relative top-auto translate-y-0"
            aria-label={t("Toggle main sidebar")}
          />
        </div>
        <div className="relative z-10 flex min-w-0 flex-1 items-center gap-2">
          <div className="[-webkit-app-region:no-drag] flex min-w-0 flex-1 items-center md:ml-[var(--workspace-titlebar-content-left)]">
            {workspace}
          </div>
          {pillLabel ? (
            <div className="ml-1 flex h-7 items-center">
              <Badge data-environment-identification="pill" size="sm" variant="secondary">
                {pillLabel}
              </Badge>
            </div>
          ) : null}
        </div>
        <NavigationHistoryControls onBackdrop={backdropVariant !== null} />
      </div>
      <div className="shrink-0 px-2">
        <SidebarUtilityMenu />
      </div>
    </>
  );
});

export function SidebarBrandWidthProbe({
  onWidthChange,
}: {
  onWidthChange: (width: number) => void;
}) {
  const observeWidth = (probe: HTMLDivElement) => {
    return observeResize(probe, ([entry]) => {
      if (entry) onWidthChange(entry.borderBoxSize[0]?.inlineSize ?? probe.offsetWidth);
    });
  };

  return (
    <div
      aria-hidden="true"
      className="pointer-events-none invisible fixed top-0 left-0 flex w-max border-r border-transparent pr-3"
      ref={observeWidth}
    >
      <div className="ml-[var(--workspace-titlebar-content-left)] flex gap-1">
        <span className="w-24" />
        {typeof window !== "undefined" && window.navigation ? (
          <div className="w-16 shrink-0" />
        ) : null}
      </div>
    </div>
  );
}

function SidebarUtilityItem({
  icon,
  label,
  onClick,
  onIntent,
  current,
}: {
  icon: ReactNode;
  label: string;
  onClick: () => void;
  onIntent?: () => void;
  current?: boolean;
}) {
  return (
    <SidebarMenuItem className="shrink-0">
      <SharedTooltipTrigger
        render={
          <SidebarMenuButton
            aria-label={label}
            aria-current={current ? "page" : undefined}
            isActive={current === true}
            onClick={onClick}
            onPointerEnter={onIntent}
            onFocus={onIntent}
            size="icon"
          >
            {icon}
          </SidebarMenuButton>
        }
        label={label}
        side="top"
      />
    </SidebarMenuItem>
  );
}

const SidebarUtilityMenu = memo(function SidebarUtilityMenu() {
  const t = useUiTranslation();
  const [preferences, setPreferences] = useSidebarPreferences();
  const [inboxOpen, setInboxOpen] = useState(false);
  const navigate = useNavigate();
  const navigateToMainApp = useNavigateToMainApp();
  const { isMobile, setOpenMobile } = useSidebar();
  const pathname = useLocation({ select: (location) => location.pathname });
  const isOnUtilityPage = isSidebarUtilityPage(pathname);
  const pullRequestsSupported = usePullRequestsSupported();
  const environmentIds = useConnectedEnvironmentIds();
  const closeMobileSidebar = () => {
    if (isMobile) {
      setOpenMobile(false);
    }
  };
  const handlePullRequestsClick = () => {
    closeMobileSidebar();
    void navigate({
      to: "/pull-requests",
      search: readPullRequestListPreferences(),
    });
  };
  const handleSettingsClick = () => {
    closeMobileSidebar();
    void navigate({ to: "/settings" });
  };

  const handleUsageClick = () => {
    if (isMobile) {
      setOpenMobile(false);
    }
    void navigate({ to: "/usage" });
  };

  const handleBackClick = () => {
    closeMobileSidebar();
    void navigateToMainApp();
  };

  const shortcuts = [
    {
      id: "settings",
      icon: <SettingsIcon />,
      label: t("Settings"),
      current: pathname.startsWith("/settings"),
      onClick: handleSettingsClick,
    },
    ...(pullRequestsSupported
      ? [
          {
            id: "pullRequests" as const,
            icon: <PullRequestGlyph.pullRequest />,
            label: t("Pull requests"),
            current: pathname === "/pull-requests",
            onClick: handlePullRequestsClick,
          },
        ]
      : []),
    {
      id: "requirements",
      icon: <ClipboardListIcon />,
      label: t("Requirements board"),
      current: pathname === "/requirements" || pathname === "/issues",
      onClick: () => {
        closeMobileSidebar();
        void navigate({ to: "/requirements" });
      },
      onIntent: () => {
        void prefetchRequirementIssues(
          appAtomRegistry,
          sourceControlEnvironment.issues,
          environmentIds,
          undefined,
          (id) =>
            isMeituanServiceEnabled(
              appAtomRegistry.get(serverEnvironment.settingsValueAtom(id)),
              "requirements",
            ),
          (id) =>
            appAtomRegistry.get(serverEnvironment.configValueAtom(id))?.requirementIssueTrackers
              ? issueEnvironment.list
              : undefined,
        );
      },
    },
    {
      id: "usage",
      icon: <ChartNoAxesColumnIcon />,
      label: t("Usage"),
      current: pathname === "/usage",
      onClick: handleUsageClick,
    },
    {
      id: "inbox",
      icon: <InboxIcon />,
      label: t("Waiting for me"),
      onClick: () => setInboxOpen(true),
    },
  ] as const;
  return (
    <div className="flex min-w-0 items-center gap-1">
      <SidebarMenu className="min-w-0 flex-1 flex-row flex-wrap items-center">
        {shortcuts
          .filter((item) => item.id !== "inbox" && preferences.shortcuts.includes(item.id))
          .map((item) => (
            <SidebarUtilityItem key={item.id} {...item} />
          ))}
        <SidebarHumanActionInbox
          pinned={preferences.shortcuts.includes("inbox")}
          open={inboxOpen}
          onOpenChange={setInboxOpen}
        />
      </SidebarMenu>
      <Menu>
        <SharedTooltipTrigger
          label={t("Sidebar shortcuts")}
          render={
            <MenuTrigger
              render={<SidebarMenuButton size="icon" aria-label={t("Sidebar shortcuts")} />}
            />
          }
        >
          <EllipsisIcon />
        </SharedTooltipTrigger>
        <MenuPopup align="end">
          {shortcuts.map((item) => (
            <MenuItem key={item.id} onClick={item.onClick}>
              {item.icon}
              {item.label}
            </MenuItem>
          ))}
          <MenuSeparator />
          <MenuGroup>
            <MenuGroupLabel>
              <span className="flex items-center gap-2">
                <PinIcon className="size-3" />
                {t("Pin to top")}
              </span>
            </MenuGroupLabel>
            {shortcuts.map((item) => (
              <MenuCheckboxItem
                key={item.id}
                checked={preferences.shortcuts.includes(item.id)}
                closeOnClick={false}
                onCheckedChange={(checked) =>
                  setPreferences((current) => ({
                    ...current,
                    shortcuts: checked
                      ? [...current.shortcuts, item.id]
                      : current.shortcuts.filter((id) => id !== item.id),
                  }))
                }
              >
                {item.label}
              </MenuCheckboxItem>
            ))}
          </MenuGroup>
        </MenuPopup>
      </Menu>
      {isOnUtilityPage ? (
        <SidebarMenuButton size="icon" aria-label={t("Back")} onClick={handleBackClick}>
          <ArrowLeftIcon />
        </SidebarMenuButton>
      ) : null}
    </div>
  );
});

export const SidebarChromeFooter = memo(function SidebarChromeFooter({
  children,
}: {
  children?: ReactNode;
}) {
  return (
    <SidebarFooter>
      <SidebarProviderUpdatePill />
      <SidebarUpdateArchitectureWarning />
      <SidebarThreadUndoNotice />
      <SidebarUpdatePill />
      {children}
    </SidebarFooter>
  );
});
