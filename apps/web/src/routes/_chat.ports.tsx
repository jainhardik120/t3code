import type { EnvironmentId } from "@t3tools/contracts";
import { createFileRoute } from "@tanstack/react-router";

import { PortForwardingPage } from "../components/portForward/PortForwardingPage";

export interface PortsSearch {
  readonly environmentId?: EnvironmentId;
  readonly url?: string;
}

export const Route = createFileRoute("/_chat/ports")({
  validateSearch: (raw: Record<string, unknown>): PortsSearch => ({
    ...(typeof raw.environmentId === "string" && raw.environmentId
      ? { environmentId: raw.environmentId as EnvironmentId }
      : {}),
    ...(typeof raw.url === "string" && raw.url ? { url: raw.url.slice(0, 2048) } : {}),
  }),
  component: PortsRoute,
});

function PortsRoute() {
  const search = Route.useSearch();
  return <PortForwardingPage environmentId={search.environmentId} url={search.url} />;
}
