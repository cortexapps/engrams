import {
  listModelRouterDefinitions,
  type ModelRouterDefinition,
  type RouterOperation,
} from "./registry.ts";

/** Only this router has a decision client in the automation runtime. */
export const DECISION_ROUTER_ID = "openrouter";

export function supportedOperations(router: ModelRouterDefinition): RouterOperation[] {
  return router.operations.filter((operation) => operation !== "decide" || router.id === DECISION_ROUTER_ID);
}

export async function connectedBlockOperations(
  connected: (routerId: string) => Promise<boolean>,
): Promise<ReadonlySet<RouterOperation>> {
  const operations = new Set<RouterOperation>();
  for (const router of listModelRouterDefinitions()) {
    if (supportedOperations(router).includes("decide") && (await connected(router.id))) {
      operations.add("decide");
    }
  }
  return operations;
}
