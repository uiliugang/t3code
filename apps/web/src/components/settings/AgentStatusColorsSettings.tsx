import { useTheme } from "../../hooks/useTheme";
import { useGT, useMessages } from "gt-react";
import { Fragment, useId, useState } from "react";
import {
  getClientSettings,
  updateClientSettings,
  useClientSettings,
} from "../../hooks/useSettings";
import { themeColorToHex, readableThemeColorOn } from "../../themePalette";
import {
  AGENT_STATUS_LABELS,
  AGENT_STATUS_STYLES,
  type AgentStatus,
} from "../chat/agentStatusColors";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Input } from "../ui/input";
import { useSettingsSearchTarget } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const statuses = Object.keys(AGENT_STATUS_STYLES) as AgentStatus[];
const hexColor = /^#[0-9a-f]{6}$/i;

function setColor(status: AgentStatus, value?: string) {
  const colors = { ...getClientSettings().agentStatusColors };
  if (value === undefined) delete colors[status];
  else colors[status] = value.toLowerCase();
  void updateClientSettings({ agentStatusColors: colors });
}

export function AgentStatusColorsSettings() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const { id, title } = setting("agent-status-colors");
  const targetRef = useSettingsSearchTarget<HTMLButtonElement>(id);
  const descriptionId = useId();
  const [resetVersion, setResetVersion] = useState(0);
  return (
    <Collapsible>
      <CollapsibleTrigger
        id={id}
        ref={targetRef}
        aria-label={title}
        aria-describedby={descriptionId}
        className="group flex min-h-11 w-full items-center justify-between gap-4 rounded-b-xl px-3 py-3 text-start outline-none hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-panel-open:rounded-none sm:px-4"
      >
        <span className="grid min-w-0 gap-1">
          <span className="text-sm font-medium">{title}</span>
          <span
            id={descriptionId}
            className="text-balance text-xs leading-normal text-muted-foreground"
          >
            {gt("Default colors follow the sidebar. Changes apply to agent tabs.")}
          </span>
        </span>
        <svg
          aria-hidden
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          className="size-5 shrink-0 text-muted-foreground group-data-panel-open:rotate-180"
        >
          <path d="m6 9 6 6 6-6" />
        </svg>
      </CollapsibleTrigger>
      <CollapsiblePanel animate={false}>
        <div className="divide-y divide-border/50 border-t border-border/50">
          <Fragment key={resetVersion}>
            {statuses.map((status) => (
              <AgentStatusColorRow key={status} status={status} />
            ))}
          </Fragment>
          <div className="flex justify-end px-3 py-3 sm:px-4">
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                void updateClientSettings({ agentStatusColors: {} });
                setResetVersion((version) => version + 1);
              }}
            >
              {gt("Restore all defaults")}
            </Button>
          </div>
        </div>
      </CollapsiblePanel>
    </Collapsible>
  );
}

function AgentStatusColorRow({ status }: { readonly status: AgentStatus }) {
  const gt = useGT();
  const m = useMessages();
  const custom = useClientSettings((settings) => settings.agentStatusColors[status]);
  const name = m(AGENT_STATUS_LABELS[status]);
  const { resolvedTheme, theme } = useTheme();
  const [defaultHex, setDefaultHex] = useState("#000000");
  const [draft, setDraft] = useState<string | null>(null);
  const [invalid, setInvalid] = useState(false);
  const resolved = custom ?? defaultHex;
  const background = getComputedStyle(document.documentElement)
    .getPropertyValue("--background")
    .trim();
  const lowContrast =
    custom !== undefined &&
    background !== "" &&
    readableThemeColorOn(custom, background, 3) !== custom;
  const apply = () => {
    if (draft === null) return;
    if (hexColor.test(draft)) {
      setColor(status, draft);
      setDraft(null);
      setInvalid(false);
    } else setInvalid(true);
  };
  return (
    <div className="px-3 py-3 sm:px-4">
      <div className="grid grid-cols-[minmax(0,1fr)_36px_96px_56px] items-center gap-2 sm:grid-cols-[minmax(0,1fr)_36px_112px_64px]">
        <span className="min-w-0 wrap-break-word text-sm">
          {name}
          <span
            key={theme + resolvedTheme}
            aria-hidden
            className={AGENT_STATUS_STYLES[status]}
            ref={(element) => {
              if (!element) return;
              const hex = themeColorToHex(getComputedStyle(element).color);
              if (hex) setDefaultHex(hex.slice(0, 7));
            }}
          />
        </span>
        <input
          type="color"
          aria-label={gt("{status} color", { status: name })}
          className="h-8 w-full cursor-pointer rounded-lg border border-input bg-background p-1 focus-visible:outline-2 focus-visible:outline-ring"
          value={resolved}
          onChange={(event) => {
            setDraft(null);
            setInvalid(false);
            setColor(status, event.currentTarget.value);
          }}
        />
        <Input
          font="mono"
          value={draft ?? resolved}
          aria-label={gt("{status} HEX", { status: name })}
          aria-invalid={invalid || undefined}
          maxLength={7}
          spellCheck={false}
          onChange={(event) => {
            setDraft(event.currentTarget.value);
            setInvalid(false);
          }}
          onBlur={apply}
          onKeyDown={(event) => {
            if (event.key === "Enter") apply();
          }}
        />
        <Button
          variant="ghost"
          size="sm"
          disabled={custom === undefined && draft === null}
          aria-label={gt("Restore default color for {status}", { status: name })}
          onClick={() => {
            setDraft(null);
            setInvalid(false);
            setColor(status);
          }}
        >
          {gt("Restore")}
        </Button>
      </div>
      {invalid || lowContrast ? (
        <p role="status" className="mt-2 text-xs text-muted-foreground">
          {invalid
            ? gt("Use a six-digit HEX color.")
            : gt("This color may be hard to see against the current background.")}
        </p>
      ) : null}
    </div>
  );
}
