import { useAtomValue } from "@effect/atom-react";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import {
  AuthFilesystemReadScope,
  AuthOrchestrationOperateScope,
  AuthTerminalOperateScope,
  AuthTerminalReadScope,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import type { Atom } from "effect/reactivity";
import { T, useGT } from "gt-react";
import {
  ChevronDown,
  ChevronRight,
  Copy,
  Files,
  RotateCw,
  Search,
  SlidersHorizontal,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { useOpenInPreferredEditor } from "~/editorPreferences";
import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import { getFileMetadataQueryAtom } from "~/hooks/useFileMetadata";
import { getClientSettings } from "~/hooks/useSettings";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { serverEnvironment } from "~/state/server";
import { readEnvironmentScope, useEnvironmentScope } from "~/state/session";
import { terminalEnvironment } from "~/state/terminal";
import type { WebTerminalSessionState } from "~/state/terminalSessions";
import { useAtomCommand } from "~/state/use-atom-command";
import { extractTerminalLinks, resolveTerminalLinkTarget } from "~/terminal-links";
import { FindBar } from "../FindBar";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { toastManager } from "../ui/toast";
import {
  commandExcerpt,
  commandExcerptSource,
  terminalBlocks,
  type AddTerminalContext,
  type CommandBlock,
  type ExcerptSource,
} from "./commandBlocks";

interface Props {
  since: number;
  threadRef: ScopedThreadRef;
  terminalId: string;
  sessionAtom: Atom.Atom<WebTerminalSessionState>;
  onAdd: AddTerminalContext | undefined;
  onCloseFind: () => void;
}

function report(title: string) {
  toastManager.add({ type: "error", title });
}

function RunningTime({ startedAt }: { startedAt: number }) {
  const view = useOwnerWindow();
  const [now, setNow] = useState(() => Date.now());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- read the clock only while this command is running in a visible viewport
  useEffect(() => {
    const timer = view.setInterval(() => setNow(Date.now()), 1000);
    return () => view.clearInterval(timer);
  }, [view]);
  return <>{Math.max(0, Math.floor((now - startedAt) / 1000))}s</>;
}

function ResultLabel({ block }: { block: CommandBlock }) {
  const gt = useGT();
  const code = block.exitCode;
  const label = block.running
    ? gt`Running`
    : block.interrupted
      ? gt`Interrupted`
      : code === null
        ? gt`Unknown result`
        : code === 0
          ? gt`Succeeded`
          : gt`Failed`;
  return (
    <span className="shrink-0 text-xs tabular-nums">
      <span
        className={
          block.interrupted || code === null
            ? "text-muted-foreground"
            : code === 0
              ? "text-success"
              : "text-destructive"
        }
      >
        {label}
        {code !== null ? ` (${code})` : ""}
      </span>{" "}
      {block.running ? (
        <RunningTime startedAt={block.startedAt} />
      ) : block.duration !== null ? (
        `${(block.duration / 1000).toFixed(1)}s`
      ) : (
        gt`Unknown time`
      )}
    </span>
  );
}

function Output({
  block,
  open,
}: {
  block: CommandBlock;
  open: (path: string, cwd: string) => void;
}) {
  const gt = useGT();
  const [all, setAll] = useState(false);
  const output = block.output;
  const clipped = !all && output.length > 8000;
  const text = clipped ? output.slice(-8000) : output;
  const pieces = [];
  let from = 0;
  let offset = 0;
  for (const line of text.split("\n")) {
    if (line.length <= 8000 && /:\d/.test(line)) {
      for (const link of extractTerminalLinks(line, block.cwd)) {
        if (link.kind !== "path" || !/:\d+(:\d+)?$/.test(link.text)) continue;
        pieces.push(text.slice(from, offset + link.start));
        pieces.push(
          <button
            type="button"
            className="cursor-pointer text-left text-primary underline underline-offset-2"
            key={offset + link.start}
            onClick={() => open(link.text, block.cwd)}
          >
            {link.text}
          </button>,
        );
        from = offset + link.end;
      }
    }
    offset += line.length + 1;
  }
  pieces.push(text.slice(from));
  return (
    <div className="px-3 pb-1.5">
      {block.partial && (
        <div className="text-muted-foreground">
          <T>Earlier output is unavailable</T>
        </div>
      )}
      {clipped && (
        <Button
          size="micro"
          variant="ghost"
          onClick={() => setAll(true)}
        >{gt`Show all retained output`}</Button>
      )}
      <pre
        className="max-h-44 overflow-auto font-mono whitespace-pre-wrap wrap-anywhere"
        data-privacy="message"
      >
        {pieces}
      </pre>
    </div>
  );
}

function RangeDialog({
  source,
  close,
  apply,
}: {
  source: ExcerptSource;
  close: () => void;
  apply: (text: string, append: boolean) => boolean;
}) {
  const [first, setFirst] = useState(source.first);
  const [last, setLast] = useState(source.last);
  const [character, setCharacter] = useState<number>();
  const valid =
    first >= 1 &&
    last >= first &&
    last <= source.lines.length &&
    Number.isInteger(first) &&
    Number.isInteger(last) &&
    (character === undefined ||
      (Number.isInteger(character) &&
        character > 0 &&
        character <= Array.from(source.lines[last - 1]!).length));
  const preview =
    valid || !source.lines.length ? commandExcerpt(source, first, last, character) : "";
  const commit = (text: string, append = false) => {
    if (apply(text, append)) close();
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>
            <T>Review terminal excerpt</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Redaction can miss secrets. Check the draft before sending. You can edit any line in
              the composer.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {source.lines.length > 0 && (
            <div className="mb-3 flex gap-2 text-xs">
              <label>
                <T>First line</T>
                <Input
                  type="number"
                  min={1}
                  max={source.lines.length}
                  value={first || ""}
                  onChange={(e) => setFirst(Number(e.target.value))}
                />
              </label>
              <label>
                <T>Last line</T>
                <Input
                  type="number"
                  min={1}
                  max={source.lines.length}
                  value={last || ""}
                  onChange={(e) => {
                    setLast(Number(e.target.value));
                    setCharacter(undefined);
                  }}
                />
              </label>
              {first === last && (source.lines[last - 1]?.length ?? 0) > 8000 && (
                <label>
                  <T>Last character</T>
                  <Input
                    type="number"
                    min={1}
                    value={character ?? ""}
                    onChange={(e) => setCharacter(Number(e.target.value) || undefined)}
                  />
                </label>
              )}
            </div>
          )}
          <pre
            data-privacy="message"
            className="max-h-64 overflow-auto rounded-md bg-muted p-3 font-mono text-xs whitespace-pre-wrap wrap-anywhere"
          >
            {preview}
          </pre>
        </DialogPanel>
        <DialogFooter>
          <Button size="sm" variant="ghost-destructive" onClick={() => commit("")}>
            <T>Remove excerpt</T>
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={!preview}
            onClick={() => commit(preview, true)}
          >
            <T>Append excerpt</T>
          </Button>
          <Button size="sm" disabled={!preview} onClick={() => commit(preview)}>
            <T>Update draft</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function CommandRow({
  block,
  onRerun,
  onEdit,
  open,
  onSearch,
}: {
  block: CommandBlock;
  onRerun: () => void;
  onEdit: ((text: string, previous?: string) => boolean) | undefined;
  open: (path: string, cwd: string) => void;
  onSearch: () => void;
}) {
  const gt = useGT();
  const [collapsed, setCollapsed] = useState(false);
  const [previous, setPrevious] = useState<string>();
  const [range, setRange] = useState<ExcerptSource>();
  const copy = (text: string) => {
    void writeTextToClipboard(text).catch(() => report(gt`Unable to copy terminal text`));
  };
  const attach = (text: string, append: boolean) => {
    const replacement = text ? "\n" + text : "";
    if (!onEdit?.(replacement, append ? undefined : previous)) {
      report(gt`The draft changed or is unavailable. Your current text was kept.`);
      return false;
    }
    setPrevious(replacement || undefined);
    if (text)
      toastManager.add({
        type: "info",
        title: gt`Added to draft. Check for secrets before sending.`,
      });
    return true;
  };
  const failure = block.exitCode !== null && block.exitCode !== 0 && !block.interrupted;
  return (
    <div className="@container border-b border-border/60 text-xs">
      <div className="flex flex-wrap items-center gap-1 px-1.5 py-1">
        <Button
          variant="ghost"
          size="icon-micro"
          aria-expanded={!collapsed}
          aria-label={collapsed ? gt`Expand output` : gt`Collapse output`}
          onClick={() => setCollapsed(!collapsed)}
        >
          {collapsed ? <ChevronRight /> : <ChevronDown />}
        </Button>
        <Tooltip>
          <TooltipTrigger
            render={<div className="min-w-0 flex-1 font-mono" data-privacy="message" />}
          >
            <strong className="block truncate">{block.command}</strong>
            <span className="block truncate text-muted-foreground" data-privacy="project">
              {block.cwd}
            </span>
          </TooltipTrigger>
          <TooltipPopup variant="code">
            <div className="max-w-96 whitespace-pre-wrap wrap-anywhere" data-privacy="message">
              {block.command}
            </div>
            <div className="max-w-96 wrap-anywhere" data-privacy="project">
              {block.cwd}
            </div>
          </TooltipPopup>
        </Tooltip>
        <ResultLabel block={block} />
        <div className="flex w-full flex-wrap items-center justify-end gap-1 @lg:w-auto">
          <Button
            variant="ghost-muted"
            size="icon-micro"
            title={gt`Copy command`}
            aria-label={gt`Copy command`}
            onClick={() => copy(block.command)}
          >
            <Copy />
          </Button>
          <Button
            variant="ghost-muted"
            size="icon-micro"
            disabled={!block.output}
            title={gt`Copy output`}
            aria-label={gt`Copy output`}
            onClick={() => copy(block.output)}
          >
            <Files />
          </Button>
          <Button
            variant="ghost-muted"
            size="icon-micro"
            title={gt`Find in commands`}
            aria-label={gt`Find in commands`}
            onClick={onSearch}
          >
            <Search />
          </Button>
          {failure && onEdit && (
            <Button
              variant="secondary"
              size="micro"
              onClick={() => attach(commandExcerpt(commandExcerptSource(block)), true)}
            >
              <T>Attach to chat</T>
            </Button>
          )}
          {previous && (
            <Button
              variant="ghost"
              size="icon-xs"
              title={gt`Review terminal excerpt`}
              aria-label={gt`Review terminal excerpt`}
              onClick={() => setRange(commandExcerptSource(block))}
            >
              <SlidersHorizontal />
            </Button>
          )}
          {!block.running && (
            <Button variant="ghost" size="micro" onClick={onRerun}>
              <RotateCw />
              <T>Rerun</T>
            </Button>
          )}
        </div>
      </div>
      {!collapsed && block.output && <Output block={block} open={open} />}
      {range && <RangeDialog source={range} close={() => setRange(undefined)} apply={attach} />}
    </div>
  );
}

function BlockSearch({ blocks, close }: { blocks: CommandBlock[]; close: () => void }) {
  const gt = useGT();
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const matches = [];
  if (query) {
    const needle = query.toLowerCase();
    for (const block of blocks) {
      const lines = [block.command, ...block.output.split("\n")];
      for (const line of lines) {
        const at = line.toLowerCase().indexOf(needle);
        if (at >= 0) matches.push({ block, line, at });
      }
    }
  }
  const active = matches.length ? index % matches.length : 0;
  const match = matches[active];
  return (
    <div className="sticky top-0 z-10 bg-background px-2 pt-10 pb-1 text-xs">
      <FindBar
        label={gt`Find in commands`}
        query={query}
        countLabel={matches.length ? `${active + 1}/${matches.length}` : ""}
        noResults={!!query && !match}
        navigationDisabled={!match}
        focusRequestId={1}
        onQueryChange={(text) => {
          setQuery(text);
          setIndex(0);
        }}
        onStep={(forward) =>
          setIndex((active + (forward ? 1 : -1) + matches.length) % matches.length)
        }
        onClose={close}
        className="top-1 left-1"
      />
      {match && (
        <div data-privacy="message" className="truncate font-mono">
          <strong>
            {match.block.id} · {match.block.command.slice(0, 40)}
          </strong>
          {" · "}
          {match.line.slice(Math.max(0, match.at - 36), match.at)}
          <mark>{match.line.slice(match.at, match.at + query.length)}</mark>
          {match.line.slice(match.at + query.length)}
        </div>
      )}
    </div>
  );
}

interface Confirmation {
  block: CommandBlock;
  current: string;
  generation: string;
  pid: number;
  promptId: number;
}

export function TerminalCommandBlocks({
  sessionAtom,
  since,
  terminalId,
  threadRef,
  onAdd,
  onCloseFind,
}: Props) {
  const gt = useGT();
  const { environmentId, threadId } = threadRef;
  const view = useOwnerWindow();
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const openEditor = useOpenInPreferredEditor(environmentId, config?.availableEditors ?? []);
  const canRead = useEnvironmentScope(environmentId, AuthTerminalReadScope);
  const runWrite = useAtomCommand(terminalEnvironment.write, { reportFailure: false });
  const [session, setSession] = useState(() => appAtomRegistry.get(sessionAtom));
  const [confirmation, setConfirmation] = useState<Confirmation>();
  const [search, setSearch] = useState(false);
  const list = useRef<HTMLDivElement>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- sample PTY output without rendering on each chunk or keystroke
  useEffect(() => {
    let timer: number | undefined;
    let last = appAtomRegistry.get(sessionAtom);
    const refresh = () => {
      timer = undefined;
      last = appAtomRegistry.get(sessionAtom);
      setSession(last);
    };
    const stop = appAtomRegistry.subscribe(sessionAtom, (next) => {
      if (last.commandMarks !== next.commandMarks || last.status !== next.status) {
        view.clearTimeout(timer);
        refresh();
      } else if (timer === undefined && last.commandMarks?.at(-1)?.command) {
        timer = view.setTimeout(refresh, 200);
      }
    });
    refresh();
    return () => {
      stop();
      view.clearTimeout(timer);
    };
  }, [sessionAtom, view]);

  const blocks = terminalBlocks(session, since).reverse();
  if (!canRead || !blocks.length) return null;
  const enabled = () =>
    getClientSettings().terminalCommandBlocksSince === since &&
    readEnvironmentScope(environmentId, AuthTerminalReadScope);
  const allowWrite = () =>
    enabled() && readEnvironmentScope(environmentId, AuthTerminalOperateScope);
  const ask = (block: CommandBlock) => {
    const latest = appAtomRegistry.get(sessionAtom);
    const prompt = latest.commandMarks?.at(-1);
    if (
      !allowWrite() ||
      !prompt ||
      prompt.command !== null ||
      !latest.pid ||
      latest.status !== "running" ||
      !latest.sessionGeneration ||
      latest.sessionGeneration !== session.sessionGeneration
    ) {
      report(gt`Cannot rerun. Check terminal permissions and wait for an idle shell prompt.`);
      return;
    }
    setConfirmation({
      block,
      current: prompt.cwd,
      promptId: prompt.id,
      generation: latest.sessionGeneration,
      pid: latest.pid,
    });
  };
  const confirm = async (target: Confirmation) => {
    setConfirmation(undefined);
    const latest = appAtomRegistry.get(sessionAtom);
    if (
      !allowWrite() ||
      latest.sessionGeneration !== target.generation ||
      latest.pid !== target.pid ||
      latest.commandMarks?.at(-1)?.id !== target.promptId ||
      latest.status !== "running"
    ) {
      report(gt`Terminal or permissions changed. Review the command again.`);
      return;
    }
    const result = await runWrite({
      environmentId,
      input: {
        threadId,
        terminalId,
        data: "",
        expectedPid: target.pid,
        rerun: {
          commandId: target.block.id,
          promptId: target.promptId,
          sessionGeneration: target.generation,
        },
      },
    });
    if (result._tag === "Failure")
      report(gt`Unable to rerun. Check the original directory, permissions, and shell prompt.`);
  };
  const open = async (path: string, cwd: string) => {
    const allowed = () =>
      enabled() &&
      readEnvironmentScope(environmentId, AuthFilesystemReadScope) &&
      readEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
    if (!allowed()) return report(gt`You do not have permission to open this file.`);
    const target = resolveTerminalLinkTarget(path, cwd, config?.hostname, config?.homeDirectory);
    const query = getFileMetadataQueryAtom(environmentId, target, cwd, threadRef);
    const metadata = query
      ? await executeAtomQuery(appAtomRegistry, query, { refresh: true, reportFailure: false })
      : null;
    if (metadata?._tag !== "Success" || metadata.value?.kind !== "file" || !allowed()) {
      return report(gt`File missing or inaccessible in the original environment.`);
    }
    if ((await openEditor(target))._tag === "Failure") report(gt`Unable to open path`);
  };

  return (
    <div className="relative max-h-[48%] shrink-0 overflow-y-auto bg-muted/25" ref={list}>
      {search && (
        <BlockSearch
          blocks={blocks}
          close={() => {
            setSearch(false);
            onCloseFind();
          }}
        />
      )}
      {blocks.map((block) => (
        <CommandRow
          key={`${session.sessionGeneration}-${block.id}`}
          block={block}
          onRerun={() => ask(block)}
          open={open}
          onEdit={
            onAdd
              ? (text, previous) => enabled() && onAdd({ threadRef, text, previous }) === true
              : undefined
          }
          onSearch={() => {
            list.current?.scrollTo(0, 0);
            setSearch(true);
          }}
        />
      ))}
      {confirmation && (
        <Dialog
          open
          onOpenChange={(value) => {
            if (!value) setConfirmation(undefined);
          }}
        >
          <DialogPopup>
            <DialogHeader>
              <DialogTitle>
                <T>Rerun this command?</T>
              </DialogTitle>
              <DialogDescription>
                <T>Check the command and its original directory before running it once.</T>
              </DialogDescription>
            </DialogHeader>
            <DialogPanel>
              <div className="space-y-2 text-sm" data-privacy="project">
                <div>
                  <T>Environment</T> · {config?.hostname ?? environmentId} ({environmentId})
                </div>
                <div>
                  <T>Run in</T> · <code className="wrap-anywhere">{confirmation.block.cwd}</code>
                </div>
                {confirmation.current !== confirmation.block.cwd && (
                  <div className="text-warning-foreground">
                    <T>Current directory</T> ·{" "}
                    <code className="wrap-anywhere">{confirmation.current}</code>
                  </div>
                )}
                <pre
                  className="max-h-60 overflow-auto rounded-md bg-muted p-3 whitespace-pre-wrap wrap-anywhere"
                  data-privacy="message"
                >
                  {confirmation.block.command}
                </pre>
              </div>
            </DialogPanel>
            <DialogFooter>
              <Button variant="outline" onClick={() => setConfirmation(undefined)}>
                <T>Cancel</T>
              </Button>
              <Button onClick={() => void confirm(confirmation)}>
                <T>Confirm rerun</T>
              </Button>
            </DialogFooter>
          </DialogPopup>
        </Dialog>
      )}
    </div>
  );
}
