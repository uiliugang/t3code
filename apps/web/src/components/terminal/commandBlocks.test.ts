import { describe, expect, it } from "vite-plus/test";
import {
  applyTerminalAttachStreamEvent,
  combineTerminalSessionState,
  EMPTY_TERMINAL_BUFFER_STATE,
} from "@t3tools/client-runtime/state/terminal";
import {
  commandExcerpt,
  commandExcerptSource,
  terminalBlocks,
  type CommandBlock,
} from "./commandBlocks";

const block: CommandBlock = {
  id: 2,
  command: "API_TOKEN=DEMO_12 sh check.sh",
  cwd: "/tmp/a",
  startedAt: 100,
  duration: 50,
  running: false,
  interrupted: false,
  exitCode: 7,
  partial: false,
  output: "Authorization: Bearer DEMO_34\npassword=DEMO_56\nsrc/main.ts:12:4: error E12\n",
};

describe("terminal command blocks", () => {
  it("redacts before selection, including credentials outside a selected value's line", () => {
    const source = commandExcerptSource({
      ...block,
      cwd: "/tmp/secrets/DEMO_1/test",
      command:
        block.command +
        " --password 'DEMO_2 spaces' --api-key=DEMO_3 --user alice:DEMO_6 -u bob:DEMO_7 AUTH_TOKEN=pre,DEMO_8",
      output:
        block.output +
        "https://name:DEMO_4@example.org\n-----BEGIN PRIVATE KEY-----\nDEMO_5\n-----END PRIVATE KEY-----\n" +
        "password='DEMO_9\nDEMO_10'\ncurl --user \"alice:\nDEMO_11\"\nerror E13\n",
    });
    const text = commandExcerpt(source);
    expect(text).toContain("API_TOKEN=[REDACTED]");
    expect(text).toContain("src/main.ts:12:4: error E12");
    expect(text).toContain("Exit code: 7");
    expect(JSON.stringify(source)).not.toContain("DEMO_");
    expect(commandExcerpt(source, 2, 2)).toContain("password=[REDACTED]");
    expect(commandExcerpt(source, 2, 2)).not.toContain("E12");
    expect(source.lines.slice(4, 7)).toEqual(["[REDACTED]", "[REDACTED]", "[REDACTED]"]);
    expect(commandExcerpt(source, 12, 12)).toContain("lines 12–12 of 12, omitted 11 before");
    expect(commandExcerpt(source, 12, 12)).toContain("> error E13");
  });

  it("reports the exact retained ranges without leaking outside lines or hidden history", () => {
    const numbered = Array.from({ length: 240 }, (_, index) => "line " + (index + 1));
    const text = commandExcerpt(commandExcerptSource({ ...block, output: numbered.join("\n") }));
    expect(text).toContain("161–240 of 240, omitted 160 before");
    expect(text).not.toContain("line 160\n");
    expect(text).toContain("line 161\n");
    const line = commandExcerptSource({ ...block, output: "a".repeat(1000) + "b".repeat(8000) });
    expect(commandExcerpt(line)).toContain("characters 1001–9000 of 9000");
    expect(commandExcerpt(line)).not.toContain("aaaa");
    expect(commandExcerpt(line, 1, 1, 200)).toContain("characters 1–200 of 9000");
    expect(commandExcerpt(commandExcerptSource({ ...block, output: "" }))).toContain("No output");
    expect(
      commandExcerpt(commandExcerptSource({ ...block, command: "false", exitCode: 1, output: "" })),
    ).toBe("Command: false\nDirectory: /tmp/a\nExit code: 1\nNo output");
    const partial = commandExcerpt(
      commandExcerptSource({
        ...block,
        output: "DEMO_67\nDEMO_68\n-----END PRIVATE KEY-----\nerror",
        partial: true,
      }),
    );
    expect(partial).toContain("total unknown, available lines 1–4 of 4");
    expect(partial).not.toContain("DEMO_");
    expect(partial).toContain("error");
  });

  it("uses only the command's own contiguous boundaries across attach, duplicate deltas and exit", () => {
    const target = { threadId: "t1", terminalId: "term-1" };
    const start = { id: 1, offset: 0, at: 100, command: "sh check.sh", cwd: "/a", exitCode: null };
    const prompt = { ...start, command: null, id: 2, at: 120, cwd: "/b", exitCode: 7 };
    const initial = applyTerminalAttachStreamEvent(EMPTY_TERMINAL_BUFFER_STATE, {
      type: "snapshot",
      snapshot: {
        ...target,
        pid: 12,
        status: "running",
        worktreePath: null,
        cwd: "/b",
        label: "T1",
        updatedAt: "",
        exitCode: null,
        exitSignal: null,
        history: "OUTSIDE\r\nsh check.sh\r\n",
        sessionGeneration: "gen",
      },
    });
    const output = {
      ...target,
      type: "output",
      sequence: 1,
      data: "\x1b[31mE12\x1b[0m\r\n",
      commandMark: start,
    } as const;
    const running = applyTerminalAttachStreamEvent(initial, output);
    const blocks = (buffer: typeof initial) =>
      terminalBlocks(combineTerminalSessionState(null, buffer), 1);
    expect(blocks(running)[0]).toMatchObject({ running: true, exitCode: null, output: "E12\n" });
    const finished = applyTerminalAttachStreamEvent(
      applyTerminalAttachStreamEvent(running, output),
      {
        ...output,
        sequence: 2,
        data: "OUTSIDE",
        commandMark: prompt,
      },
    );
    expect(blocks(finished)).toMatchObject([
      { cwd: "/a", exitCode: 7, output: "E12\n", duration: 20 },
    ]);
    expect(terminalBlocks(combineTerminalSessionState(null, finished), 110)).toEqual([]);
    const reconnected = applyTerminalAttachStreamEvent(
      { ...running, sessionGeneration: "gen" },
      {
        type: "snapshot",
        snapshot: {
          ...target,
          pid: 12,
          cwd: "/b",
          worktreePath: null,
          status: "running",
          label: "T1",
          updatedAt: "",
          history: "OUTSIDE",
          incremental: true,
          sessionGeneration: "gen",
          sequence: 2,
          exitCode: null,
          exitSignal: null,
          commandMarks: [
            { ...start, offset: -output.data.length - 7 },
            { ...prompt, offset: -7 },
          ],
        },
      },
    );
    expect(blocks(reconnected)).toEqual(blocks(finished));
    const lost = applyTerminalAttachStreamEvent(running, {
      ...target,
      type: "exited",
      exitCode: 0,
      exitSignal: null,
    });
    expect(blocks(lost)[0]).toMatchObject({ running: false, exitCode: null, duration: null });
    expect(
      blocks(applyTerminalAttachStreamEvent(finished, { ...target, type: "cleared" })),
    ).toEqual([]);
  });

  it("keeps completed and unknown blocks when a stale incremental snapshot replays", () => {
    const target = { threadId: "t1", terminalId: "term-1" };
    const snapshot = {
      ...target,
      pid: 12,
      status: "running" as const,
      worktreePath: null,
      cwd: "/a",
      label: "T1",
      updatedAt: "",
      exitCode: null,
      exitSignal: null,
      history: "",
      sessionGeneration: "gen",
      sequence: 1,
    };
    let buffer = applyTerminalAttachStreamEvent(EMPTY_TERMINAL_BUFFER_STATE, {
      type: "snapshot",
      snapshot,
    });
    const start = { id: 1, offset: 0, at: 100, command: "sh check.sh", cwd: "/a", exitCode: null };
    const prompt = { ...start, command: null, id: 2, at: 120, exitCode: 0 };
    buffer = applyTerminalAttachStreamEvent(buffer, {
      ...target,
      type: "output",
      sequence: 2,
      data: "",
      commandMark: start,
    });
    buffer = applyTerminalAttachStreamEvent(buffer, {
      ...target,
      type: "output",
      sequence: 3,
      data: "DONE\r\n",
    });
    buffer = applyTerminalAttachStreamEvent(buffer, {
      ...target,
      type: "output",
      sequence: 4,
      data: "",
      commandMark: prompt,
    });
    const finished = terminalBlocks(combineTerminalSessionState(null, buffer), 1);
    expect(finished).toMatchObject([
      { command: "sh check.sh", exitCode: 0, running: false, duration: 20, output: "DONE\n" },
    ]);
    const stale = applyTerminalAttachStreamEvent(buffer, {
      type: "snapshot",
      snapshot: {
        ...snapshot,
        incremental: true,
        sequence: 3,
        status: "running",
        commandMarks: [start],
      },
    });
    expect(stale.lastSequence).toBe(4);
    expect(terminalBlocks(combineTerminalSessionState(null, stale), 1)).toEqual(finished);
  });
});
