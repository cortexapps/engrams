import { and, eq, sql } from "drizzle-orm";

import { getDb } from "./client.ts";
import { routerInventory } from "./schema.ts";

export interface InventoryKey {
  routerId: string;
  configurationRevision: string;
  operation: string;
}

export interface InventoryTarget {
  id: string;
  label: string;
  protocols: string[];
  features: string[];
}

export interface InventorySnapshot {
  /** Null before the first success. An empty array is a complete result. */
  targets: InventoryTarget[] | null;
  lastSuccessfulSyncAt: Date | null;
  lastAttemptAt: Date;
  lastError: string | null;
}

function projectKey({ routerId, configurationRevision, operation }: InventoryKey): InventoryKey {
  return { routerId, configurationRevision, operation };
}

function projectTargets(targets: readonly InventoryTarget[]): InventoryTarget[] {
  const ids = new Set<string>();
  return Array.from(targets, (target) => {
    if (!target) throw new Error("Missing inventory target");
    const { id, label, protocols, features } = target;
    if (!id.trim()) throw new Error("Inventory target ID is blank");
    if (ids.has(id)) throw new Error("Duplicate inventory target ID");
    ids.add(id);
    return { id, label, protocols, features };
  });
}

export function makeRouterInventoryStore(db: ReturnType<typeof getDb> = getDb()) {
  const { routerId, configurationRevision, operation } = routerInventory;
  const { targets, lastSuccessfulSyncAt, lastAttemptAt, lastError } = routerInventory;

  // Attempt start time orders concurrent refreshes. The first commit wins ties.
  const conflict = {
    target: [routerId, configurationRevision, operation],
    setWhere: sql`${lastAttemptAt} < excluded.last_attempt_at`,
  };
  const attempt = {
    lastAttemptAt: sql`excluded.last_attempt_at`,
    lastError: sql`excluded.last_error`,
  };

  return {
    async read(key: InventoryKey): Promise<InventorySnapshot | null> {
      const [row] = await db
        .select({ targets, lastSuccessfulSyncAt, lastAttemptAt, lastError })
        .from(routerInventory)
        .where(and(
          eq(routerId, key.routerId),
          eq(configurationRevision, key.configurationRevision),
          eq(operation, key.operation),
        ));
      return row ?? null;
    },

    async publish(key: InventoryKey, targets: readonly InventoryTarget[], attemptedAt: Date): Promise<void> {
      await db.insert(routerInventory).values({
        ...projectKey(key),
        targets: projectTargets(targets),
        lastSuccessfulSyncAt: attemptedAt,
        lastAttemptAt: attemptedAt,
        lastError: null,
      }).onConflictDoUpdate({
        ...conflict,
        set: {
          ...attempt,
          targets: sql`excluded.targets`,
          lastSuccessfulSyncAt: sql`excluded.last_successful_sync_at`,
        },
      });
    },

    async recordFailure(key: InventoryKey, safeError: string, attemptedAt: Date): Promise<void> {
      await db.insert(routerInventory).values({
        ...projectKey(key),
        lastAttemptAt: attemptedAt,
        lastError: safeError,
      }).onConflictDoUpdate({ ...conflict, set: attempt });
    },
  };
}
