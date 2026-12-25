import { describe, expect, it } from "vite-plus/test";

import { scoreSlashSkillQuery } from "./composerSlashSkillSearch";

describe("scoreSlashSkillQuery", () => {
  it("matches decomposed and composed text alike", () => {
    const skill = {
      name: "hangul-review",
      path: "/tmp/hangul-review/SKILL.md",
      enabled: true,
      displayName: "한글 리뷰".normalize("NFD"),
      description: "Café notes",
    };

    expect(scoreSlashSkillQuery(skill, "skill:한글")).not.toBeNull();
    expect(scoreSlashSkillQuery(skill, "café".normalize("NFD"))).not.toBeNull();
  });

  it("scores declaredName aliases highly for Claude managed skills", () => {
    const managed = {
      name: "t3:dcim",
      aliases: ["dcim"],
      path: "managed://sk-dcim/dig-1/SKILL.md",
      enabled: true,
    };
    const other = {
      name: "dcim-helper",
      path: "/tmp/dcim-helper/SKILL.md",
      enabled: true,
    };

    const managedScore = scoreSlashSkillQuery(managed, "dcim");
    const otherScore = scoreSlashSkillQuery(other, "dcim");
    expect(managedScore).not.toBeNull();
    expect(otherScore).not.toBeNull();
    expect(managedScore!).toBeLessThan(otherScore!);
    expect(scoreSlashSkillQuery(managed, "skill:dcim")).toBe(managedScore);
  });
});
