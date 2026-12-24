import { ProjectIconColor } from "@t3tools/contracts";

export const TAG_COLOR_SWATCH_CLASS_BY_COLOR: Record<ProjectIconColor, string> = {
  gray: "bg-gray-500",
  red: "bg-red-500",
  orange: "bg-orange-500",
  amber: "bg-amber-500",
  yellow: "bg-yellow-500",
  lime: "bg-lime-500",
  green: "bg-green-500",
  emerald: "bg-emerald-500",
  teal: "bg-teal-500",
  cyan: "bg-cyan-500",
  sky: "bg-sky-500",
  blue: "bg-blue-500",
  indigo: "bg-indigo-500",
  violet: "bg-violet-500",
  purple: "bg-purple-500",
  fuchsia: "bg-fuchsia-500",
  pink: "bg-pink-500",
  rose: "bg-rose-500",
};

export const TAG_COLOR_OPTIONS: ReadonlyArray<ProjectIconColor> = [
  "blue",
  "emerald",
  "violet",
  "amber",
  "rose",
  "cyan",
  "indigo",
  "orange",
  "teal",
  "pink",
  "lime",
  "purple",
  "sky",
  "red",
  "green",
  "fuchsia",
  "yellow",
  "gray",
];

export function nextDefaultTagColor(existingCount: number): ProjectIconColor {
  return TAG_COLOR_OPTIONS[existingCount % TAG_COLOR_OPTIONS.length] ?? "blue";
}

export function tagDotClassName(color: ProjectIconColor): string {
  return TAG_COLOR_SWATCH_CLASS_BY_COLOR[color];
}
