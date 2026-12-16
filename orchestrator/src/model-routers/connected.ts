// Check current secret names on each call so key changes take effect across replicas.

import { orgSecret as defaultOrgSecret } from "../control-plane/client.ts";
import { log as rootLog } from "../log.ts";
import { getModelRouterDefinition, type SecretNameClient } from "./registry.ts";

const log = rootLog.child({ component: "model-routers" });

/** Return false for an unknown router or a failed readiness check. */
export async function isRouterConnected(
  routerId: string,
  client: SecretNameClient = defaultOrgSecret,
): Promise<boolean> {
  const definition = getModelRouterDefinition(routerId);
  if (!definition) return false;
  try {
    return await definition.checkReadiness(client);
  } catch (err) {
    log.warn({ err, routerId }, "org-secret listing failed; treating the router as not connected");
    return false;
  }
}
