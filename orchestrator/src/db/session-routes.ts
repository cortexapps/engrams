import { and, eq, isNull, sql } from "drizzle-orm";

import { decodeWorkerLaunch } from "../integrations/worker-launch.ts";
import { getDb } from "./client.ts";
import { taskSession } from "./schema.ts";
import { sessionRouteBinding, type SessionRouteBinding } from "./session-route-binding.ts";

export type { SessionRouteBinding };

// pg decodes JSONB once. Drizzle's column decoder parses JSON strings a second time.
const routeColumns = {
  route: sql<unknown>`${taskSession.sessionRoute}`,
  routeMissing: isNull(taskSession.sessionRoute),
  // PostgreSQL preserves decimal precision that JavaScript can lose.
  validRouteVersion: sql<boolean | null>`(${taskSession.sessionRoute} -> 'version') = '1'::jsonb`,
};

function sessionKey(taskId: string, sessionId: string) {
  return and(eq(taskSession.taskId, taskId), eq(taskSession.sessionId, sessionId));
}

function decodeRoute(route: unknown, validVersion: boolean | null): SessionRouteBinding {
  const parsed = sessionRouteBinding.safeParse(route);
  // Zod skips the __proto__ key even on a strict object.
  const hasPrototypeKey = route != null && Object.hasOwn(route, "__proto__");
  if (validVersion !== true || !parsed.success || hasPrototypeKey) {
    throw new Error("Saved session route is invalid");
  }
  return parsed.data;
}

/** Read the saved selection. The caller must check current permissions before use. */
export async function readSessionRoute(
  taskId: string,
  sessionId: string,
  db = getDb(),
): Promise<SessionRouteBinding | null> {
  const [row] = await db.select(routeColumns).from(taskSession).where(sessionKey(taskId, sessionId));
  if (!row) throw new Error("Task session was not found");
  return row.routeMissing === true ? null : decodeRoute(row.route, row.validRouteVersion);
}

/** Read the launch and its authority together. Only two SQL nulls identify a legacy row. */
export async function readWorkerLaunch(taskId: string, sessionId: string, db = getDb()) {
  const [row] = await db
    .select({
      ...routeColumns,
      launch: sql<unknown>`${taskSession.workerLaunch}`,
      launchMissing: isNull(taskSession.workerLaunch),
      validLaunchVersion: sql<boolean | null>`(${taskSession.workerLaunch} -> 'version') = '1'::jsonb`,
      taskId: taskSession.taskId,
      sessionId: taskSession.sessionId,
      profileId: taskSession.profileId,
      capabilities: sql<unknown>`${taskSession.capabilities}`,
      integrationGrants: sql<unknown>`${taskSession.integrationGrants}`,
      integrationConnections: sql<unknown>`${taskSession.integrationConnections}`,
      integrationPrincipalId: taskSession.integrationPrincipalId,
      integrationSnapshotHash: taskSession.integrationSnapshotHash,
    })
    .from(taskSession)
    .where(sessionKey(taskId, sessionId));
  if (!row) throw new Error("Task session was not found");
  const { route, routeMissing, validRouteVersion, launch, launchMissing, validLaunchVersion, ...authority } = row;
  if (routeMissing === true && launchMissing === true) return null;
  if (routeMissing || launchMissing || validLaunchVersion !== true) {
    throw new Error("Saved worker launch is invalid");
  }
  return decodeWorkerLaunch({ ...authority, route: decodeRoute(route, validRouteVersion) }, launch);
}
