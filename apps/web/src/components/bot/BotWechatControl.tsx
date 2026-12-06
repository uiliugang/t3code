import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId, WechatMutation } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { msg, useGT } from "gt-react";
import { MessageCircleIcon, SettingsIcon } from "lucide-react";
import { useId, useState } from "react";

import { m } from "../../i18n/messages";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Label } from "../ui/label";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { stackedThreadToast, toastManager } from "../ui/toast";

export function BotWechatControl({
  environmentId,
  botThreadId,
  botName,
}: {
  readonly environmentId: EnvironmentId;
  readonly botThreadId: ThreadId;
  readonly botName: string;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const switchId = useId();
  const allowed = useAtomValue(serverEnvironment.mutateWechat.permissionAtom(environmentId));
  const query = useEnvironmentQuery(
    allowed ? serverEnvironment.wechat({ environmentId, input: {} }) : null,
  );
  const mutate = useAtomCommand(serverEnvironment.mutateWechat, { reportFailure: false });
  const [busy, setBusy] = useState(false);

  if (!allowed) return null;

  const state = query.data;
  if (state == null) return null;

  const runMutation = async (input: WechatMutation) => {
    if (busy) return;
    setBusy(true);
    const result = await mutate({ environmentId, input });
    setBusy(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(msg("Could not update WeChat")),
          description: thrownErrorMessage(error, m) ?? m(msg("An error occurred.")),
        }),
      );
    }
  };

  const openWechatSettings = () => {
    void navigate({ to: "/settings/access", hash: "wechat" });
  };

  if (!state.botId) {
    return (
      <Button
        type="button"
        variant="ghost"
        size="xs"
        className="shrink-0 [-webkit-app-region:no-drag]"
        onClick={openWechatSettings}
      >
        <MessageCircleIcon />
        <span>{gt`Connect WeChat…`}</span>
      </Button>
    );
  }

  const isBoundToBot = state.threadId === botThreadId || state.threadId === null;
  if (!isBoundToBot) {
    return (
      <Button
        type="button"
        variant="outline"
        size="xs"
        className="shrink-0 [-webkit-app-region:no-drag]"
        disabled={busy}
        onClick={() => {
          void runMutation({
            type: "configure",
            threadId: botThreadId,
            pushEnabled: state.pushEnabled,
            pushAllThreads: state.pushAllThreads,
          });
        }}
      >
        {busy ? <Spinner /> : <MessageCircleIcon />}
        <span>{gt`Bind WeChat to ${{ name: botName }}`}</span>
      </Button>
    );
  }

  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="shrink-0 [-webkit-app-region:no-drag]"
          />
        }
      >
        <MessageCircleIcon />
        <span>{gt`WeChat bound`}</span>
      </PopoverTrigger>
      <PopoverPopup align="end" width="sm">
        <div className="grid gap-3">
          <div className="flex items-center justify-between gap-2">
            <span className="text-sm font-medium text-foreground">{gt`WeChat`}</span>
            <Badge size="sm" variant={state.activated && state.enabled ? "success" : "secondary"}>
              {!state.enabled
                ? gt`Paused`
                : state.activated
                  ? gt`Connected`
                  : gt`Awaiting activation`}
            </Badge>
          </div>
          <p className="text-xs text-muted-foreground">
            {state.activated
              ? gt`WeChat messages route to ${{ name: botName }}.`
              : gt`Send a message in WeChat to activate replies for ${{ name: botName }}.`}
          </p>
          <div className="flex items-center justify-between gap-3">
            <Label htmlFor={switchId}>{gt`Push task results`}</Label>
            <Switch
              id={switchId}
              checked={state.pushEnabled}
              disabled={busy}
              onCheckedChange={(checked) => {
                void runMutation({
                  type: "configure",
                  threadId: botThreadId,
                  pushEnabled: Boolean(checked),
                  pushAllThreads: state.pushAllThreads,
                });
              }}
            />
          </div>
          <div className="flex justify-end">
            <Button type="button" variant="outline" size="xs" onClick={openWechatSettings}>
              <SettingsIcon />
              <span>{gt`WeChat settings`}</span>
            </Button>
          </div>
        </div>
      </PopoverPopup>
    </Popover>
  );
}
