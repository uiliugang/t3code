import { describe, expect, it } from "vite-plus/test";

import type { ServerProviderSkill } from "@t3tools/contracts";

import { searchProviderSkills } from "./providerSkillSearch";

function makeSkill(input: Partial<ServerProviderSkill> & Pick<ServerProviderSkill, "name">) {
  return {
    path: `/tmp/${input.name}/SKILL.md`,
    enabled: true,
    ...input,
  } satisfies ServerProviderSkill;
}

describe("searchProviderSkills", () => {
  // regression: #12098 unicode currency symbols must work as skill aliases
  it.each(["$"])("searches skills with a %s prefix", (prefix) => {
    const skill = makeSkill({ name: "review" });
    expect(searchProviderSkills([skill], `${prefix}review`)).toEqual([skill]);
  });

  it("uses fuzzy ranking for abbreviated queries", () => {
    const skills = [
      makeSkill({ name: "gh-fix-ci", displayName: "Gh Fix Ci" }),
      makeSkill({ name: "github", displayName: "Github" }),
      makeSkill({ name: "agent-browser", displayName: "Agent Browser" }),
    ];

    expect(searchProviderSkills(skills, "gfc").map((skill) => skill.name)).toEqual(["gh-fix-ci"]);
  });

  it("matches decomposed and composed text alike", () => {
    const korean = makeSkill({ name: "hangul-review", displayName: "한글 리뷰".normalize("NFD") });
    const french = makeSkill({ name: "notes", description: "Résumé du café".normalize("NFD") });
    const composed = makeSkill({ name: "cafe-notes", displayName: "Café notes" });

    expect(searchProviderSkills([korean, french], "한글")).toEqual([korean]);
    expect(searchProviderSkills([korean, french], "café")).toEqual([french]);
    expect(searchProviderSkills([composed], "café".normalize("NFD"))).toEqual([composed]);
  });

  it("ranks Claude managed skills highly when searching by declaredName aliases", () => {
    const managedDcim = {
      ...makeSkill({ name: "t3:dcim", description: "Rack alarms" }),
      aliases: ["dcim"],
    };
    const otherDcim = makeSkill({ name: "dcim-helper", description: "Helper" });
    const managedAlpha = {
      ...makeSkill({ name: "t3:skill-alpha", description: "Alpha workflow" }),
      aliases: ["skill-alpha"],
    };

    expect(
      searchProviderSkills([otherDcim, managedDcim, managedAlpha], "dcim").map((s) => s.name),
    ).toEqual(["t3:dcim", "dcim-helper"]);
    expect(
      searchProviderSkills([otherDcim, managedDcim, managedAlpha], "skill-alpha").map(
        (s) => s.name,
      ),
    ).toEqual(["t3:skill-alpha"]);
  });
});
