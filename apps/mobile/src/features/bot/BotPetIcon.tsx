import type { BotIconId } from "@t3tools/contracts";
import Svg, { Path } from "react-native-svg";

/**
 * The same 24x24 Lucide outlines the Android navigation bar draws, so a pet picked in Settings
 * looks identical in the tab bar instead of falling back to an unrelated Tabler stand-in.
 */
const BOT_PET_ICON_PATHS: Readonly<Record<BotIconId, string>> = {
  cat: "M20 3v10a8 8 0 1 1 -16 0v-10l3.432 3.432a7.963 7.963 0 0 1 4.568 -1.432c1.769 0 3.403 0.574 4.728 1.546l3.272 -3.546 M2 16h5l-4 4 M22 16h-5l4 4 M11 16a1 1 0 1 0 2 0a1 1 0 1 0 -2 0 M9 11v0.01 M15 11v0.01",
  paw: "M9 4a2 2 0 1 0 4 0a2 2 0 1 0 -4 0 M16 8a2 2 0 1 0 4 0a2 2 0 1 0 -4 0 M18 16a2 2 0 1 0 4 0a2 2 0 1 0 -4 0 M9 10a5 5 0 0 1 5 5v3.5a3.5 3.5 0 0 1 -6.84 1.045Q6.52 17.48 4.46 16.84A3.5 3.5 0 0 1 5.5 10Z",
  dog: "M11.25 16.25h1.5L12 17z M16 14v0.5 M4.42 11.247A13.152 13.152 0 0 0 4 14.556C4 18.728 7.582 21 12 21s8 -2.272 8 -6.444a11.702 11.702 0 0 0 -0.493 -3.309 M8 14v0.5 M8.5 8.5c-0.384 1.05 -1.083 2.028 -2.344 2.5c-1.931 0.722 -3.576 -0.297 -3.656 -1c-0.113 -0.994 1.177 -6.53 4 -7c1.923 -0.321 3.651 0.845 3.651 2.235A7.497 7.497 0 0 1 14 5.277c0 -1.39 1.844 -2.598 3.767 -2.277c2.823 0.47 4.113 6.006 4 7c-0.08 0.703 -1.725 1.722 -3.656 1c-1.261 -0.472 -1.855 -1.45 -2.239 -2.5",
  rabbit:
    "M13 16a3 3 0 0 1 2.24 5 M18 12h0.01 M18 21h-8a4 4 0 0 1 -4 -4a7 7 0 0 1 7 -7h0.2L9.6 6.4a1 1 0 1 1 2.8 -2.8L15.8 7h0.2c3.3 0 6 2.7 6 6v1a2 2 0 0 1 -2 2h-1a3 3 0 0 0 -3 3 M20 8.54V4a2 2 0 1 0 -4 0v3 M7.612 12.524a3 3 0 1 0 -1.6 4.3",
  bird: "M16 7h0.01 M3.4 18H12a8 8 0 0 0 8 -8V7a4 4 0 0 0 -7.28 -2.3L2 20 M20 7l2 0.5l-2 0.5 M10 18v3 M14 17.75V21 M7 18a6 6 0 0 0 3.84 -10.61",
  squirrel:
    "M15.236 22a3 3 0 0 0 -2.2 -5 M16 20a3 3 0 0 1 3 -3h1a2 2 0 0 0 2 -2v-2a4 4 0 0 0 -4 -4V4 M18 13h0.01 M18 6a4 4 0 0 0 -4 4a7 7 0 0 0 -7 7c0 -5 4 -5 4 -10.5a4.5 4.5 0 1 0 -9 0a2.5 2.5 0 0 0 5 0C7 10 3 11 3 17c0 2.8 2.2 5 5 5h10",
  turtle:
    "M12 10l2 4v3a1 1 0 0 0 1 1h2a1 1 0 0 0 1 -1v-3a8 8 0 1 0 -16 0v3a1 1 0 0 0 1 1h2a1 1 0 0 0 1 -1v-3l2 -4h4Z M4.82 7.9L8 10 M15.18 7.9L12 10 M16.93 10H20a2 2 0 0 1 0 4H2",
  fish: "M6.5 12c0.94 -3.46 4.94 -6 8.5 -6c3.56 0 6.06 2.54 7 6c-0.94 3.47 -3.44 6 -7 6s-7.56 -2.53 -8.5 -6Z M18 12v0.5 M16 17.93a9.77 9.77 0 0 1 0 -11.86 M7 10.67C7 8 5.58 5.97 2.73 5.5c-1 1.5 -1 5 0.23 6.5c-1.24 1.5 -1.24 5 -0.23 6.5C5.58 18.03 7 16 7 13.33 M10.46 7.26C10.2 5.88 9.17 4.24 8 3h5.8a2 2 0 0 1 1.98 1.67l0.23 1.4 M16.01 17.93l-0.23 1.4A2 2 0 0 1 13.8 21H9.5a5.96 5.96 0 0 0 1.49 -3.98",
  bot: "M12 8V4H8 M6 8h12a2 2 0 0 1 2 2v8a2 2 0 0 1 -2 2H6a2 2 0 0 1 -2 -2v-8a2 2 0 0 1 2 -2Z M2 14h2 M20 14h2 M15 13v2 M9 13v2",
};

export function BotPetIcon({
  icon,
  size = 20,
  color = "#000000",
}: {
  readonly icon: BotIconId;
  readonly size?: number;
  readonly color?: string;
}) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
      <Path
        d={BOT_PET_ICON_PATHS[icon]}
        fill="none"
        stroke={color}
        strokeWidth={1.8}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </Svg>
  );
}
