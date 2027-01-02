// oxlint-disable-next-line effecttsgo/node-builtin-import -- Synchronous PTY input tracking needs a streaming digest to avoid buffering typed secrets.
import * as NodeCrypto from "node:crypto";
import {
  TERMINAL_BRACKETED_PASTE_END,
  TERMINAL_BRACKETED_PASTE_START,
  type TerminalCommandMark,
  type TerminalSummary,
} from "@t3tools/contracts";

// Private PTY frames are consumed before both the history writer and terminal fanout.
// Never export the per-process token to programs launched from the interactive shell.
const emit = String.raw`
__t3_token=$T3_COMMAND_TOKEN
unset T3_COMMAND_TOKEN
__t3_mark() {
  local data="$2"
  [[ "$PWD$data" != *[$'\007\033\037']* && ${"$"}{#data} -le 16384 && ${"$"}{#PWD} -le 4096 ]] || return 0
  builtin printf '\033]777;T3;%s;%s;%s\037%s\007' "$__t3_token" "$1" "$PWD" "$data" > /dev/tty
}
`;

export const zshCommandHooks = String.raw`
if [[ -n ${"$"}{T3_COMMAND_TOKEN-} && -o interactive ]]; then
${emit}
  __t3_preexec() { __t3_mark C "$1"; }
  __t3_precmd() { local result=$?; __t3_mark P "$result"; return 0; }
  preexec_functions=(__t3_preexec "${"$"}{preexec_functions[@]}")
  precmd_functions=(__t3_precmd "${"$"}{precmd_functions[@]}")
fi
`;

export const bashCommandHooks = String.raw`
if [[ -n ${"$"}{T3_COMMAND_TOKEN-} && $- == *i* ]]; then
${emit}
  if [[ -z "$(trap -p DEBUG)" && "$(declare -p PROMPT_COMMAND 2>/dev/null)" != "declare -a"* ]]; then
    __t3_prompt() {
      local result=$?
      __t3_ready=
      __t3_mark P "$result"
      return "$result"
    }
    __t3_arm() {
      local HISTTIMEFORMAT=
      __t3_last=$(builtin history 1)
      __t3_ready=1
    }
    __t3_debug() {
      [[ -n ${"$"}{__t3_ready-} && $BASH_COMMAND != __t3_prompt ]] || return 0
      __t3_ready=
      local HISTTIMEFORMAT= entry
      entry=$(builtin history 1)
      [[ "$entry" =~ ^[[:blank:]]*[0-9]+[[:blank:]*][[:blank:]](.*)$ ]] || return 0
      local submitted="${"$"}{BASH_REMATCH[1]}"
      # DEBUG sees only the first simple command. Unchanged history is conclusive
      # for a compound command only when duplicates are the sole exclusion.
      [[ "$entry" != "$__t3_last" || "$submitted" == "$BASH_COMMAND" ||
         ( -o history && ${"$"}{HISTCONTROL-} == ignoredups && -z ${"$"}{HISTIGNORE-} ) ]] || return 0
      __t3_mark C "$submitted"
    }
    shopt -s lithist
    PROMPT_COMMAND=$'__t3_prompt\n'"${"$"}{PROMPT_COMMAND-}"$'\n__t3_arm'
    trap '__t3_debug' DEBUG
  fi
fi
`;

const MAX_FRAME = 48 * 1024;
const MAX_MARKS = 128;
const MAX_PENDING_DIGESTS = 128;

function quote(value: string) {
  return (
    "$'" +
    value
      .replaceAll("\\", "\\\\")
      .replaceAll("'", "\\'")
      .replaceAll("\n", "\\n")
      .replaceAll("!", "\\041")
      .replaceAll("\t", "\\t") +
    "'"
  );
}

export class CommandBlocks {
  private pending = "";
  private readonly prefix: string;
  private readonly marks: TerminalCommandMark[] = [];
  private position = 0;
  private nextId = 0;
  private ready = false;
  private pendingLines = 0;
  private pendingAtPrompt = 0;
  private readonly submissions: (string | null)[] = [];
  private partialLine: NodeCrypto.Hash | "opaque" | undefined;
  private inputHash: NodeCrypto.Hash | undefined;
  private interrupted = false;
  private replay: { line: string; original: TerminalCommandMark } | undefined;
  lastLongCommand: TerminalSummary["lastLongCommand"];

  readonly token: string;
  private readonly now: () => number;

  constructor(token: string, now: () => number) {
    this.token = token;
    this.now = now;
    this.prefix = "\x1b]777;T3;" + token + ";";
  }

  clear() {
    this.marks.length = 0;
    this.ready = false;
    this.replay = undefined;
    this.lastLongCommand = undefined;
  }

  input(data: string) {
    this.ready = false;
    // A shell may print its next prompt before reading typeahead. Track submissions and
    // the unfinished tail separately, without retaining anything typed into a program.
    if (!this.pendingLines && !this.partialLine) this.inputHash = NodeCrypto.createHash("sha256");
    this.inputHash?.update(
      data
        .replaceAll(TERMINAL_BRACKETED_PASTE_START, "")
        .replaceAll(TERMINAL_BRACKETED_PASTE_END, "")
        .replaceAll("\r", "\n"),
    );
    let from = 0;
    for (let i = 0; i <= data.length; i++) {
      if (i < data.length && data[i] !== "\r" && data[i] !== "\n") continue;
      if (i > from && this.partialLine !== "opaque") {
        const part = data.slice(from, i);
        if (this.pendingLines >= MAX_PENDING_DIGESTS || /[\x00-\x1f\x7f!^]/.test(part)) {
          this.partialLine = "opaque";
        } else {
          this.partialLine ??= NodeCrypto.createHash("sha256");
          this.partialLine.update(part);
        }
      }
      if (i < data.length && this.partialLine) {
        if (
          this.pendingLines === this.submissions.length &&
          this.pendingLines < MAX_PENDING_DIGESTS
        ) {
          this.submissions.push(
            this.partialLine === "opaque" ? null : this.partialLine.digest("hex"),
          );
        }
        this.pendingLines++;
        this.partialLine = undefined;
      }
      from = i + 1;
    }
    if (data.includes("\x03")) this.interrupted = true;
  }

  rerun(commandId: number, promptId: number) {
    const prompt = this.marks.at(-1);
    const original = this.marks.find((mark) => mark.id === commandId);
    if (
      !this.ready ||
      this.pending.length > 0 ||
      prompt?.id !== promptId ||
      !original?.command ||
      /[\x00-\x08\x0b-\x1f\x7f]|\[REDACTED\]/i.test(original.command + original.cwd)
    )
      return;
    const line =
      ": && (builtin cd -- " +
      quote(original.cwd) +
      " && builtin eval -- " +
      quote(original.command) +
      ")";
    if (Buffer.byteLength(line) > 16_384) return;
    return { line, original };
  }

  commitRerun(replay: { line: string; original: TerminalCommandMark }) {
    this.input(replay.line + "\r");
    this.replay = replay;
  }

  snapshot(length: number, trailingLength = 0) {
    const marks = this.marks.map((mark) => ({
      ...mark,
      offset: mark.offset - this.position - trailingLength,
    }));
    const first = marks.findIndex((mark) => mark.offset >= -length);
    return {
      commandClock: this.now(),
      commandMarks: marks.slice(first < 0 ? -1 : Math.max(0, first - 1)),
    };
  }

  append(length: number, frame?: string) {
    const mark = frame ? this.readMark(frame) : undefined;
    this.position += length;
    return mark;
  }

  private readMark(frame: string): TerminalCommandMark | undefined {
    const separator = frame.indexOf("\x1f");
    const cwd = frame.slice(2, separator);
    const data = frame.slice(separator + 1).replaceAll("\r\n", "\n");
    const start = frame.startsWith("C;");
    if (
      separator < 3 ||
      !cwd.startsWith("/") ||
      /[\x00-\x1f]/.test(cwd) ||
      (start ? !data.trim() : !/^P;/.test(frame) || !/^\d{1,3}$/.test(data))
    )
      return;
    const previous = this.marks.at(-1);
    const original = start && this.replay?.line === data ? this.replay.original : undefined;
    this.replay = undefined;
    const code = !start && previous?.command ? Number(data) : null;
    const mark: TerminalCommandMark = {
      id: ++this.nextId,
      offset: 0,
      at: this.now(),
      cwd: original?.cwd ?? cwd,
      command: start ? (original?.command ?? data) : null,
      exitCode: code,
      ...(code === 130 && this.interrupted ? { interrupted: true } : {}),
    };
    if (start && this.pendingLines > 0) {
      // One command can span several submitted lines. Only retire them together if the
      // shell accepted the entire batch verbatim (history recall can also be multiline).
      const wholeBatch =
        this.pendingLines > 1 &&
        !this.partialLine &&
        this.inputHash?.digest("hex") === NodeCrypto.hash("sha256", data + "\n");
      // A foreground program can consume lines without a command mark. Match the first
      // verbatim submission, stopping at edits/history recall that could mean the same command.
      let consumed = wholeBatch ? this.pendingLines : 1;
      if (!wholeBatch && this.pendingAtPrompt && this.pendingLines > 1) {
        const digest = NodeCrypto.hash("sha256", data);
        const match = this.submissions.findIndex((line) => line === null || line === digest);
        if (match > 0 && match <= this.pendingAtPrompt && this.submissions[match] === digest) {
          consumed = match + 1;
        }
      }
      this.submissions.splice(0, consumed);
      this.pendingLines -= consumed;
      this.inputHash = undefined;
    }
    this.pendingAtPrompt = !start && previous?.command ? this.pendingLines : 0;
    this.ready = !start && !this.partialLine && this.pendingLines === 0;
    this.interrupted = false;
    this.marks.push({ ...mark, offset: this.position });
    let size = 0;
    for (let i = this.marks.length - 1; i >= 0; i--) {
      const entry = this.marks[i]!;
      size += entry.cwd.length + (entry.command?.length ?? 0);
      if (size > 64 * 1024 || this.marks.length - i > MAX_MARKS) {
        this.marks.splice(0, i + 1);
        break;
      }
    }
    if (previous && code !== null && !mark.interrupted && mark.at - previous.at >= 30_000) {
      this.lastLongCommand = {
        startedAt: previous.at,
        id: mark.at + "-" + mark.id,
        succeeded: code === 0,
      };
    }
    return mark;
  }

  split(chunk: string, emit: (data: string, frame?: string) => void) {
    const data = this.pending + chunk;
    this.pending = "";
    let from = 0;
    while (from < data.length) {
      const start = data.indexOf(this.prefix, from);
      if (start === -1) {
        const escape = data.lastIndexOf("\x1b");
        if (escape >= from && this.prefix.startsWith(data.slice(escape))) {
          this.pending = data.slice(escape);
        }
        const rest = data.slice(from, data.length - this.pending.length);
        if (rest) emit(rest);
        return;
      }
      if (start > from) emit(data.slice(from, start));
      const end = data.indexOf("\x07", start + this.prefix.length);
      if (end === -1 && data.length - start < MAX_FRAME) {
        this.pending = data.slice(start);
        return;
      }
      if (end === -1 || end - start > MAX_FRAME) {
        emit(data.slice(start));
        return;
      }
      emit("", data.slice(start + this.prefix.length, end));
      from = end + 1;
    }
  }
}
