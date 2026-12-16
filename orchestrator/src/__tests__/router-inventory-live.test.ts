import { afterAll, describe, expect, test } from "bun:test";
import { inArray } from "drizzle-orm";

import { getDb, getPool } from "../db/client.ts";
import { makeModelRouterStore } from "../db/model-routers.ts";
import { makeRouterInventoryStore, type InventoryKey } from "../db/router-inventory.ts";
import { routerInventory } from "../db/schema.ts";

const shared = { id: "a/model", label: "Model", protocols: ["chat"], features: ["tools"] };
const titleOnly = { id: "a/no-tools", label: "Title", protocols: ["text"], features: [] };
const t1 = new Date("2026-01-01T00:00:00.001Z");
const t2 = new Date("2026-01-01T00:00:00.002Z");
const t3 = new Date("2026-01-01T00:00:00.003Z");

const routerIds: string[] = [];
function newKey(): InventoryKey {
  const routerId = `inventory-${crypto.randomUUID()}`;
  routerIds.push(routerId);
  return { routerId, configurationRevision: "r1", operation: "generate_text" };
}

afterAll(async () => {
  if (routerIds.length) {
    await getDb().delete(routerInventory).where(inArray(routerInventory.routerId, routerIds));
  }
});

describe.skipIf(!process.env["ORCHESTRATOR_DATABASE_URL"])("router inventory with live Postgres", () => {
  test("publishes a whole set for exactly one scope without adding session models", async () => {
    const store = makeRouterInventoryStore();
    const key = newKey();
    const siblings = [
      newKey(),
      { ...key, configurationRevision: "R1" },
      { ...key, operation: "session" },
    ];
    for (const sibling of siblings) await store.publish(sibling, [shared], t1);
    expect(await store.read(key)).toBeNull();
    await store.publish(key, [shared, titleOnly], t1);
    expect((await store.read(key))?.targets).toEqual([shared, titleOnly]);
    await store.publish(key, [titleOnly], t2);
    expect((await store.read(key))?.targets).toEqual([titleOnly]);
    for (const sibling of siblings) expect((await store.read(sibling))?.targets).toEqual([shared]);
    expect(await makeModelRouterStore().getModel(key.routerId, titleOnly.id)).toBeNull();
  });

  test("a failed revision inherits no targets and differs from a complete empty set", async () => {
    const store = makeRouterInventoryStore();
    const key = newKey();
    const revision = { ...key, configurationRevision: "r2" };
    await store.publish(key, [shared], t1);
    const keyWithExtraFields = { ...revision, targets: [shared], lastSuccessfulSyncAt: t1 };
    await store.recordFailure(keyWithExtraFields, "unavailable", t1);
    expect(await store.read(revision)).toEqual({
      targets: null, lastSuccessfulSyncAt: null, lastAttemptAt: t1, lastError: "unavailable",
    });
    await store.publish(revision, [], t2);
    expect(await store.read(revision)).toEqual({
      targets: [], lastSuccessfulSyncAt: t2, lastAttemptAt: t2, lastError: null,
    });
  });

  test("preserves the last complete set on failure and rejects stale attempts", async () => {
    const store = makeRouterInventoryStore();
    const key = newKey();
    await store.publish(key, [titleOnly], t2);
    await store.recordFailure(key, "truncated", t3);
    await store.publish(key, [shared], t1);
    await store.publish(key, [], t3);
    expect(await store.read(key)).toEqual({
      targets: [titleOnly], lastSuccessfulSyncAt: t2, lastAttemptAt: t3, lastError: "truncated",
    });
  });

  test("rejects missing targets and blank or duplicate IDs before changing a complete set", async () => {
    const store = makeRouterInventoryStore();
    const key = newKey();
    const exact = { ...shared, id: " A/Model " };
    await store.publish(key, [shared, exact], t1);
    await expect(store.publish(key, [shared, { ...shared, label: "Other" }], t2)).rejects.toThrow();
    await expect(store.publish(key, [{ ...shared, id: " " }], t3)).rejects.toThrow();
    const incomplete = [shared];
    incomplete.length = 2;
    await expect(store.publish(key, incomplete, t3)).rejects.toThrow();
    expect(await store.read(key)).toEqual({
      targets: [shared, exact], lastSuccessfulSyncAt: t1, lastAttemptAt: t1, lastError: null,
    });
  });

  test("ignores delayed failures and tied attempts and stores only declared fields", async () => {
    const store = makeRouterInventoryStore();
    const key = newKey();
    const extra = { ...shared, privateNote: "excluded" };
    await store.publish(key, [extra], t2);
    await store.recordFailure(key, "late", t1);
    await store.recordFailure(key, "tied", t2);
    await store.publish(key, [], t2);
    expect(await store.read(key)).toEqual({
      targets: [shared], lastSuccessfulSyncAt: t2, lastAttemptAt: t2, lastError: null,
    });
  });

  test("a second connection sees only committed sets", async () => {
    const second = makeRouterInventoryStore();
    const key = newKey();
    await second.publish(key, [shared], t1);
    await getDb().transaction(async (tx) => {
      await makeRouterInventoryStore(tx).publish(key, [titleOnly], t2);
      expect((await second.read(key))?.targets).toEqual([shared]);
    });
    expect((await second.read(key))?.targets).toEqual([titleOnly]);
  });

  test("Postgres rejects blank keys, non-arrays and inconsistent success timestamps", async () => {
    const { routerId, configurationRevision, operation } = newKey();
    for (const row of [
      [routerId, " ", operation, null, null],
      [routerId, configurationRevision, "\t", null, null],
      [routerId, configurationRevision, operation, "{}", t1],
      [routerId, configurationRevision, operation, "[]", null],
      [routerId, configurationRevision, operation, null, t1],
    ]) {
      await expect(getPool().query(
        `INSERT INTO router_inventory
          (router_id, configuration_revision, operation, targets, last_successful_sync_at, last_attempt_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [...row, t1],
      )).rejects.toMatchObject({ code: "23514" });
    }
  });
});
