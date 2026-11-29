import { useTheme } from "../../hooks/useTheme";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";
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
import { Dialog, DialogDescription, DialogPopup, DialogTitle, DialogTrigger } from "../ui/dialog";
import { Input } from "../ui/input";
import { SettingsRow, SettingsSection } from "./settingsLayout";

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
  const [open, setOpen] = useState(false);
  return (
    <SettingsSection id="agent-status-colors" title={gt("Agent status colors")} hideTitle>
      <Dialog open={open} onOpenChange={setOpen}>
        <SettingsRow
          title={gt("Agent status colors")}
          description={gt("Default colors follow the sidebar.")}
          control={
            <DialogTrigger render={<Button variant="outline" size="sm" />}>
              {gt("Customize")}
            </DialogTrigger>
          }
        />
        <DialogPopup bottomStickOnMobile={false}>
          <div className="flex min-h-0 flex-col gap-4">
            <DialogTitle>{gt("Agent status colors")}</DialogTitle>
            <DialogDescription>
              {gt("Default colors follow the sidebar. Changes apply to agent tabs.")}
            </DialogDescription>
            {open ? (
              <div className="max-h-[min(360px,50dvh)] min-h-0 overflow-y-auto px-1">
                {statuses.map((status) => (
                  <AgentStatusColorRow key={status} status={status} />
                ))}
              </div>
            ) : null}
            <div className="flex justify-end">
              <Button
                variant="outline"
                onClick={() => void updateClientSettings({ agentStatusColors: {} })}
              >
                {gt("Restore all defaults")}
              </Button>
            </div>
          </div>
        </DialogPopup>
      </Dialog>
    </SettingsSection>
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
    .getPropertyValue("--popover")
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
    <div className="py-1">
      <div className="grid min-h-14 grid-cols-[minmax(0,1fr)_44px_96px_52px] items-center gap-2 sm:grid-cols-[minmax(0,1fr)_44px_96px_64px] sm:gap-3">
        <span className="min-w-0 text-sm">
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
          className="h-11 w-11 cursor-pointer rounded-lg bg-transparent p-2 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [&::-webkit-color-swatch]:rounded-lg [&::-webkit-color-swatch]:border-0 [&::-webkit-color-swatch-wrapper]:p-0"
          value={resolved}
          onChange={(event) => {
            setDraft(null);
            setInvalid(false);
            setColor(status, event.currentTarget.value);
          }}
        />
        <Input
          size="compact"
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
        <p role="status" className="text-xs text-muted-foreground">
          {invalid
            ? gt("Use a six-digit HEX color.")
            : gt("This color may be hard to see against the current background.")}
        </p>
      ) : null}
    </div>
  );
}
