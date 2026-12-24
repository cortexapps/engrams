import { orgSecret as defaultOrgSecret } from "../control-plane/client.ts";
import { log as rootLog } from "../log.ts";
import {
  DECISION_ROUTER_ID,
  getModelRouterDefinition,
  type ModelRouterDefinition,
  type RouterConnection,
  type SecretNameClient,
} from "./registry.ts";

const log = rootLog.child({ component: "model-routers" });

export async function getRouterConnection(
  definition: ModelRouterDefinition,
  client: SecretNameClient = defaultOrgSecret,
): Promise<RouterConnection | null> {
  try {
    return await definition.checkReadiness(client);
  } catch {
    log.warn({ routerId: definition.id }, "could not check the model router connection");
    return null;
  }
}

/** Return false for an unknown router or a failed readiness check. */
export async function isRouterConnected(routerId: string, client?: SecretNameClient): Promise<boolean> {
  const router = getModelRouterDefinition(routerId);
  return router !== null && (await getRouterConnection(router, client)) !== null;
}

export async function decisionsConnected(connected = isRouterConnected): Promise<boolean> {
  const router = getModelRouterDefinition(DECISION_ROUTER_ID);
  return !!router?.operations.includes("decide") && connected(router.id);
}
