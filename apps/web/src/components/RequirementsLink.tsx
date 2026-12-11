import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";

import { useRequirementsRouteTarget } from "../lib/requirementsRoute";
import type { RequirementsSearch } from "../routes/_chat.requirements";

/**
 * Deep-links a requirement into whichever surface owns it: the Bot ledger when Bot is on, the
 * standalone requirements board otherwise.
 */
export function RequirementsLink({
  search,
  className,
  children,
}: {
  readonly search: RequirementsSearch;
  readonly className?: string;
  readonly children: ReactNode;
}) {
  const resolve = useRequirementsRouteTarget();
  const destination = resolve(search, search.environmentId ?? null);
  return destination.to === "/bot" ? (
    <Link to="/bot" search={destination.search} className={className}>
      {children}
    </Link>
  ) : (
    <Link to="/requirements" search={destination.search} className={className}>
      {children}
    </Link>
  );
}
