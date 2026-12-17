import { and, eq, isNull, sql } from "drizzle-orm";
import type { SelectResultFields } from "drizzle-orm/query-builders/select.types";
import { z } from "zod";

import { decodeWorkerLaunch, federatedSnapshot } from "../integrations/worker-launch.ts";
import { getDb } from "./client.ts";
import { task, taskSession } from "./schema.ts";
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

type Session = typeof taskSession.$inferSelect;

const workerColumns = {
  ...routeColumns,
  launch: sql<unknown>`${taskSession.workerLaunch}`,
  launchMissing: isNull(taskSession.workerLaunch),
  validLaunchVersion: sql<boolean | null>`(${taskSession.workerLaunch} -> 'version') = '1'::jsonb`,
  taskId: taskSession.taskId,
  sessionId: taskSession.sessionId,
  profileId: taskSession.profileId,
  capabilities: sql<unknown>`${taskSession.capabilities}`,
  integrationGrants: sql<Session["integrationGrants"]>`${taskSession.integrationGrants}`,
  integrationConnections: sql<Session["integrationConnections"]>`${taskSession.integrationConnections}`,
  integrationPrincipalId: taskSession.integrationPrincipalId,
  integrationSnapshotHash: taskSession.integrationSnapshotHash,
};

// Only two SQL nulls identify a legacy row.
function decodeWorkerRow(row: SelectResultFields<typeof workerColumns>) {
  const { route, routeMissing, validRouteVersion, launch, launchMissing, validLaunchVersion, ...authority } = row;
  if (routeMissing === true && launchMissing === true) return null;
  if (routeMissing || launchMissing || validLaunchVersion !== true) {
    throw new Error("Saved worker launch is invalid");
  }
  return decodeWorkerLaunch({ ...authority, route: decodeRoute(route, validRouteVersion) }, launch);
}

/** Read the saved launch and its authority together. */
export async function readWorkerLaunch(taskId: string, sessionId: string, db = getDb()) {
  const [row] = await db.select(workerColumns).from(taskSession).where(sessionKey(taskId, sessionId));
  if (!row) throw new Error("Task session was not found");
  return decodeWorkerRow(row);
}

// Validate the fields the broker uses. Hash the original snapshot to include
// optional fields that the broker does not read.
const legacyBrokerSnapshot = z.object({
  integrationGrants: z.array(z.object({
    connectionId: z.string().min(1),
    operation: z.string().min(1),
    resourceConstraints: z.array(z.string()),
  })),
  integrationConnections: z.array(z.object({
    id: z.string().min(1),
    alias: z.string(),
    provider: z.string().min(1),
    displayName: z.string(),
    config: z.record(z.string(), z.unknown()),
    genericOidcIssuer: z.boolean().exactOptional(),
    federated: federatedSnapshot.exactOptional(),
  })).refine((connections) => new Set(connections.map(({ id }) => id)).size === connections.length),
});

/** A host supplies only the session ID. It must identify exactly one task. */
export async function readBrokerSession(sessionId: string, db = getDb()) {
  const rows = await db
    .select({ worker: workerColumns, owner: task.createdByUserId })
    .from(taskSession)
    .innerJoin(task, eq(taskSession.taskId, task.id))
    .where(eq(taskSession.sessionId, sessionId))
    .limit(2);
  if (rows.length !== 1) return null;

  const [{ worker, owner }] = rows;
  let saved;
  try {
    saved = await decodeWorkerRow(worker);
    if (!saved) legacyBrokerSnapshot.parse(worker);
  } catch {
    return null;
  }

  const authority = saved?.authority ?? worker;
  const { taskId, profileId, integrationGrants, integrationConnections } = authority;

  return {
    taskId,
    userId: saved ? null : owner,
    principalId: authority.integrationPrincipalId,
    profileId,
    integrationGrants,
    integrationConnections,
    integrationSnapshotHash: saved?.authority.integrationSnapshotHash,
  };
}
