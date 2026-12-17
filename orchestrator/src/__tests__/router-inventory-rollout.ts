import { expect } from "bun:test";
import { drizzle } from "drizzle-orm/node-postgres";
import type { Client } from "pg";

import { makeRouterInventoryStore } from "../db/router-inventory.ts";
import * as schema from "../db/schema.ts";

const key = { routerId: "openrouter", configurationRevision: "rev-a", operation: "generate_text" };
const title = { id: "a/no-tools", label: "Title", protocols: ["text"], features: [] };

export async function exerciseInventory(client: Client, phase: "upgrade" | "rotate"): Promise<void> {
  const store = makeRouterInventoryStore(drizzle(client, { schema }));
  if (phase === "upgrade") {
    const { rows } = await client.query("SHOW search_path");
    expect(rows[0].search_path).toMatch(/^router_test_[0-9a-f]{32}$/);
    expect(rows[0].search_path).toBe(process.env.ROUTER_TEST_SCHEMA);
    const migration = Bun.file(new URL("../../drizzle/0108_router_inventory.sql", import.meta.url));
    await client.query(await migration.text());
    await store.publish(key, [title], new Date("2026-12-16T00:00:01Z"));
    expect(await store.read({ ...key, configurationRevision: "rev-b" })).toBeNull();
  } else {
    expect((await store.read(key))?.targets).toEqual([title]);
    await store.publish(key, [{ ...title, label: "Updated" }], new Date("2026-12-16T00:00:02Z"));
  }
}
