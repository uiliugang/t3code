import { type AgentRef, type EnvironmentId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { BotIcon, CheckIcon, ChevronDownIcon, RotateCcwIcon, SettingsIcon } from "lucide-react";

import { useComposerDraftStore, type DraftId } from "../../composerDraftStore";
import { agentRefsMatch, type CatalogAgentEntry } from "../../lib/agentDraft";
import { cn } from "~/lib/utils";
import { Badge } from "../ui/badge";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { ComposerControl, type ComposerControlSize } from "./ComposerControl";

export function ComposerAgentPicker(props: {
  readonly draftId: DraftId;
  readonly environmentId: EnvironmentId;
  readonly catalog: ReadonlyArray<CatalogAgentEntry>;
  readonly selectedRef: AgentRef | null | undefined;
  readonly isOverridden: boolean;
  readonly size: ComposerControlSize;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const setDraftAgentRef = useComposerDraftStore((store) => store.setDraftAgentRef);
  const setDraftAgentModelOverride = useComposerDraftStore(
    (store) => store.setDraftAgentModelOverride,
  );
  const { draftId, environmentId, catalog, selectedRef, isOverridden, size, disabled } = props;

  // Keep zero visual clutter when no agents exist and nothing is selected.
  if (catalog.length === 0 && !selectedRef) return null;

  const selectedEntry = selectedRef
    ? (catalog.find((entry) => agentRefsMatch(entry.ref, selectedRef)) ?? null)
    : null;
  const triggerLabel = selectedEntry
    ? selectedEntry.agent.name
    : selectedRef
      ? gt`Missing agent`
      : gt`Agent`;

  return (
    <Menu>
      <MenuTrigger
        disabled={disabled}
        render={
          <ComposerControl
            type="button"
            size={size}
            aria-label={
              selectedEntry ? gt`Agent: ${{ name: selectedEntry.agent.name }}` : gt`Choose agent`
            }
            className={cn(
              "max-w-36 shrink-0 data-popup-open:bg-accent data-popup-open:text-foreground",
              !selectedRef && "text-muted-foreground",
            )}
          />
        }
      >
        <BotIcon className="size-3.5 shrink-0" aria-hidden />
        <span className="truncate">{triggerLabel}</span>
        <ChevronDownIcon className="size-3 shrink-0 opacity-60" aria-hidden />
      </MenuTrigger>
      <MenuPopup align="start">
        <MenuGroup>
          <MenuGroupLabel>{gt`Personal agents`}</MenuGroupLabel>
          <MenuItem
            onClick={() => {
              setDraftAgentRef(draftId, null);
            }}
          >
            <span className="flex-1">{gt`None (standard chat)`}</span>
            {!selectedRef ? <CheckIcon className="size-3.5 shrink-0" aria-hidden /> : null}
          </MenuItem>
          {catalog.map((entry) => {
            const active = agentRefsMatch(entry.ref, selectedRef);
            return (
              <MenuItem
                key={`${entry.ref.ownerEnvironmentId}:${entry.ref.agentId}`}
                onClick={() => {
                  setDraftAgentRef(draftId, entry.ref);
                }}
              >
                <span className="flex min-w-0 flex-1 items-center gap-2">
                  <span className="truncate">{entry.agent.name}</span>
                  {!entry.isLocal ? (
                    <Badge variant="outline" size="sm" data-privacy="project">
                      {entry.ownerLabel}
                    </Badge>
                  ) : null}
                </span>
                {active ? <CheckIcon className="size-3.5 shrink-0" aria-hidden /> : null}
              </MenuItem>
            );
          })}
        </MenuGroup>
        {selectedRef && isOverridden ? (
          <>
            <MenuSeparator />
            <MenuItem
              onClick={() => {
                setDraftAgentModelOverride(draftId, null);
              }}
            >
              <RotateCcwIcon className="size-3.5 shrink-0" aria-hidden />
              <span>{gt`Restore agent default model`}</span>
            </MenuItem>
          </>
        ) : null}
        <MenuSeparator />
        <MenuItem
          onClick={() => {
            void navigate({
              to: "/settings/agents",
              search: { machine: environmentId },
            });
          }}
        >
          <SettingsIcon className="size-3.5 shrink-0" aria-hidden />
          <span>{gt`Manage agents`}</span>
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}
