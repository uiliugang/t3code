import type { MenuAction } from "@react-native-menu/menu";
import type { PopupMenuAction } from "./menuActionItems";

export interface MenuPopupProps {
  readonly menuWidth: number;
  readonly anchor: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
  readonly actions: readonly PopupMenuAction[];
  readonly title?: string;
  readonly parent: MenuAction | null;
  readonly onPress: (action: MenuAction) => void;
  readonly onBack: () => void;
  readonly onClose: () => void;
  readonly inline?: boolean;
}

export function MenuPopup(_props: MenuPopupProps) {
  return null;
}
