import { and, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";

import { ROUTER_PROTOCOLS } from "../model-routers/registry.ts";
import { getDb } from "./client.ts";
import { taskSession } from "./schema.ts";

const identifier = z.string().min(1).refine((value) => value.trim() === value);
const common = {
  version: z.literal(1),
  operation: z.literal("session"),
  harness: identifier,
  policyRevision: identifier,
};

const binding = z.discriminatedUnion("kind", [
  z.strictObject({
    ...common,
    kind: z.literal("native"),
    modelId: identifier.nullable(),
  }),
  z.strictObject({
    ...common,
    kind: z.literal("routed"),
    routerId: identifier,
    modelId: identifier,
    apiOperation: identifier,
    adapterVersion: identifier,
    configurationRevision: identifier,
    protocol: z.enum(ROUTER_PROTOCOLS),
  }),
]);

export type SessionRouteBinding = z.infer<typeof binding>;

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

  const parsed = binding.safeParse(row.route);
  // Zod skips the __proto__ key even on a strict object.
  const hasPrototypeKey = row.route != null && Object.hasOwn(row.route, "__proto__");
  if (row.validVersion !== true || !parsed.success || hasPrototypeKey) {
    throw new Error("Saved session route is invalid");
  }
  return parsed.data;
}
