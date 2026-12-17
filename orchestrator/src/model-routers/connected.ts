// Check current secret names on each call so key changes take effect across replicas.

import { orgSecret as defaultOrgSecret } from "../control-plane/client.ts";
import { log as rootLog } from "../log.ts";
import { getModelRouterDefinition, type RouterConnection, type SecretNameClient } from "./registry.ts";

const log = rootLog.child({ component: "model-routers" });

export async function getRouterConnection(
  routerId: string,
  client: SecretNameClient = defaultOrgSecret,
): Promise<RouterConnection | null> {
  const definition = getModelRouterDefinition(routerId);
  if (!definition) return null;
  try {
    return await definition.checkReadiness(client);
  } catch {
    log.warn({ routerId }, "could not check the model router connection");
    return null;
  }
}

/** Return false for an unknown router or a failed readiness check. */
export async function isRouterConnected(routerId: string, client?: SecretNameClient): Promise<boolean> {
  return (await getRouterConnection(routerId, client)) !== null;
}
