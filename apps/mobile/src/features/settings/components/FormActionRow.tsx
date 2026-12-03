import type { ReactNode } from "react";
import { View } from "react-native";

export function FormActionRow({ children }: { readonly children: ReactNode }) {
  return <View className="flex-row items-stretch gap-3">{children}</View>;
}

export function FormAction({ children }: { readonly children: ReactNode }) {
  return <View className="flex-1 justify-center">{children}</View>;
}
