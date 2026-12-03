import { View } from "react-native";
import type { ReactNode } from "react";

import { cn } from "../../lib/cn";
import { AppText as Text } from "./AppText";
import { Button } from "./Button";
import { SymbolView, type AppSymbolName } from "./AppSymbol";

function EmptyStateIcon(props: { readonly icon: AppSymbolName; readonly centered: boolean }) {
  return (
    <View
      className={cn(
        "mb-4 size-14 items-center justify-center rounded-2xl border border-border-subtle bg-grouped-card",
        !props.centered && "self-start",
      )}
    >
      <SymbolView
        name={props.icon}
        size={26}
        tintColorClassName="accent-icon-muted"
        type="monochrome"
        weight="regular"
      />
    </View>
  );
}

export function EmptyState(props: {
  readonly title: string;
  readonly detail: string;
  readonly icon?: AppSymbolName;
  readonly actionLabel?: string;
  readonly onAction?: () => void;
  readonly action?: ReactNode;
  readonly variant?: "card" | "plain";
}) {
  if (props.variant === "plain") {
    return (
      <View className="items-center px-8 py-8">
        {props.icon ? <EmptyStateIcon icon={props.icon} centered /> : null}
        <Text textRole="title" className="text-center font-t3-bold text-foreground">
          {props.title}
        </Text>
        <Text
          textRole="body"
          className="mt-2 text-center font-sans leading-normal text-foreground-muted"
        >
          {props.detail}
        </Text>
        {props.action ? (
          <View className="mt-5">{props.action}</View>
        ) : props.actionLabel && props.onAction ? (
          <View className="mt-5">
            <Button tone="primary" label={props.actionLabel} onPress={props.onAction} />
          </View>
        ) : null}
      </View>
    );
  }

  return (
    <View className="rounded-[22px] border border-border bg-card p-5">
      {props.icon ? <EmptyStateIcon icon={props.icon} centered={false} /> : null}
      <Text textRole="headline" className="font-t3-bold text-foreground">
        {props.title}
      </Text>
      <Text textRole="footnote" className="mt-2 font-sans leading-relaxed text-foreground-muted">
        {props.detail}
      </Text>
      {props.action ? (
        <View className="mt-4 self-start">{props.action}</View>
      ) : props.actionLabel && props.onAction ? (
        <View className="mt-4 self-start">
          <Button tone="primary" label={props.actionLabel} onPress={props.onAction} />
        </View>
      ) : null}
    </View>
  );
}
