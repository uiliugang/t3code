import { describe, expect, it } from "vite-plus/test";

import { ComposerContextId, GuestMessageId } from "@t3tools/contracts";

import { resolveUserMessageFileCards, resolveUserMessagePresentation } from "./userMessage.ts";

describe("resolveUserMessageFileCards", () => {
  const file = {
    type: "file" as const,
    id: "report",
    name: "report.pdf",
    mimeType: "application/pdf",
    sizeBytes: 1024,
  };
  const record = {
    ...file,
    version: 1 as const,
    kind: "file" as const,
    contextId: ComposerContextId.make("report"),
    label: file.name,
    attachmentId: file.id,
  };
  const context = { version: 1 as const, records: [record] };
  const reference = "[report.pdf](t3-context://v1/file/report)";

  it("shows file cards for bare attachments and bound file references", () => {
    for (const text of ["", " \n", reference]) {
      expect(resolveUserMessageFileCards({ text, attachments: [file], context })).toEqual([file]);
    }
    expect(
      resolveUserMessageFileCards({
        text: `${reference}\n${reference}`,
        attachments: [file],
        context,
      }),
    ).toEqual([file]);
  });

  it("keeps words and unavailable or non-file references in the bubble", () => {
    for (const text of [
      `read ${reference}`,
      "[missing.pdf](t3-context://v1/file/missing)",
      "[report.pdf](t3-context://v1/mention/report)",
    ]) {
      expect(resolveUserMessageFileCards({ text, attachments: [file], context })).toBeNull();
    }
    expect(resolveUserMessageFileCards({ text: reference, attachments: [file] })).toBeNull();
    expect(
      resolveUserMessageFileCards({
        text: reference,
        attachments: [file],
        context: {
          version: 1,
          records: [
            {
              version: 1,
              kind: "file",
              contextId: record.contextId,
              label: file.name,
              payload: {},
            },
          ],
        },
      }),
    ).toBeNull();
    expect(
      resolveUserMessageFileCards({
        text: reference,
        attachments: [{ ...file, id: "other" }],
        context,
      }),
    ).toBeNull();
  });
});

describe("resolveUserMessagePresentation", () => {
  it("shows a guest's own words and name, not the attributed text the agent reads", () => {
    expect(
      resolveUserMessagePresentation({
        role: "user",
        createdBy: "user",
        text: "Message from guest Sam, sent by the owner:\n\nWhy?",
        context: {
          guest: {
            guestMessageId: GuestMessageId.make("guest-message:one"),
            name: "Sam",
            text: "Why?",
          },
        },
      }),
    ).toEqual({ text: "Why?", attribution: "guest", scheduledTaskId: undefined, guestName: "Sam" });
  });

  it("strips leading <t3_invoked_skill> wrappers and restores /<name> when absent", () => {
    expect(
      resolveUserMessagePresentation({
        role: "user",
        createdBy: "user",
        text: '<t3_invoked_skill name="deploy-prod" dir="/state/skills/versions/sk-1/d1" local_execution_available="true">\n# Deploy Prod\nAlways verify staging.\n</t3_invoked_skill>\n\nus-east-1',
      }),
    ).toEqual({
      text: "/deploy-prod us-east-1",
      attribution: null,
      scheduledTaskId: undefined,
    });

    expect(
      resolveUserMessagePresentation({
        role: "user",
        createdBy: "user",
        text: '<t3_invoked_skill name="deploy-prod" dir="" local_execution_available="false">\nRun checklist.\n</t3_invoked_skill>',
      }),
    ).toEqual({
      text: "/deploy-prod",
      attribution: null,
      scheduledTaskId: undefined,
    });
  });

  it("strips <t3_invoked_skill> wrappers without duplicating existing /<name> or $<name> prefixes", () => {
    expect(
      resolveUserMessagePresentation({
        role: "user",
        createdBy: "user",
        text: '<t3_invoked_skill name="deploy-prod" dir="" local_execution_available="true">\nBody\n</t3_invoked_skill>\n\n/deploy-prod canary',
      }),
    ).toEqual({
      text: "/deploy-prod canary",
      attribution: null,
      scheduledTaskId: undefined,
    });

    expect(
      resolveUserMessagePresentation({
        role: "user",
        createdBy: "user",
        text: '$deploy-prod canary\n\n<t3_invoked_skill name="deploy-prod" dir="" local_execution_available="true">\nBody\n</t3_invoked_skill>',
      }),
    ).toEqual({
      text: "$deploy-prod canary",
      attribution: null,
      scheduledTaskId: undefined,
    });
  });

  it("strips inline <t3_invoked_skill> wrappers and unescapes XML attribute entities", () => {
    expect(
      resolveUserMessagePresentation({
        role: "user",
        createdBy: "user",
        text: 'Please check <t3_invoked_skill name="ops&amp;deploy" dir="/tmp" local_execution_available="true">\nSteps\n</t3_invoked_skill> staging',
      }),
    ).toEqual({
      text: "/ops&deploy Please check staging",
      attribution: null,
      scheduledTaskId: undefined,
    });
  });

  it("leaves assistant messages untouched", () => {
    const raw = '<t3_invoked_skill name="demo">example</t3_invoked_skill>';
    expect(resolveUserMessagePresentation({ role: "assistant", text: raw })).toEqual({
      text: raw,
      attribution: null,
      scheduledTaskId: undefined,
    });
  });

  it("M5: ignores protocol-like tags inside fenced code blocks and inline backticks", () => {
    const fencedBackticks = [
      "Explain this snippet:",
      "```xml",
      '<t3_invoked_skill name="demo" dir="/tmp" local_execution_available="true">',
      "Example body",
      "</t3_invoked_skill>",
      "```",
    ].join("\n");
    expect(
      resolveUserMessagePresentation({ role: "user", createdBy: "user", text: fencedBackticks }),
    ).toEqual({
      text: fencedBackticks,
      attribution: null,
      scheduledTaskId: undefined,
    });

    const fencedTildes = [
      "Tilde block:",
      "~~~xml",
      '<t3_invoked_skill name="demo" dir="" local_execution_available="false">',
      "Example body",
      "</t3_invoked_skill>",
      "~~~",
    ].join("\n");
    expect(
      resolveUserMessagePresentation({ role: "user", createdBy: "user", text: fencedTildes }),
    ).toEqual({
      text: fencedTildes,
      attribution: null,
      scheduledTaskId: undefined,
    });

    const inlineBackticks =
      'Keep `<t3_invoked_skill name="demo" dir="/tmp" local_execution_available="true">body</t3_invoked_skill>` literal.';
    expect(
      resolveUserMessagePresentation({ role: "user", createdBy: "user", text: inlineBackticks }),
    ).toEqual({
      text: inlineBackticks,
      attribution: null,
      scheduledTaskId: undefined,
    });

    const leadingWrapperWithFencedExample =
      '<t3_invoked_skill name="review" dir="/state" local_execution_available="true">\nReal body\n</t3_invoked_skill>\n\n' +
      fencedBackticks;
    expect(
      resolveUserMessagePresentation({
        role: "user",
        createdBy: "user",
        text: leadingWrapperWithFencedExample,
      }),
    ).toEqual({
      text: `/review ${fencedBackticks}`,
      attribution: null,
      scheduledTaskId: undefined,
    });
  });

  it("M5: preserves tags with data-name or missing required protocol attributes verbatim", () => {
    const dataNameTag =
      '<t3_invoked_skill data-name="fake" dir="/tmp" local_execution_available="true">\nKeep me\n</t3_invoked_skill>';
    expect(
      resolveUserMessagePresentation({ role: "user", createdBy: "user", text: dataNameTag }),
    ).toEqual({
      text: dataNameTag,
      attribution: null,
      scheduledTaskId: undefined,
    });

    const noNameTag =
      '<t3_invoked_skill dir="/tmp" local_execution_available="true">\nNo name\n</t3_invoked_skill>';
    expect(
      resolveUserMessagePresentation({ role: "user", createdBy: "user", text: noNameTag }),
    ).toEqual({
      text: noNameTag,
      attribution: null,
      scheduledTaskId: undefined,
    });

    const incompleteProtocolTag =
      '<t3_invoked_skill name="demo">\nNot protocol\n</t3_invoked_skill>';
    expect(
      resolveUserMessagePresentation({
        role: "user",
        createdBy: "user",
        text: incompleteProtocolTag,
      }),
    ).toEqual({
      text: incompleteProtocolTag,
      attribution: null,
      scheduledTaskId: undefined,
    });
  });

  it("M5: preserves user body indentation and intentional blank lines when stripping adjacent wrapper newlines", () => {
    const body = "/deploy-prod\n  step 1\n\n\n    step 2 indented";
    const wrapped = `<t3_invoked_skill name="deploy-prod" dir="/state" local_execution_available="true">\nSkill instructions\n</t3_invoked_skill>\n\n${body}`;
    expect(
      resolveUserMessagePresentation({ role: "user", createdBy: "user", text: wrapped }),
    ).toEqual({
      text: body,
      attribution: null,
      scheduledTaskId: undefined,
    });

    const trailingWrapped = `${body}\n\n<t3_invoked_skill name="deploy-prod" dir="/state" local_execution_available="true">\nSkill instructions\n</t3_invoked_skill>`;
    expect(
      resolveUserMessagePresentation({ role: "user", createdBy: "user", text: trailingWrapped }),
    ).toEqual({
      text: body,
      attribution: null,
      scheduledTaskId: undefined,
    });
  });
});
