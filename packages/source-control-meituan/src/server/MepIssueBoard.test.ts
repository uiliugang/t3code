import { describe, expect, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";
import * as TestHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as Board from "./MepIssueBoard.ts";
import * as Tracker from "./MepIssueTracker.ts";

const source = { provider: "meituan" as const, scope: "1031008", host: "mep.sankuai.com" };
const row = {
  projectId: { value: "1031008", displayValue: "Test space" },
  id: { value: "1", displayValue: "1" },
  name: { value: "Title", displayValue: "Title" },
  type: { value: "REQUIREMENT", displayValue: "需求" },
  state: { value: "开发中", displayValue: "开发中", extra: { category: "DOING" } },
};
const requiredOutput =
  "本次创建的必填字段清单：\n────────\n  • 标题：未填\n  • 优先级：未填\n  • 技术主R：未填\n────────\n";

describe("MEP issue board", () => {
  it.effect("reads ONES issues by space and resolves a transition name to its native ID", () =>
    Effect.gen(function* () {
      const writes: ReadonlyArray<string>[] = [];
      const tracker = yield* Tracker.make.pipe(
        Effect.provide(
          TestHost.layer({
            process: {
              run: ({ args }) => {
                if (args[0] === "workitem-update") writes.push(args);
                return Effect.succeed(
                  TestHost.processOutput(
                    JSON.stringify(
                      args[0] === "field-opt"
                        ? [{ value: 20, displayValue: "完成", extra: { category: "DONE" } }]
                        : {
                            ...row,
                            ...(writes.length
                              ? { state: { value: 20, displayValue: "完成" } }
                              : {}),
                            description: { value: null, displayValue: "<p>正文</p>" },
                          },
                    ),
                  ),
                );
              },
            },
          }),
        ),
      );
      const target = { cwd: "/repo", host: source.host, scope: source.scope, key: "1" };
      const detail = yield* tracker.getIssue(target);
      expect(detail).toMatchObject({
        key: "1",
        body: "<p>正文</p>",
        bodyFormat: "html",
        state: { category: "open", name: "开发中" },
      });
      yield* Effect.flip(tracker.setState({ ...target, state: "不存在" }));
      expect(writes).toHaveLength(0);
      yield* tracker.setState({ ...target, state: "完成" });
      expect(writes).toHaveLength(1);
      expect(writes[0]).toContain("state=20");
    }),
  );
  it("extracts structured payloads and creatable subtypes from workitem-create output", () => {
    expect(Board.mepIssueJson('Progress\n[\n{"id":1}\n]\n')).toBe('[\n{"id":1}\n]');
    expect(
      Board.mepIssueJson(
        '\u001b[?25l⠋ 正在查询...\r\u001b[2K\u001b[?25h[INFO] ready\n[1] 正在拉取列表...\n[\n{"id":1,"title":"[tag] \\"ok\\""}\n]\n发现新版本 1.0.60\n',
      ),
    ).toBe('[\n{"id":1,"title":"[tag] \\"ok\\""}\n]');
    expect(Board.mepIssueJson("[INFO] ready\n未找到匹配的工作项\n[TIP] 发现新版本\n")).toBe("");
    expect(Board.mepIssueJson("No payload")).toBe("");
    expect(
      Board.mepSubtypeOptions(
        "📂 请选择子类型：\n\n   1. 产品需求\n   2. 技术需求 [默认]\n\n请输入编号或值: \n",
      ),
    ).toEqual([
      { value: "技术需求", label: "技术需求" },
      { value: "产品需求", label: "产品需求" },
    ]);
    expect(Board.mepSubtypeOptions("  工作项类型: 任务\n  自动选择子类型: 任务\n")).toEqual([
      { value: "任务", label: "任务" },
    ]);
    expect(Board.mepSubtypeOptions("invalid (value: 1)")).toEqual([]);
    expect(Board.mepRequiredFields(requiredOutput)).toEqual(["标题", "优先级", "技术主R"]);
    expect(Board.mepRequiredFields("Permission denied")).toEqual([]);
  });
  it.effect(
    "uses workitem-create probes for creatable subtypes and subtype-specific required fields",
    () =>
      Effect.gen(function* () {
        const calls: ReadonlyArray<string>[] = [];
        const board = yield* Board.make.pipe(
          Effect.provide(
            TestHost.layer({
              process: {
                run: (input) => {
                  calls.push(input.args);
                  if (input.args[0] === "workitem-create") {
                    expect(input.args.slice(-3)).toEqual(["--title", "", "--yes"]);
                    if (!input.args.includes("--subtype")) {
                      return Effect.succeed(
                        TestHost.processOutput(
                          "📂 请选择子类型：\n\n   1. 产品需求\n   2. 技术需求 [默认]\n\n请输入编号或值: \n",
                        ),
                      );
                    }
                    return Effect.succeed({
                      ...TestHost.processOutput(
                        `  子类型: 技术需求 (ID: 267596)\n${requiredOutput}`,
                      ),
                      exitCode: ChildProcessSpawner.ExitCode(1),
                      stderr: "错误：字段配置中未包含标题字段，且未通过 --title 传入标题",
                    });
                  }
                  return Effect.succeed(
                    TestHost.processOutput(
                      input.args[0] === "field-opt"
                        ? '[{"value":"me","displayValue":"Me"}]'
                        : JSON.stringify({
                            fields: [
                              {
                                id: 1,
                                name: "优先级",
                                variable: "priority",
                                type: "component_priority",
                                required: false,
                                multiple: false,
                                canEdit: true,
                                scopes: ["REQUIREMENT"],
                                possibleValues: [{ value: 2, displayValue: "中" }],
                              },
                              {
                                id: 2,
                                name: "技术主R",
                                variable: "customField25045",
                                type: "component_container_user",
                                required: true,
                                multiple: true,
                                canEdit: true,
                                scopes: ["REQUIREMENT"],
                                possibleValues: null,
                              },
                              {
                                id: 3,
                                name: "Unrelated",
                                variable: "customField1",
                                type: "text",
                                required: true,
                                multiple: false,
                                canEdit: true,
                                scopes: ["REQUIREMENT"],
                                possibleValues: null,
                              },
                            ],
                          }),
                    ),
                  );
                },
              },
            }),
          ),
        );
        const input = {
          cwd: "/repo",
          source,
          projectId: ProjectId.make("p"),
          provider: "meituan" as const,
          type: "REQUIREMENT" as const,
          subtype: "",
        };
        const base = yield* board.metadata(input);
        expect(base).toEqual({
          subtypes: [
            { value: "技术需求", label: "技术需求" },
            { value: "产品需求", label: "产品需求" },
          ],
          fields: [],
        });
        expect(calls.filter((args) => args[0] === "workitem-create")).toHaveLength(1);
        expect(calls.some((args) => args.includes("--subtype"))).toBe(false);
        const metadata = yield* board.metadata({ ...input, subtype: "技术需求" });
        expect(metadata.fields.map((field) => field.variable)).toEqual([
          "priority",
          "customField25045",
        ]);
        expect(metadata.fields.every((field) => field.required)).toBe(true);
        const fieldOptCall = calls.find((args) => args[0] === "field-opt");
        expect(fieldOptCall).toContain("--field-id");
        expect(
          fieldOptCall?.slice(
            fieldOptCall.indexOf("--subtype-id"),
            fieldOptCall.indexOf("--subtype-id") + 2,
          ),
        ).toEqual(["--subtype-id", "267596"]);
        expect(calls.filter((args) => args[0] === "workitem-create")).toHaveLength(2);
        // Searching people reuses cached subtypes, required-field probe, and container fields.
        yield* board.metadata({ ...input, subtype: "技术需求", query: "alice" });
        expect(calls.filter((args) => args[0] === "workitem-create")).toHaveLength(2);
        expect(calls.filter((args) => args[0] === "container-fields")).toHaveLength(1);
        expect(calls.filter((args) => args[0] === "field-opt")).toHaveLength(2);
        // Different working directories must not share cached metadata or option entries.
        yield* board.metadata({
          ...input,
          cwd: "/other-repo",
          subtype: "技术需求",
          query: "alice",
        });
        expect(calls.filter((args) => args[0] === "workitem-create")).toHaveLength(4);
        expect(calls.filter((args) => args[0] === "container-fields")).toHaveLength(2);
        expect(calls.filter((args) => args[0] === "field-opt")).toHaveLength(3);
      }),
  );
  it.effect(
    "handles single auto-selected subtypes, empty subtype lists, and missing-subtype probes",
    () =>
      Effect.gen(function* () {
        const board = yield* Board.make.pipe(
          Effect.provide(
            TestHost.layer({
              process: {
                run: (input) => {
                  const type = input.args[input.args.indexOf("--type") + 1];
                  if (type === "DEVTASK") {
                    return Effect.succeed({
                      ...TestHost.processOutput("  工作项类型: 任务\n  自动选择子类型: 任务\n"),
                      exitCode: ChildProcessSpawner.ExitCode(1),
                      stderr: "错误：字段配置中未包含标题字段，且未通过 --title 传入标题",
                    });
                  }
                  if (type === "DEFECT") {
                    return Effect.succeed({
                      ...TestHost.processOutput(""),
                      exitCode: ChildProcessSpawner.ExitCode(1),
                      stderr: "空间 1031008 下没有可用的 缺陷 子类型",
                    });
                  }
                  if (input.args.includes("--subtype")) {
                    return Effect.succeed(
                      TestHost.processOutput('⚠️  未找到子类型 "旧子类型"，请手动选择\n'),
                    );
                  }
                  return Effect.succeed(
                    TestHost.processOutput(
                      "📂 请选择子类型：\n\n   1. 旧子类型\n\n请输入编号或值: \n",
                    ),
                  );
                },
              },
            }),
          ),
        );
        const base = {
          cwd: "/repo",
          source,
          projectId: ProjectId.make("p"),
          provider: "meituan" as const,
          subtype: "",
        };
        expect(yield* board.metadata({ ...base, type: "DEVTASK" })).toEqual({
          subtypes: [{ value: "任务", label: "任务" }],
          fields: [],
        });
        expect(yield* board.metadata({ ...base, type: "DEFECT" })).toEqual({
          subtypes: [],
          fields: [],
        });
        const missing = yield* board
          .metadata({ ...base, type: "REQUIREMENT", subtype: "旧子类型" })
          .pipe(Effect.flip);
        expect(missing).toMatchObject({
          reason: "validation",
          fields: [{ variable: "subtypeId", message: "Select a work item subtype." }],
        });
      }),
  );
  it.effect(
    "rejects missing subtypes even after single-subtype fallback and on create, and disambiguates digit-prefixed, numeric, or substring-colliding names across cache expiry",
    () =>
      Effect.gen(function* () {
        const createArgs: ReadonlyArray<string>[] = [];
        let failFilterOptions = false;
        const board = yield* Board.make.pipe(
          Effect.provide(
            TestHost.layer({
              process: {
                run: (input) => {
                  if (input.args[0] === "filter-options") {
                    if (failFilterOptions) {
                      return Effect.succeed({
                        ...TestHost.processOutput(""),
                        exitCode: ChildProcessSpawner.ExitCode(1),
                        stderr: "[越权防护] 403\n",
                      });
                    }
                    return Effect.succeed(
                      TestHost.processOutput(
                        [
                          "    1. 2B需求 (value: 999001)",
                          "    2. 2B需求 (value: 999002)",
                          "    3. 线下Bug (value: 266391)",
                          "    4. 123 (value: 999)",
                        ].join("\n"),
                      ),
                    );
                  }
                  if (input.args[0] === "container-fields") {
                    return Effect.succeed(
                      TestHost.processOutput(
                        JSON.stringify({
                          fields: [
                            {
                              id: 1,
                              name: "优先级",
                              variable: "priority",
                              type: "component_priority",
                              required: true,
                              multiple: false,
                              canEdit: true,
                              scopes: ["REQUIREMENT", "DEFECT"],
                              possibleValues: [{ value: 2, displayValue: "中" }],
                            },
                          ],
                        }),
                      ),
                    );
                  }
                  if (input.args[0] === "workitem-detail") {
                    return Effect.succeed(TestHost.processOutput(JSON.stringify(row)));
                  }
                  const type = input.args[input.args.indexOf("--type") + 1];
                  const subtypeIdx = input.args.indexOf("--subtype");
                  const subtypeArg = subtypeIdx >= 0 ? input.args[subtypeIdx + 1] : undefined;
                  const title = input.args[input.args.indexOf("--title") + 1];
                  if (title) {
                    createArgs.push(input.args);
                    if (subtypeArg === "999999") {
                      return Effect.succeed(
                        TestHost.processOutput('⚠️  未找到子类型 "999999"，请手动选择\n'),
                      );
                    }
                    return Effect.succeed(TestHost.processOutput("工作项 ID： 42\n"));
                  }
                  if (!subtypeArg) {
                    if (type === "DEVTASK") {
                      return Effect.succeed({
                        ...TestHost.processOutput("  自动选择子类型: 旧任务\n"),
                        exitCode: ChildProcessSpawner.ExitCode(1),
                        stderr: "错误：字段配置中未包含标题字段，且未通过 --title 传入标题",
                      });
                    }
                    if (type === "DEFECT") {
                      return Effect.succeed(
                        TestHost.processOutput(
                          "📂 请选择子类型：\n\n   1. 线下Bug（版本化）\n   2. 线下Bug\n\n请输入编号或值: \n",
                        ),
                      );
                    }
                    return Effect.succeed(
                      TestHost.processOutput(
                        "📂 请选择子类型：\n\n   1. 2B需求\n   2. 123\n\n请输入编号或值: \n",
                      ),
                    );
                  }
                  if (type === "DEVTASK" && subtypeArg === "旧任务") {
                    // Single-subtype fallback prints required fields even after missing-subtype warning.
                    return Effect.succeed({
                      ...TestHost.processOutput(
                        `⚠️  未找到子类型 "旧任务"，请手动选择\n  自动选择子类型: 任务\n${requiredOutput}`,
                      ),
                      exitCode: ChildProcessSpawner.ExitCode(1),
                      stderr: "错误：字段配置中未包含标题字段，且未通过 --title 传入标题",
                    });
                  }
                  if (subtypeArg === "不存在") {
                    return Effect.succeed(
                      TestHost.processOutput('⚠️  未找到子类型 "不存在"，请手动选择\n'),
                    );
                  }
                  if (type === "REQUIREMENT" && subtypeArg === "123") {
                    // Another subtype owns ID 123 while label "123" has ID 999.
                    return Effect.succeed({
                      ...TestHost.processOutput(
                        "  子类型: 其他 (ID: 123)\n本次创建的必填字段清单：\n────────\n  • 标题：未填\n  • 优先级：未填\n────────\n",
                      ),
                      exitCode: ChildProcessSpawner.ExitCode(1),
                      stderr: "错误：字段配置中未包含标题字段，且未通过 --title 传入标题",
                    });
                  }
                  if (type === "REQUIREMENT" && subtypeArg === "999") {
                    return Effect.succeed({
                      ...TestHost.processOutput(
                        "  子类型: 123 (ID: 999)\n本次创建的必填字段清单：\n────────\n  • 标题：未填\n  • 优先级：未填\n────────\n",
                      ),
                      exitCode: ChildProcessSpawner.ExitCode(1),
                      stderr: "错误：字段配置中未包含标题字段，且未通过 --title 传入标题",
                    });
                  }
                  if (type === "REQUIREMENT" && subtypeArg === "999001") {
                    return Effect.succeed(
                      TestHost.processOutput('⚠️  未找到子类型 "999001"，请手动选择\n'),
                    );
                  }
                  if (type === "REQUIREMENT" && subtypeArg === "999002") {
                    return Effect.succeed({
                      ...TestHost.processOutput(
                        "  子类型: 2B需求 (ID: 999002)\n本次创建的必填字段清单：\n────────\n  • 标题：未填\n  • 优先级：未填\n────────\n",
                      ),
                      exitCode: ChildProcessSpawner.ExitCode(1),
                      stderr: "错误：字段配置中未包含标题字段，且未通过 --title 传入标题",
                    });
                  }
                  if (type === "DEFECT" && subtypeArg === "线下Bug") {
                    // Simulates ones2 substring match hitting an earlier longer subtype name.
                    return Effect.succeed({
                      ...TestHost.processOutput(
                        "  子类型: 线下Bug（版本化） (ID: 268838)\n本次创建的必填字段清单：\n────────\n  • 标题：未填\n  • 优先级：未填\n────────\n",
                      ),
                      exitCode: ChildProcessSpawner.ExitCode(1),
                      stderr: "错误：字段配置中未包含标题字段，且未通过 --title 传入标题",
                    });
                  }
                  if (type === "DEFECT" && subtypeArg === "266391") {
                    return Effect.succeed({
                      ...TestHost.processOutput(
                        "  子类型: 线下Bug (ID: 266391)\n本次创建的必填字段清单：\n────────\n  • 标题：未填\n  • 优先级：未填\n────────\n",
                      ),
                      exitCode: ChildProcessSpawner.ExitCode(1),
                      stderr: "错误：字段配置中未包含标题字段，且未通过 --title 传入标题",
                    });
                  }
                  return Effect.succeed(TestHost.processOutput(""));
                },
              },
            }),
          ),
        );
        const base = {
          cwd: "/repo",
          source,
          projectId: ProjectId.make("p"),
          provider: "meituan" as const,
        };
        const fallbackRejected = yield* board
          .metadata({ ...base, type: "DEVTASK", subtype: "旧任务" })
          .pipe(Effect.flip);
        expect(fallbackRejected).toMatchObject({
          reason: "validation",
          fields: [{ variable: "subtypeId", message: "Select a work item subtype." }],
        });

        // Stale label on single-subtype type must be rejected before invoking a write.
        const staleCreateRejected = yield* board
          .create({
            ...base,
            type: "DEVTASK",
            subtype: "旧任务",
            title: "Stale subtype",
            body: "",
            assignees: [],
            fields: {},
          })
          .pipe(Effect.flip);
        expect(staleCreateRejected).toMatchObject({
          reason: "validation",
          fields: [{ variable: "subtypeId", message: "Select a work item subtype." }],
        });
        expect(createArgs).toHaveLength(0);

        const digitPrefixed = yield* board.metadata({
          ...base,
          type: "REQUIREMENT",
          subtype: "2B需求",
        });
        expect(digitPrefixed.fields.map((field) => field.variable)).toEqual(["priority"]);
        yield* board.create({
          ...base,
          type: "REQUIREMENT",
          subtype: "2B需求",
          title: "Digit subtype",
          body: "",
          assignees: [],
          fields: {},
        });
        expect(createArgs[0]).toContain("999002");

        // Purely numeric subtype label "123" disambiguates to ID 999 instead of colliding with ID 123.
        const numericLabel = yield* board.metadata({
          ...base,
          type: "REQUIREMENT",
          subtype: "123",
        });
        expect(numericLabel.fields.map((field) => field.variable)).toEqual(["priority"]);

        // Cold-cache and expired-cache creates still resolve verified numeric IDs before writing.
        yield* TestClock.adjust("6 minutes");
        yield* board.create({
          ...base,
          type: "DEFECT",
          subtype: "线下Bug",
          title: "Cold cache short subtype",
          body: "",
          assignees: [],
          fields: {},
        });
        expect(createArgs[1]).toContain("266391");

        yield* board.create({
          ...base,
          type: "REQUIREMENT",
          subtype: "123",
          title: "Expired cache numeric label",
          body: "",
          assignees: [],
          fields: {},
        });
        expect(createArgs[2]).toContain("999");

        const invalidLabelCreate = yield* board
          .create({
            ...base,
            type: "REQUIREMENT",
            subtype: "不存在",
            title: "Invalid subtype label",
            body: "",
            assignees: [],
            fields: {},
          })
          .pipe(Effect.flip);
        expect(invalidLabelCreate).toMatchObject({
          reason: "validation",
          fields: [{ variable: "subtypeId", message: "Select a work item subtype." }],
        });
        expect(createArgs).toHaveLength(3);

        const invalidIdCreate = yield* board
          .create({
            ...base,
            type: "REQUIREMENT",
            subtype: "999999",
            title: "Invalid subtype id",
            body: "",
            assignees: [],
            fields: {},
          })
          .pipe(Effect.flip);
        expect(invalidIdCreate).toMatchObject({
          reason: "validation",
          fields: [{ variable: "subtypeId", message: "Select a work item subtype." }],
        });

        // Lookup failures in filter-options must remain unavailable, not turn into validation.
        failFilterOptions = true;
        yield* TestClock.adjust("6 minutes");
        const lookupFailed = yield* board
          .metadata({ ...base, type: "DEFECT", subtype: "线下Bug" })
          .pipe(Effect.flip);
        expect(lookupFailed.reason).toBe("unavailable");
      }),
  );
  it.effect(
    "retries transient metadata probe failures once and stops immediately on permanent failures with redacted cause",
    () =>
      Effect.gen(function* () {
        let subtypeAttempts = 0;
        let requiredAttempts = 0;
        let subtypePermanentAttempts = 0;
        let requiredPermanentAttempts = 0;
        const board = yield* Board.make.pipe(
          Effect.provide(
            TestHost.layer({
              process: {
                run: (input) => {
                  if (input.args[0] === "container-fields") {
                    return Effect.succeed(
                      TestHost.processOutput(
                        JSON.stringify({
                          fields: [
                            {
                              id: 1,
                              name: "优先级",
                              variable: "priority",
                              type: "component_priority",
                              required: true,
                              multiple: false,
                              canEdit: true,
                              scopes: ["REQUIREMENT", "DEFECT"],
                              possibleValues: [{ value: 2, displayValue: "中" }],
                            },
                          ],
                        }),
                      ),
                    );
                  }
                  const type = input.args[input.args.indexOf("--type") + 1];
                  const subtypeIdx = input.args.indexOf("--subtype");
                  const subtypeArg = subtypeIdx >= 0 ? input.args[subtypeIdx + 1] : undefined;
                  if (type === "DEVTASK") {
                    subtypePermanentAttempts++;
                    return Effect.succeed({
                      ...TestHost.processOutput(""),
                      exitCode: ChildProcessSpawner.ExitCode(1),
                      stderr:
                        "[越权防护] 无权访问\nAuthorization: Bearer secret-sub-jwt\nCookie: a=1; session=secret-sub-cookie\n",
                    });
                  }
                  if (!subtypeArg) {
                    subtypeAttempts++;
                    if (subtypeAttempts === 1) {
                      return Effect.succeed({
                        ...TestHost.processOutput(""),
                        exitCode: ChildProcessSpawner.ExitCode(1),
                        stderr: "网络请求失败，请检查网络连接\n",
                      });
                    }
                    return Effect.succeed(
                      TestHost.processOutput(
                        "📂 请选择子类型：\n\n   1. 技术需求\n   2. 受限需求\n\n请输入编号或值: \n",
                      ),
                    );
                  }
                  if (subtypeArg === "受限需求") {
                    requiredPermanentAttempts++;
                    return Effect.succeed({
                      ...TestHost.processOutput(""),
                      exitCode: ChildProcessSpawner.ExitCode(1),
                      stderr: "[越权防护] 无权访问 cookie=secret-req\n",
                    });
                  }
                  requiredAttempts++;
                  if (requiredAttempts === 1) {
                    return Effect.succeed({
                      ...TestHost.processOutput(""),
                      exitCode: ChildProcessSpawner.ExitCode(1),
                      stderr: "ETIMEDOUT\n",
                    });
                  }
                  return Effect.succeed({
                    ...TestHost.processOutput(
                      "  子类型: 技术需求 (ID: 266386)\n本次创建的必填字段清单：\n────────\n  • 标题：未填\n  • 优先级：未填\n────────\n",
                    ),
                    exitCode: ChildProcessSpawner.ExitCode(1),
                    stderr: "错误：字段配置中未包含标题字段，且未通过 --title 传入标题",
                  });
                },
              },
            }),
          ),
        );
        const base = {
          cwd: "/repo",
          source,
          projectId: ProjectId.make("p"),
          provider: "meituan" as const,
        };

        const recovered = yield* board.metadata({
          ...base,
          type: "REQUIREMENT",
          subtype: "技术需求",
        });
        expect(recovered.fields.map((field) => field.variable)).toEqual(["priority"]);
        expect(subtypeAttempts).toBe(2);
        expect(requiredAttempts).toBe(2);

        const permanentSubtype = yield* board
          .metadata({ ...base, type: "DEVTASK", subtype: "" })
          .pipe(Effect.flip);
        expect(permanentSubtype.reason).toBe("unavailable");
        expect(subtypePermanentAttempts).toBe(1);
        expect(permanentSubtype.cause).toBeInstanceOf(Error);
        expect((permanentSubtype.cause as Error).message).toContain("ones2 exited with code 1");
        expect((permanentSubtype.cause as Error).message).not.toContain("secret-sub-jwt");
        expect((permanentSubtype.cause as Error).message).not.toContain("secret-sub-cookie");

        const permanentRequired = yield* board
          .metadata({ ...base, type: "REQUIREMENT", subtype: "受限需求" })
          .pipe(Effect.flip);
        expect(permanentRequired.reason).toBe("unavailable");
        expect(requiredPermanentAttempts).toBe(1);
        expect(permanentRequired.cause).toBeInstanceOf(Error);
        expect((permanentRequired.cause as Error).message).toContain("ones2 exited with code 1");
        expect((permanentRequired.cause as Error).message).not.toContain("secret-req");
      }),
  );
  it.effect(
    "queries team members without an implicit current-user filter and keeps unknown states",
    () =>
      Effect.gen(function* () {
        const calls: ReadonlyArray<string>[] = [];
        const board = yield* Board.make.pipe(
          Effect.provide(
            TestHost.layer({
              process: {
                run: (input) => {
                  calls.push(input.args);
                  if (input.args.at(-1)?.includes('"IS_NULL"'))
                    return Effect.succeed(
                      TestHost.processOutput(
                        "[INFO] 已加载 1 个筛选条件（--cond）\n\u001b[33m未找到匹配的工作项\u001b[0m\n[TIP] 发现新版本 1.0.60\n",
                      ),
                    );
                  return Effect.succeed(
                    TestHost.processOutput(
                      JSON.stringify([
                        ...(input.args.includes("full-page")
                          ? Array.from({ length: 18 }, () => row)
                          : []),
                        row,
                        {
                          ...row,
                          id: { value: "2", displayValue: "2" },
                          state: { ...row.state, extra: { category: "FUTURE" } },
                        },
                      ]),
                    ),
                  );
                },
              },
            }),
          ),
        );
        const result = yield* board.search({
          cwd: "/repo",
          source,
          assignee: "teammate",
          query: "",
          page: 2,
        });
        expect(calls[0]).toContain("space-filter");
        expect(calls[0]?.slice(calls[0].indexOf("--page"), calls[0].indexOf("--json"))).toEqual([
          "--page",
          "2",
          "--page-size",
          "20",
        ]);
        expect(calls[0]).not.toContain("workitem-workbench");
        expect(calls[0]?.at(-1)).toContain('"valueList":["teammate"]');
        expect(result.issues.map((issue) => issue.stateCategory)).toEqual(["doing", "other"]);
        expect(result.hasMore).toBe(false);
        yield* board.search({ cwd: "/repo", source, assignee: "all", query: "", page: 1 });
        expect(calls[1]).not.toContain("--cond");
        expect(
          yield* board.search({ cwd: "/repo", source, assignee: "unassigned", query: "", page: 1 }),
        ).toEqual({ issues: [], hasMore: false });
        expect(
          (yield* board.search({
            cwd: "/repo",
            source,
            assignee: "all",
            query: "full-page",
            page: 1,
          })).hasMore,
        ).toBe(true);
      }),
  );
  it.effect("verifies state changes using the state value rather than its display label", () =>
    Effect.gen(function* () {
      let state = "TODO";
      const board = yield* Board.make.pipe(
        Effect.provide(
          TestHost.layer({
            process: {
              run: (input) => {
                if (input.args[0] === "workitem-update") state = "DOING";
                return Effect.succeed(
                  TestHost.processOutput(
                    input.args[0] === "workitem-detail"
                      ? JSON.stringify({ ...row, state: { value: state, displayValue: "开发中" } })
                      : input.args[0] === "field-opt"
                        ? '[{"value":"DOING","displayValue":"开发中"}]'
                        : "Success",
                  ),
                );
              },
            },
          }),
        ),
      );
      yield* board.setState({ cwd: "/repo", source, id: "1", state: "DOING" });
      expect(state).toBe("DOING");
    }),
  );
  it.effect(
    "refuses stale transitions before invoking a write and never retries ambiguous creation",
    () =>
      Effect.gen(function* () {
        const calls: ReadonlyArray<string>[] = [];
        let rejectCreation = false;
        const board = yield* Board.make.pipe(
          Effect.provide(
            TestHost.layer({
              process: {
                run: (input) => {
                  calls.push(input.args);
                  if (rejectCreation && input.args[0] === "workitem-create")
                    return Effect.succeed({
                      ...TestHost.processOutput(""),
                      exitCode: ChildProcessSpawner.ExitCode(1),
                      stderr:
                        "❌ 发现 1 个字段问题，无法创建工作项：\n • 【缺失必填】「技术主R」未提供值",
                    });
                  return Effect.succeed(
                    TestHost.processOutput(
                      input.args[0] === "workitem-detail"
                        ? JSON.stringify(row)
                        : input.args[0] === "field-opt"
                          ? "[]"
                          : "Success without id",
                    ),
                  );
                },
              },
            }),
          ),
        );
        expect(
          (yield* board.search({
            cwd: "/repo",
            source,
            assignee: "all",
            query: "#1",
            page: 1,
          })).issues.map((issue) => issue.id),
        ).toEqual(["1"]);
        expect(
          (yield* board
            .read({ cwd: "/repo", source: { ...source, scope: "other" }, id: "1" })
            .pipe(Effect.flip)).reason,
        ).toBe("invalid-target");
        expect(
          (yield* board
            .setState({ cwd: "/repo", source, id: "1", state: "invalid" })
            .pipe(Effect.flip)).reason,
        ).toBe("invalid-state");
        expect(calls.some((args) => args[0] === "workitem-update")).toBe(false);
        const result = yield* board
          .create({
            cwd: "/repo",
            source,
            projectId: ProjectId.make("p"),
            provider: "meituan",
            type: "REQUIREMENT",
            subtype: "267596",
            title: "Title",
            body: "",
            assignees: [],
            fields: {},
          })
          .pipe(Effect.flip);
        expect(result.reason).toBe("outcome-unknown");
        expect(calls.filter((args) => args[0] === "workitem-create")).toHaveLength(1);
        rejectCreation = true;
        const rejected = yield* board
          .create({
            cwd: "/repo",
            source,
            projectId: ProjectId.make("p"),
            provider: "meituan",
            type: "REQUIREMENT",
            subtype: "267596",
            title: "Title",
            body: "",
            assignees: [],
            fields: {},
          })
          .pipe(Effect.flip);
        expect(rejected).toMatchObject({
          reason: "validation",
          fields: [{ variable: "技术主R", message: "技术主R未提供值" }],
        });
        expect(calls.filter((args) => args[0] === "workitem-create")).toHaveLength(2);
      }),
  );
  it.effect("queries workflow transitions only when the caller needs them", () =>
    Effect.gen(function* () {
      const calls: ReadonlyArray<string>[] = [];
      const board = yield* Board.make.pipe(
        Effect.provide(
          TestHost.layer({
            process: {
              run: (input) => {
                calls.push(input.args);
                return Effect.succeed(
                  TestHost.processOutput(
                    input.args[0] === "workitem-create"
                      ? "工作项 ID： 9"
                      : input.args[0] === "field-opt"
                        ? '[{"value":"DONE","displayValue":"完成","extra":{"category":"DONE"}}]'
                        : JSON.stringify(row),
                  ),
                );
              },
            },
          }),
        ),
      );
      const light = yield* board.read({
        cwd: "/repo",
        source,
        id: "1",
        includeTransitions: false,
      });
      expect(light.transitions).toEqual([]);
      expect(calls.some((args) => args[0] === "field-opt")).toBe(false);

      const full = yield* board.read({ cwd: "/repo", source, id: "1" });
      expect(full.transitions).toEqual([{ value: "DONE", label: "完成", category: "DONE" }]);
      expect(calls.filter((args) => args[0] === "field-opt")).toHaveLength(1);

      // A numeric-id search and the post-create verification only return the issue fields.
      calls.length = 0;
      expect(
        (yield* board.search({
          cwd: "/repo",
          source,
          assignee: "all",
          query: "#1",
          page: 1,
        })).issues.map((issue) => issue.id),
      ).toEqual(["1"]);
      const created = yield* board.create({
        cwd: "/repo",
        source,
        projectId: ProjectId.make("p"),
        provider: "meituan",
        type: "REQUIREMENT",
        subtype: "267596",
        title: "Title",
        body: "",
        assignees: [],
        fields: {},
      });
      expect(created.id).toBe("1");
      expect(calls.some((args) => args[0] === "field-opt")).toBe(false);
    }),
  );
  it.effect(
    "retries transient ones2 read failures once, skips permanent/write retries, and records sanitized cause",
    () =>
      Effect.gen(function* () {
        let mode: "transient-recover" | "permanent" | "write-transient" = "transient-recover";
        let detailCalls = 0;
        let updateCalls = 0;
        const board = yield* Board.make.pipe(
          Effect.provide(
            TestHost.layer({
              process: {
                run: (input) => {
                  if (input.args[0] === "workitem-detail") {
                    detailCalls++;
                    if (mode === "transient-recover" && detailCalls === 1) {
                      return Effect.succeed({
                        ...TestHost.processOutput(""),
                        exitCode: ChildProcessSpawner.ExitCode(1),
                        stderr:
                          "- 正在查询工作项详情...\n✖ 查询工作项详情失败\n网络请求失败，请检查网络连接\n",
                      });
                    }
                    if (mode === "permanent") {
                      return Effect.succeed({
                        ...TestHost.processOutput(""),
                        exitCode: ChildProcessSpawner.ExitCode(1),
                        stderr:
                          "[越权防护] 查询工作项详情失败：无权访问 access_token=secret-value\n",
                      });
                    }
                    return Effect.succeed(TestHost.processOutput(JSON.stringify(row)));
                  }
                  if (input.args[0] === "field-opt") {
                    return Effect.succeed(
                      TestHost.processOutput('[{"value":"DONE","displayValue":"完成"}]'),
                    );
                  }
                  updateCalls++;
                  return Effect.succeed({
                    ...TestHost.processOutput(""),
                    exitCode: ChildProcessSpawner.ExitCode(1),
                    stderr: "网络请求失败，请检查网络连接",
                  });
                },
              },
            }),
          ),
        );

        const detail = yield* board.read({
          cwd: "/repo",
          source,
          id: "1",
          includeTransitions: false,
        });
        expect(detail.id).toBe("1");
        expect(detailCalls).toBe(2);

        mode = "permanent";
        detailCalls = 0;
        const permanent = yield* board
          .read({ cwd: "/repo", source, id: "1", includeTransitions: false })
          .pipe(Effect.flip);
        expect(permanent.reason).toBe("unavailable");
        expect(detailCalls).toBe(1);
        expect(permanent.cause).toBeInstanceOf(Error);
        expect((permanent.cause as Error).message).toContain("ones2 exited with code 1");
        expect((permanent.cause as Error).message).not.toContain("secret-value");

        mode = "write-transient";
        const writeError = yield* board
          .setState({ cwd: "/repo", source, id: "1", state: "DONE" })
          .pipe(Effect.flip);
        expect(writeError.reason).toBe("outcome-unknown");
        expect(updateCalls).toBe(1);
      }),
  );
  it.effect("caches getViewer per cwd for 30 minutes without caching failures", () =>
    Effect.gen(function* () {
      let configCalls = 0;
      let accountOutput = "";
      let configFailed = true;
      const board = yield* Board.make.pipe(
        Effect.provide(
          TestHost.layer({
            process: {
              run: (input) => {
                if (input.args[0] === "config") {
                  configCalls++;
                  if (configFailed) {
                    return Effect.succeed({
                      ...TestHost.processOutput(""),
                      exitCode: ChildProcessSpawner.ExitCode(1),
                      stderr: "请先运行 ones2 sso login",
                    });
                  }
                  return Effect.succeed(TestHost.processOutput(accountOutput));
                }
                return Effect.succeed(TestHost.processOutput(JSON.stringify([row])));
              },
            },
          }),
        ),
      );

      const firstError = yield* board.getViewer("/repo").pipe(Effect.flip);
      expect(firstError.reason).toBe("unavailable");
      expect(configCalls).toBe(1);

      configFailed = false;
      accountOutput = "MIS 账号：alice\n";
      expect(yield* board.getViewer("/repo")).toBe("alice");
      expect(configCalls).toBe(2);

      expect(yield* board.getViewer("/repo")).toBe("alice");
      yield* board.search({ cwd: "/repo", source, assignee: "me", query: "", page: 1 });
      expect(configCalls).toBe(2);

      accountOutput = "MIS 账号：bob\n";
      expect(yield* board.getViewer("/other-repo")).toBe("bob");
      expect(configCalls).toBe(3);

      accountOutput = "MIS 账号：alice-updated\n";
      yield* TestClock.adjust("29 minutes");
      expect(yield* board.getViewer("/repo")).toBe("alice");
      expect(configCalls).toBe(3);

      yield* TestClock.adjust("2 minutes");
      expect(yield* board.getViewer("/repo")).toBe("alice-updated");
      expect(configCalls).toBe(4);
    }),
  );

  it.effect(
    "caches issue searches for 30 seconds and invalidates them on create and state changes",
    () =>
      Effect.gen(function* () {
        const spaceFilters: string[] = [];
        const timeouts = new Map<string, number | undefined>();
        let stateValue = "开发中";
        const board = yield* Board.make.pipe(
          Effect.provide(
            TestHost.layer({
              process: {
                run: (input) => {
                  timeouts.set(input.args[0]!, input.timeoutMs);
                  if (input.args[0] === "space-filter") {
                    spaceFilters.push(input.args.join(" "));
                    return Effect.succeed(TestHost.processOutput(JSON.stringify([row])));
                  }
                  if (input.args[0] === "workitem-detail")
                    return Effect.succeed(
                      TestHost.processOutput(
                        JSON.stringify({
                          ...row,
                          state: {
                            value: stateValue,
                            displayValue: stateValue,
                            extra: { category: "DOING" },
                          },
                        }),
                      ),
                    );
                  if (input.args[0] === "field-opt")
                    return Effect.succeed(
                      TestHost.processOutput('[{"value":"DONE","displayValue":"DONE"}]'),
                    );
                  if (input.args[0] === "workitem-update") {
                    stateValue = "DONE";
                    return Effect.succeed(TestHost.processOutput("Success"));
                  }
                  if (input.args[0] === "workitem-create")
                    return Effect.succeed(TestHost.processOutput("工作项 ID： 9"));
                  return Effect.succeed(TestHost.processOutput("Success"));
                },
              },
            }),
          ),
        );
        const input = { cwd: "/repo", source, assignee: "alice", query: "bug", page: 1 };

        const concurrent = yield* Effect.all([board.search(input), board.search(input)], {
          concurrency: "unbounded",
        });
        expect(concurrent.map((result) => result.issues.map((issue) => issue.id))).toEqual([
          ["1"],
          ["1"],
        ]);
        expect(spaceFilters).toHaveLength(1);
        yield* board.search(input);
        expect(spaceFilters).toHaveLength(1);

        yield* board.search({ ...input, query: "other" });
        yield* board.search({ ...input, page: 2 });
        yield* board.search({ ...input, cwd: "/other-repo" });
        expect(spaceFilters).toHaveLength(4);

        yield* TestClock.adjust("31 seconds");
        yield* board.search(input);
        expect(spaceFilters).toHaveLength(5);

        yield* board.setState({ cwd: "/repo", source, id: "1", state: "DONE" });
        yield* board.search(input);
        expect(spaceFilters).toHaveLength(6);

        yield* board.create({
          cwd: "/repo",
          source,
          projectId: ProjectId.make("p"),
          provider: "meituan",
          type: "REQUIREMENT",
          subtype: "267596",
          title: "Title",
          body: "",
          assignees: [],
          fields: {},
        });
        yield* board.search(input);
        expect(spaceFilters).toHaveLength(7);
        expect(timeouts.get("space-filter")).toBe(60_000);
        expect(timeouts.get("workitem-update")).toBe(30_000);
        expect(timeouts.get("workitem-create")).toBe(30_000);
      }),
  );

  it.effect("caches workflow transitions per work item state and refreshes on state change", () =>
    Effect.gen(function* () {
      let currentState = "DOING";
      let transitionQueries = 0;
      const board = yield* Board.make.pipe(
        Effect.provide(
          TestHost.layer({
            process: {
              run: (input) => {
                if (input.args[0] === "field-opt") {
                  transitionQueries += 1;
                  return Effect.succeed(
                    TestHost.processOutput(
                      JSON.stringify([
                        {
                          value: currentState === "DOING" ? "DONE" : "REOPEN",
                          displayValue: currentState === "DOING" ? "完成" : "重新打开",
                          extra: { category: currentState === "DOING" ? "DONE" : "TODO" },
                        },
                      ]),
                    ),
                  );
                }
                return Effect.succeed(
                  TestHost.processOutput(
                    JSON.stringify({
                      ...row,
                      state: {
                        value: currentState,
                        displayValue: currentState,
                        extra: { category: currentState },
                      },
                    }),
                  ),
                );
              },
            },
          }),
        ),
      );
      const first = yield* board.read({ cwd: "/repo", source, id: "1" });
      const second = yield* board.read({ cwd: "/repo", source, id: "1" });
      expect(first.transitions).toEqual([{ value: "DONE", label: "完成", category: "DONE" }]);
      expect(second.transitions).toEqual(first.transitions);
      expect(transitionQueries).toBe(1);

      currentState = "DONE";
      const afterStateChange = yield* board.read({ cwd: "/repo", source, id: "1" });
      expect(afterStateChange.transitions).toEqual([
        { value: "REOPEN", label: "重新打开", category: "TODO" },
      ]);
      expect(transitionQueries).toBe(2);
    }),
  );
});
