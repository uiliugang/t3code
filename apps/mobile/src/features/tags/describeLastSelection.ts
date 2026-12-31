import type { EnvironmentId, TagDraftScopeDefault } from "@t3tools/contracts";
import type { useGT } from "gt-react-native";

export function describeLastSelection(
  gt: ReturnType<typeof useGT>,
  mode: TagDraftScopeDefault["mode"],
  selection: TagDraftScopeDefault["lastSelection"],
  serverLabel: (id: EnvironmentId) => string | undefined,
  repositoryLabel: (key: string) => string | undefined,
): string {
  if (!selection) return gt`No selection yet`;
  const environment = serverLabel(selection.environmentId) ?? gt`Unavailable server`;
  const server = gt`Server: ${{ environment }}`;
  if (mode === "scratch") return server;
  const repositories = selection.repositoryKeys.map((key) => {
    const name = repositoryLabel(key);
    return name && name !== key ? name : gt`Unavailable repository`;
  });
  return [server, repositories.join(", ") || gt`No repository`].join(" · ");
}
