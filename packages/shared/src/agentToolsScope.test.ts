import { describe, expect, it } from "vite-plus/test";
import { compileToolScope } from "./agentToolsScope.ts";

describe("compileToolScope", () => {
  it("distinguishes undefined, inherit, and allowlist with empty include", () => {
    const available = ["alpha", "beta", "gamma"];

    expect(
      compileToolScope({ scope: undefined, kind: "skills", availableNames: available }),
    ).toEqual({
      allowedNames: ["alpha", "beta", "gamma"],
      disabledNames: [],
      missingRequired: [],
      missingOptional: [],
    });

    expect(
      compileToolScope({
        scope: { mode: "inherit", exclude: ["BETA"] },
        kind: "skills",
        availableNames: available,
      }),
    ).toEqual({
      allowedNames: ["alpha", "gamma"],
      disabledNames: ["beta"],
      missingRequired: [],
      missingOptional: [],
    });

    expect(
      compileToolScope({
        scope: { mode: "allowlist", include: [] },
        kind: "managedSkills",
        availableNames: available,
      }),
    ).toEqual({
      allowedNames: [],
      disabledNames: ["alpha", "beta", "gamma"],
      missingRequired: [],
      missingOptional: [],
    });
  });

  it("enforces intersection across agent, project, and thread sets and reports missing tools", () => {
    const result = compileToolScope({
      scope: {
        mode: "allowlist",
        include: ["alpha", "beta", "gamma", "delta"],
        required: ["alpha", "delta"],
      },
      kind: "mcpServers",
      availableNames: ["alpha", "beta", "gamma", "epsilon"],
      // Project explicitly disabled beta.
      projectPermittedNames: ["alpha", "gamma", "epsilon"],
      // Thread tries to turn on epsilon (outside allowlist) and beta (project-disabled), and turns off gamma.
      threadResolvedNames: ["alpha", "beta", "epsilon"],
    });

    expect(result).toEqual({
      allowedNames: ["alpha"],
      disabledNames: ["beta", "epsilon", "gamma"],
      missingRequired: ["delta"],
      missingOptional: ["beta", "gamma"],
    });
  });
});
