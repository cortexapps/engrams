import type { ModelRouter } from "@/gen/engram/app/v1/model_router_pb";

import { useModelRouters } from "./useModelRouters";

/** Slack smart routing uses connected router IDs. */
export function useConnectedRouters(): ReadonlySet<string> {
  const { data } = useModelRouters();
  return new Set((data?.routers ?? []).filter((r) => r.credentialConfigured).map((r) => r.id));
}

export function connectedOperations(routers: readonly ModelRouter[]): ReadonlySet<string> {
  const operations = new Set<string>();
  for (const router of routers) {
    if (!router.credentialConfigured) continue;
    if (router.capabilities) {
      for (const operation of router.capabilities.operations) operations.add(operation);
    } else if (router.id === "openrouter") {
      // Older servers omit capabilities and support decisions only through OpenRouter.
      operations.add("decide");
    }
  }
  return operations;
}

export function useConnectedOperations(): ReadonlySet<string> {
  const { data } = useModelRouters();
  return connectedOperations(data?.routers ?? []);
}
