import { assert, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS, McpServerName } from "@t3tools/contracts";
import type { SelfInvocation } from "@t3tools/shared/nodeRuntime";

import { resolveBuiltInMeituanMcpServers } from "../meituan/meituanSsoMcpRegistration.ts";
import { gatewayStillAllows } from "./mcpGatewayPolicy.ts";

const settingsWith = (url: string, authorization: string) => ({
  ...DEFAULT_SERVER_SETTINGS,
  mcpServers: {
    [McpServerName.make("notes")]: {
      enabled: true,
      transport: {
        type: "http" as const,
        url,
        headers: [{ name: "Authorization", value: authorization, sensitive: true }],
      },
    },
  },
});

const routed = {
  name: McpServerName.make("notes"),
  transport: {
    type: "http" as const,
    url: "https://notes.example/mcp",
    headers: [{ name: "Authorization", value: "Bearer abc123", sensitive: true }],
  },
};

it("allows a route whose config is the configured one with its references expanded", () => {
  const thread = { projectId: null };
  // Sessions route the expanded config; settings keep the references.
  assert.isTrue(
    gatewayStillAllows(settingsWith("${NOTES_URL}", "Bearer ${TOKEN}"), thread, routed),
  );
  assert.isTrue(
    gatewayStillAllows(settingsWith("https://notes.example/mcp", "Bearer abc123"), thread, routed),
  );
  // A changed literal ends the route, as before.
  assert.isFalse(
    gatewayStillAllows(settingsWith("https://notes.example/mcp", "Bearer other"), thread, routed),
  );
  assert.isFalse(
    gatewayStillAllows(settingsWith("${NOTES_URL}", "Token ${TOKEN}"), thread, routed),
  );
});

it("allows built-in mt-sso-mcp when Meituan integration is enabled with selfInvocation", () => {
  const selfInvocation: SelfInvocation = {
    command: "/usr/local/bin/node",
    entrypoint: "/app/apps/server/dist/bin.mjs",
  };
  const enabled = { ...DEFAULT_SERVER_SETTINGS, meituanIntegrationEnabled: true };
  const disabled = { ...DEFAULT_SERVER_SETTINGS, meituanIntegrationEnabled: false };
  const [builtIn] = resolveBuiltInMeituanMcpServers(enabled, selfInvocation);
  if (builtIn?.transport.type !== "stdio") return assert.fail("expected built-in stdio server");
  const upstream = { name: builtIn.name, transport: builtIn.transport };
  const thread = { projectId: null };

  assert.isTrue(gatewayStillAllows(enabled, thread, upstream, { selfInvocation }));
  assert.isFalse(gatewayStillAllows(disabled, thread, upstream, { selfInvocation }));
  assert.isFalse(gatewayStillAllows(enabled, thread, upstream));
});
