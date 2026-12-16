import { and, eq, isNull, sql } from "drizzle-orm";

import { getDb } from "./client.ts";
import { taskSession } from "./schema.ts";
import { sessionRouteBinding, type SessionRouteBinding } from "./session-route-binding.ts";

export type { SessionRouteBinding };

/** Read the saved selection. The caller must check current permissions before use. */
export async function readSessionRoute(
  taskId: string,
  sessionId: string,
  db = getDb(),
): Promise<SessionRouteBinding | null> {
  const [row] = await db
    .select({
      // pg decodes JSONB once. Drizzle's column decoder parses JSON strings a second time.
      route: sql<unknown>`${taskSession.sessionRoute}`,
      legacy: isNull(taskSession.sessionRoute),
      // PostgreSQL preserves decimal precision that JavaScript can lose.
      validVersion: sql<boolean | null>`(${taskSession.sessionRoute} -> 'version') = '1'::jsonb`,
    })
    .from(taskSession)
    .where(and(eq(taskSession.taskId, taskId), eq(taskSession.sessionId, sessionId)));
  if (!row) throw new Error("Task session was not found");
  if (row.legacy === true) return null;

  const parsed = sessionRouteBinding.safeParse(row.route);
  // Zod skips the __proto__ key even on a strict object.
  const hasPrototypeKey = row.route != null && Object.hasOwn(row.route, "__proto__");
  if (row.validVersion !== true || !parsed.success || hasPrototypeKey) {
    throw new Error("Saved session route is invalid");
  }
  return parsed.data;
}
