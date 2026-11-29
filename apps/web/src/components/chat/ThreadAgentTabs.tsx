import { useGT, useMessages } from "gt-react";
import { use, useId, useState, type KeyboardEvent } from "react";
import { useClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import {
  AGENT_STATUS_LABELS,
  AGENT_STATUS_STYLES,
  agentTabStatus,
  type AgentStatus,
} from "./agentStatusColors";
import { useQuietThreadShell } from "../../state/entities";
import {
  MAIN_AGENT_TAB,
  MAX_VISIBLE_CHILD_AGENTS,
  ThreadAgentTabsContext,
  type AgentTab,
} from "./threadAgentTabsContext";

function AgentStatusDot({ status }: { status: AgentStatus }) {
  const color = useClientSettings((settings) => settings.agentStatusColors[status]);
  return (
    <span
      aria-hidden
      data-agent-status={status}
      className={cn("size-1.5 shrink-0 rounded-full bg-current", AGENT_STATUS_STYLES[status])}
      style={color ? { color } : undefined}
    />
  );
}

export function ThreadAgentTabs() {
  const workspace = use(ThreadAgentTabsContext);
  const gt = useGT();
  if (!workspace || workspace.tabs.length <= 1) return null;
  const { tabs, select, selected, panelId, visibleAgentIds } = workspace;
  const childTabs = tabs.filter(({ id }) => id !== MAIN_AGENT_TAB);
  const handleKeys = (event: KeyboardEvent<HTMLDivElement>) => {
    const buttons = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    );
    const at = buttons.findIndex((button) => button === event.target);
    if (at < 0) return;
    const rtl = getComputedStyle(event.currentTarget).direction === "rtl";
    const delta = event.key === "ArrowRight" ? (rtl ? -1 : 1) : rtl ? 1 : -1;
    const index =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? buttons.length - 1
          : event.key === "ArrowLeft" || event.key === "ArrowRight"
            ? (at + delta + buttons.length) % buttons.length
            : null;
    if (index === null) return;
    event.preventDefault();
    const button = buttons[index];
    button?.focus({ preventScroll: true });
    button?.scrollIntoView({ block: "nearest", inline: "nearest" });
  };
  return (
    <div className="ms-auto flex min-w-0 max-w-[78%] items-center lg:max-w-[76%]">
      <div role="tablist" aria-label={gt("Agents")} className="flex min-w-0" onKeyDown={handleKeys}>
        {tabs
          .filter(({ id }) => visibleAgentIds.has(id))
          .map((tab) => (
            <AgentTabButton
              key={tab.id}
              tab={tab}
              selected={selected}
              panelId={panelId}
              select={select}
            />
          ))}
      </div>
      {childTabs.length > MAX_VISIBLE_CHILD_AGENTS ? (
        <AgentOverflowMenu tabs={childTabs} selected={selected} select={select} />
      ) : null}
    </div>
  );
}

function AgentOverflowMenu({
  tabs,
  selected,
  select,
}: {
  readonly tabs: readonly AgentTab[];
  readonly selected: string;
  readonly select: (id: string) => void;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const searchId = useId();
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        setSearchOpen(false);
        setQuery("");
      }}
    >
      <PopoverTrigger
        aria-label={gt("All agents")}
        render={
          <button
            type="button"
            className="flex size-[44px] shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          />
        }
      >
        <span className="grid size-6 place-items-center" aria-hidden>
          <svg
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
          >
            <circle cx="5" cy="12" r="2" />
            <circle cx="12" cy="12" r="2" />
            <circle cx="19" cy="12" r="2" />
          </svg>
        </span>
      </PopoverTrigger>
      <PopoverPopup align="end" width="md" touchBackdrop>
        <div className="relative flex min-h-[44px] items-center justify-between gap-3">
          <div className={searchOpen ? "sr-only" : undefined}>
            <PopoverTitle>{gt("All agents")}</PopoverTitle>
          </div>
          {searchOpen ? (
            <input
              ref={(element) => element?.focus({ preventScroll: true })}
              id={searchId}
              type="search"
              aria-label={gt("Search agents")}
              placeholder={gt("Search agents")}
              value={query}
              onChange={(event) => setQuery(event.currentTarget.value)}
              className="h-[44px] w-full min-w-0 rounded-lg bg-muted ps-3 pe-12 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [&::-webkit-search-cancel-button]:appearance-none"
            />
          ) : null}
          <button
            type="button"
            aria-label={gt("Search agents")}
            aria-expanded={searchOpen}
            aria-controls={searchOpen ? searchId : undefined}
            onClick={() => {
              setSearchOpen(!searchOpen);
              if (searchOpen) setQuery("");
            }}
            className={cn(
              "grid size-[44px] shrink-0 place-items-center rounded-lg text-muted-foreground hover:bg-accent/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              searchOpen && "absolute end-0",
            )}
          >
            <span className="grid size-6 place-items-center" aria-hidden>
              <svg
                width="18"
                height="18"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
              >
                {searchOpen ? (
                  <path d="m6 6 12 12M18 6 6 18" />
                ) : (
                  <>
                    <circle cx="10.75" cy="10.75" r="6.75" />
                    <path d="m16 16 4.25 4.25" />
                  </>
                )}
              </svg>
            </span>
          </button>
        </div>
        <div className="max-h-64 overflow-y-auto">
          {tabs
            .filter(({ name }) =>
              name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()),
            )
            .map((tab) => (
              <AgentTabButton
                key={tab.id}
                tab={tab}
                selected={selected}
                select={(id) => {
                  setOpen(false);
                  if (id !== selected) select(id);
                }}
              />
            ))}
        </div>
      </PopoverPopup>
    </Popover>
  );
}

function AgentTabButton({
  tab,
  selected,
  panelId,
  select,
}: {
  readonly tab: AgentTab;
  readonly selected: string;
  readonly panelId?: string;
  readonly select: (id: string) => void;
}) {
  const m = useMessages();
  const shell = useQuietThreadShell(tab.threadRef ?? null);
  const status = agentTabStatus(shell?.source, tab.status);
  const label = `${tab.name} · ${m(AGENT_STATUS_LABELS[status])}`;
  if (!panelId) {
    return (
      <button
        type="button"
        aria-current={tab.id === selected}
        aria-label={label}
        className="flex min-h-11 w-full items-center gap-3 rounded-lg px-3 py-2 text-start text-sm hover:bg-accent aria-current:bg-accent"
        onClick={() => select(tab.id)}
      >
        <span className="min-w-0 flex-1 wrap-break-word">{tab.name}</span>
        <AgentStatusDot status={status} />
      </button>
    );
  }
  return (
    <SharedTooltipTrigger
      label={label}
      render={
        <button
          type="button"
          role="tab"
          data-agent-tab={tab.id}
          data-scroll-anchor-ignore
          aria-label={label}
          aria-selected={tab.id === selected}
          aria-controls={panelId}
          tabIndex={tab.id === selected ? 0 : -1}
          className="relative flex h-[44px] min-w-0 items-center gap-1 rounded-lg px-1 text-sm whitespace-nowrap text-muted-foreground hover:bg-accent/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring aria-selected:font-semibold aria-selected:text-foreground aria-selected:after:absolute aria-selected:after:inset-x-1 aria-selected:after:bottom-0.5 aria-selected:after:h-px aria-selected:after:bg-current sm:gap-2 sm:px-2 sm:aria-selected:after:inset-x-2"
          onClick={() => select(tab.id)}
        >
          <span className="min-w-0 max-w-20 truncate sm:max-w-24">{tab.name}</span>
          <AgentStatusDot status={status} />
        </button>
      }
    />
  );
}
