import {
  AuthRelayConfigureScope,
  AuthRelayReadScope,
  AuthRelayWriteScope,
  type EnvironmentCloudLinkStateResult,
  type EnvironmentCloudRelayAction,
} from "@t3tools/contracts";
import { RelayApi } from "@t3tools/contracts/relay";
import {
  loginPersonalRelay,
  logoutPersonalRelay,
  readPersonalRelayToken,
} from "@t3tools/shared/personalRelay";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { Prompt } from "effect/cli";
import * as CliError from "effect/cli/CliError";
import { FetchHttpClient, HttpClient } from "effect/http";
import * as HttpApiClient from "effect/http-api/HttpApiClient";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { RELAY_URL_SECRET } from "../cloud/config.ts";
import { parseManagedEndpointLocalOrigin, publicRelayOrigin } from "../cloud/linkChecks.ts";
import { readRelaySwitch, readStandbyRelays } from "../cloud/standbyRelays.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { readLiveServerRuntimeState } from "../serverRuntimeState.ts";
import * as RunningServer from "./runningServer.ts";

const isUserError = Schema.is(CliError.UserError);
const relayError = (userMessage: string) =>
  new CliError.UserError({ cause: "connect-relay", userMessage });

export const relayOrigin = (value: string) => {
  const origin = publicRelayOrigin(value);
  return origin
    ? Effect.succeed(origin)
    : Effect.fail(
        relayError("请为 --relay 指定公开的 HTTPS 源地址，不能包含凭据、路径、查询参数或片段。"),
      );
};

export const signInPersonalRelay = Effect.fn("cloud.cli.signInPersonalRelay")(function* (
  relayUrl: string,
) {
  const key = yield* Config.Redacted("T3CODE_RELAY_TOKEN").pipe(Config.option);
  if (Option.isNone(key) && !(process.stdin.isTTY && process.stdout.isTTY)) {
    return yield* relayError("请设置 T3CODE_RELAY_TOKEN 或在终端中输入个人中继访问密钥。");
  }
  const credential = Option.isSome(key)
    ? key.value
    : yield* Prompt.run(Prompt.Hidden({ message: "个人中继访问密钥" }));
  return yield* Effect.tryPromise({
    try: () => loginPersonalRelay(relayUrl, Redacted.value(credential)),
    catch: () => relayError("个人中继登录失败，请检查 HTTPS 地址和访问密钥。"),
  });
});

const liveOrigin = Effect.gen(function* () {
  const { serverRuntimeStatePath } = yield* ServerConfig.ServerConfig;
  const running = yield* readLiveServerRuntimeState(serverRuntimeStatePath);
  if (Option.isNone(running))
    return yield* relayError("请先在本机启动 T3 Code 服务器，再管理中继。");
  return running.value.origin;
});

const relayScopes = [AuthRelayReadScope, AuthRelayWriteScope, AuthRelayConfigureScope] as const;

const readState = Effect.fn("cloud.cli.readRelayState")(
  function* (origin: string) {
    const client = yield* RunningServer.serverClient(origin, [AuthRelayReadScope]);
    return yield* client.connect.linkState({ headers: {} });
  },
  Effect.timeout("5 seconds"),
  Effect.scoped,
  Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
  Effect.mapError(() => relayError("无法读取中继列表，请检查本机 T3 Code 服务器。")),
);

export const readRelayState = Effect.flatMap(liveOrigin, readState);

export const ensureSingleRelay = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  if ((yield* readRelaySwitch(secrets)) !== null) {
    return yield* relayError("中继切换尚未完成，请在切换完成后重试。");
  }
  if ((yield* readStandbyRelays(secrets)).length === 0) {
    if (Option.isNone(yield* secrets.get(RELAY_URL_SECRET))) return;
    const { serverRuntimeStatePath } = yield* ServerConfig.ServerConfig;
    const running = yield* readLiveServerRuntimeState(serverRuntimeStatePath);
    if (Option.isNone(running)) return;
    const state = yield* readState(running.value.origin);
    if ((state.relays?.length ?? 0) <= 1) return;
  }
  return yield* relayError(
    "本机已绑定多个中继。请先运行 `t3 connect list`，再用 `t3 connect unlink --relay URL` 移除备用中继。",
  );
});

export const manageRelay = Effect.fn("cloud.cli.manageRelay")(function* (
  action: EnvironmentCloudRelayAction["action"],
  relay: Option.Option<string>,
) {
  const origin = yield* liveOrigin;
  let relayUrl: string;
  if (Option.isSome(relay)) {
    relayUrl = yield* relayOrigin(relay.value);
  } else {
    const { relays = [] } = yield* readState(origin);
    const retrying = relays.filter((item) => item.status === "retrying");
    const candidates = retrying.length
      ? retrying
      : relays.filter((item) => item.status === "standby");
    const [candidate] = candidates;
    if (action !== "retry" || !candidate || candidates.length !== 1) {
      return yield* relayError("请运行 `t3 connect list` 并使用 --relay URL 指定中继。");
    }
    relayUrl = candidate.relayUrl;
  }
  return yield* RunningServer.serverClient(origin, relayScopes).pipe(
    Effect.flatMap((client) =>
      client.connect.manageRelay({ headers: {}, payload: { relayUrl, action } }),
    ),
    Effect.timeout("30 seconds"),
    Effect.scoped,
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    Effect.mapError(() =>
      relayError(
        action === "remove"
          ? "移除未确认，请运行 `t3 connect list` 检查状态。要移除当前中继，请先切换到另一个中继。"
          : "中继操作未确认，请运行 `t3 connect list` 检查状态。",
      ),
    ),
  );
});

export function printRelays(state: EnvironmentCloudLinkStateResult, json: boolean) {
  const relays =
    state.relays ??
    (state.relayUrl && state.linked
      ? [{ relayUrl: state.relayUrl, status: state.linkRevoked ? "revoked" : "active" } as const]
      : []);
  if (json) return Console.log(JSON.stringify({ relays }, null, 2));
  const labels = {
    active: "当前",
    standby: "备用",
    paused: "已暂停",
    retrying: "重试中",
    revoked: "已撤销",
  };
  return Console.log(
    relays.map(({ relayUrl, status }) => `${labels[status]}  ${relayUrl}`).join("\n") ||
      "本机尚未绑定中继。",
  );
}

const installStandby = Effect.fn("cloud.cli.installStandby")(
  function* (origin: string, relayUrl: string, accessToken: string) {
    const relay = yield* HttpApiClient.group(RelayApi, {
      group: "client",
      httpClient: yield* HttpClient.HttpClient,
      baseUrl: relayUrl,
    });
    const headers = { authorization: `Bearer ${accessToken}` };
    const features = {
      notificationsEnabled: true,
      liveActivitiesEnabled: true,
      managedTunnelsEnabled: true,
    };
    const challenge = yield* relay
      .createEnvironmentLinkChallenge({ headers, payload: features })
      .pipe(Effect.timeout("15 seconds"));
    const { httpBaseUrl, wsBaseUrl, origin: local } = parseManagedEndpointLocalOrigin(origin);
    const proof = yield* RunningServer.serverClient(origin, [AuthRelayConfigureScope]).pipe(
      Effect.flatMap((client) =>
        client.connect.linkProof({
          headers: {},
          payload: {
            challenge: challenge.challenge,
            personalRelayUrl: relayUrl,
            relayIssuer: relayUrl,
            endpoint: { httpBaseUrl, wsBaseUrl, providerKind: "cloudflare_tunnel" },
            origin: local,
          },
        }),
      ),
      Effect.timeout("15 seconds"),
      Effect.scoped,
    );
    const link = yield* relay
      .linkEnvironment({ headers, payload: { ...features, proof } })
      .pipe(Effect.timeout("2 minutes"));
    const environment = yield* ServerEnvironment.ServerEnvironmentIdentity;
    if (
      !link.ok ||
      link.environmentId !== (yield* environment.getEnvironmentId) ||
      link.cloudUserId !== "personal" ||
      link.relayIssuer !== relayUrl ||
      link.endpoint.providerKind !== "cloudflare_tunnel" ||
      link.endpointRuntime?.providerKind !== "cloudflare_tunnel"
    ) {
      return yield* relayError("中继返回的绑定与本机或目标中继不匹配。");
    }
    // Provisioning can outlive a short-lived CLI session. Issue a fresh one for installation.
    const result = yield* RunningServer.serverClient(origin, [AuthRelayConfigureScope]).pipe(
      Effect.flatMap((client) =>
        client.connect.relayConfig({
          headers: {},
          payload: {
            personalRelayUrl: relayUrl,
            relayUrl,
            relayIssuer: link.relayIssuer,
            cloudUserId: link.cloudUserId,
            environmentCredential: link.environmentCredential,
            cloudMintPublicKey: link.cloudMintPublicKey,
            endpointRuntime: link.endpointRuntime,
          },
        }),
      ),
      Effect.timeout("30 seconds"),
      Effect.scoped,
    );
    if (!result.ok) return yield* relayError("本机未保存备用中继。");
  },
  Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
  Effect.mapError((cause) =>
    isUserError(cause)
      ? cause
      : relayError("绑定备用中继失败，请检查中继和本机服务器，运行 `t3 connect list` 确认状态。"),
  ),
);

export const addStandbyIfLinked = Effect.fn("cloud.cli.addStandbyIfLinked")(function* (
  value: string,
) {
  const relayUrl = yield* relayOrigin(value);
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const installed = yield* secrets.get(RELAY_URL_SECRET);
  if (Option.isNone(installed)) return false;
  if (new TextDecoder().decode(installed.value) === relayUrl) return false;
  const origin = yield* liveOrigin;
  const state = yield* readState(origin);
  if (!state.relays) return yield* relayError("请先更新本机服务器以支持多个中继。");
  const existing = state.relays.find((item) => item.relayUrl === relayUrl);
  if (existing && existing.status !== "revoked") {
    yield* printRelays(state, false);
    return true;
  }
  if (!state.relays.length || state.relayUrl === relayUrl) {
    return yield* relayError("请先确认本机当前的托管隧道绑定，再添加备用中继。");
  }
  const session = yield* Effect.acquireRelease(signInPersonalRelay(relayUrl), (session) =>
    Effect.tryPromise({
      try: () => logoutPersonalRelay(session),
      catch: () => relayError("个人中继未确认临时会话已注销。"),
    }).pipe(Effect.catch((error) => Console.warn(error.userMessage))),
  );
  const accessToken = yield* Effect.tryPromise({
    try: () => readPersonalRelayToken(session),
    catch: () => relayError("无法获取个人中继的临时访问令牌。"),
  });
  yield* installStandby(origin, session.relayUrl, accessToken);
  yield* Console.log(
    `已绑定备用中继 ${relayUrl}。运行 t3 connect switch --relay ${relayUrl} 可切换到该中继。`,
  );
  return true;
}, Effect.scoped);
