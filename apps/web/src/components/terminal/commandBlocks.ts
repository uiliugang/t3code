import type { ScopedThreadRef } from "@t3tools/contracts";
import {
  terminalOutputText,
  type TerminalSessionState,
} from "@t3tools/client-runtime/state/terminal";
import type { TerminalContextSelection } from "~/lib/terminalContext";

export interface TerminalExcerptEdit {
  readonly threadRef: ScopedThreadRef;
  readonly text: string;
  readonly previous?: string | undefined;
}

export type AddTerminalContext = (
  selection: TerminalContextSelection | TerminalExcerptEdit,
) => boolean | void;

function plainOutput(raw: string) {
  // Zsh prints a reverse-video end-of-line marker followed by padding before precmd.
  return raw
    .replace(/\x1b\[1m\x1b\[7m[%#]\x1b\[27m\x1b\[1m\x1b\[0m *\r \r$/, "")
    .replace(
      /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\|$)|[PX^_][^\x1b]*(?:\x1b\\|$)|\[[0-?]*[ -/]*[@-~]|[ -/]*[0-~])/g,
      "",
    )
    .replace(/\r+\n/g, "\n")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, "")
    .replace(/\r/g, "\n");
}

export function terminalBlocks(session: TerminalSessionState, since: number) {
  const marks = session.commandMarks;
  if (!marks?.length || !since) return [];
  const text = terminalOutputText(session.output);
  const start = session.output.nextOffset - text.length;
  const clockOffset = session.commandClockOffset ?? 0;
  const last = marks.at(-1);
  if (last?.command && session.status === "running") {
    const active = text.slice(Math.max(0, last.offset - start));
    if (/\x1b\[\?(?:1049|1047|47)h/.test(active)) return [];
  }
  return marks.flatMap((mark, index) => {
    if (!mark.command || mark.at + clockOffset < since) return [];
    const next = marks[index + 1];
    if (next && next.offset < start) return [];
    const end = next?.id === mark.id + 1 && next.command === null ? next : null;
    const running = !next && session.status === "running";
    const reliable = running || end !== null;
    const output = reliable
      ? text.slice(Math.max(0, mark.offset - start), next && next.offset - start)
      : "";
    if (/\x1b\[\?(?:1049|1047|47)h/.test(output)) return [];
    return [
      {
        id: mark.id,
        command: mark.command,
        cwd: mark.cwd,
        startedAt: mark.at + clockOffset,
        duration: end && end.at >= mark.at ? end.at - mark.at : null,
        exitCode: end?.exitCode ?? null,
        interrupted: end?.interrupted ?? false,
        running,
        partial: mark.offset < start,
        output: plainOutput(output),
      },
    ];
  });
}

export type CommandBlock = ReturnType<typeof terminalBlocks>[number];

function redactLines(value: string) {
  return value.split("\n").fill("[REDACTED]").join("\n");
}

function redactArgument(match: string, prefix: string) {
  return prefix + redactLines(match.slice(prefix.length));
}

function redactTerminalText(text: string) {
  return text
    .replace(
      /-----BEGIN [\w ]*PRIVATE KEY-----[\s\S]*?(?:-----END [\w ]*PRIVATE KEY-----|$)/g,
      redactLines,
    )
    .replace(
      /(\b(?:authorization|proxy-authorization|cookie|set-cookie)\s*:\s*)[^\n]+/gi,
      "$1[REDACTED]",
    )
    .replace(/(\b(?:bearer|basic)\s+)[^\s;]+/gi, "$1[REDACTED]")
    .replace(
      /((?:^|\s)(?:--(?:proxy-)?user(?:=|[ \t]+)|-[uU][ \t]*))(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\s;&|]+)/g,
      redactArgument,
    )
    .replace(
      /((?:^|[^\w])(?:--?)?[\w.-]{0,80}(?:token|password|passwd|secret|api[_-]?key|private[_-]?key|access[_-]?key|credential|auth|pwd)["']?(?:[ \t]*[:=][ \t]*|[ \t]+))(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\s;&|]+)/gi,
      redactArgument,
    )
    .replace(/(:\/\/)[^/\s@]+@/g, "$1[REDACTED]@")
    .replace(
      /\b(?:sk-[\w-]{10,}|gh[pousr]_[\w-]{10,}|github_pat_[\w-]+|AKIA[A-Z0-9]{16}|eyJ[\w-]+\.[\w-]+\.[\w-]+)/g,
      "[REDACTED]",
    )
    .replace(/\/(tokens?|secrets?|passwords?|api[_-]?keys?)\/[^/\s]+/gi, "/$1/[REDACTED]");
}

export function commandExcerptSource(block: CommandBlock) {
  // Redact the whole retained portion first: slicing a value off its key can hide its provenance.
  const output = block.output.replace(/\n$/, "");
  // A truncated key can start before the retained window. Hide the entire leading fragment.
  const untrustedPrefix = block.partial
    ? output.replace(/^[\s\S]*?-----END [\w ]*PRIVATE KEY-----/, redactLines)
    : output;
  const text = redactTerminalText(untrustedPrefix);
  const lines = text.length === 0 ? [] : text.split("\n");
  if (block.partial && lines.length) lines[0] = "[REDACTED]";
  const error = lines.findLastIndex((line) =>
    /:\d+:\d+|\b(?:error|failed|fatal|exception)\b/i.test(line),
  );
  const last = error < 0 ? lines.length : Math.min(lines.length, error + 11);
  return {
    command: redactTerminalText(block.command),
    cwd: redactTerminalText(block.cwd),
    exitCode: block.exitCode,
    partial: block.partial,
    lines,
    first: Math.max(1, last - 79),
    last,
  };
}

export type ExcerptSource = ReturnType<typeof commandExcerptSource>;

// This is ordinary editable message text. No raw terminal reference accompanies it.
export function commandExcerpt(
  source: ExcerptSource,
  first = source.first,
  last = source.last,
  endCharacter?: number,
) {
  const { lines, command, cwd, exitCode, partial } = source;
  const header = ["Command: " + command, "Directory: " + cwd, "Exit code: " + exitCode];
  if (!lines.length)
    return [...header, partial ? "Output unavailable (total unknown)" : "No output"].join("\n");
  const end = Math.min(lines.length, Math.max(1, last));
  let start = Math.max(1, first, end - 79);
  const result: string[] = [];
  let remaining = 8000;
  let characters = "";
  for (let i = end; i >= start; i--) {
    const line = lines[i - 1]!;
    if (line.length > remaining || (i === end && endCharacter)) {
      if (result.length) {
        start = i + 1;
        break;
      }
      const chars = Array.from(line);
      const to = Math.min(endCharacter ?? chars.length, chars.length);
      const from = Math.max(0, to - remaining);
      result.push(chars.slice(from, to).join(""));
      characters = ", characters " + (from + 1) + "–" + to + " of " + chars.length;
      start = end;
      break;
    }
    result.unshift(line);
    remaining -= line.length + 1;
    if (remaining <= 0) {
      start = i;
      break;
    }
  }
  const total = partial ? "total unknown, available lines " : "lines ";
  const range = total + start + "–" + end + " of " + lines.length + characters;
  return [
    ...header,
    "Output excerpt (" +
      range +
      ", omitted " +
      (start - 1) +
      " before and " +
      (lines.length - end) +
      " after)",
    ...result.map((line) => "> " + line),
  ].join("\n");
}
