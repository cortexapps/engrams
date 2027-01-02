import { describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";

import { makeBackgroundModelGrantStore } from "../db/background-model-grants.ts";
import { makeIntegrationConnectionStore } from "../db/integration-connections.ts";
import { captureLegacyTitle, verifyLegacyTitle } from "../db/legacy-title-binding.ts";
import * as schema from "../db/schema.ts";
import { withTitleDatabase } from "./title-database.ts";

const key = {
  purpose: "title",
  routerId: "openrouter",
  modelId: "deepseek/deepseek-v4-flash",
  configurationRevision: "openrouter:v1:openrouter.ai",
} as const;
const granted = { key, state: "granted", revision: 1 } as const;
const failure = /^Cannot confirm the original title configuration\.$/;

describe.skipIf(!process.env.ORCHESTRATOR_DATABASE_URL)("original title default", () => {
  test("only one binding can reference the exact title grant", async () => {
    await withTitleDatabase(async (pool) => {
      const db = drizzle(pool, { schema });
      const insert = "INSERT INTO legacy_title_binding VALUES (true, $1, $2, $3, $4)";
      await expect(pool.query(insert, Object.values(key))).rejects.toMatchObject({ code: "23503" });
      await captureLegacyTitle(db);
      await expect(pool.query(insert, Object.values(key))).rejects.toMatchObject({ code: "23505" });
      for (const change of [
        "singleton = false",
        "purpose = 'decision'",
        "router_id = 'other'",
        "model_id = 'other'",
      ]) {
        await expect(pool.query(`UPDATE legacy_title_binding SET ${change}`)).rejects.toMatchObject(
          { code: "23514" },
        );
      }
      await expect(
        pool.query("UPDATE legacy_title_binding SET configuration_revision = 'other'"),
      ).rejects.toMatchObject({ code: "23503" });
      await expect(pool.query("DELETE FROM background_model_grant")).rejects.toMatchObject({
        code: "23503",
      });
    });
  });

  test("verification requires capture and concurrent captures leave other policies intact", async () => {
    await withTitleDatabase(async (pool) => {
      const db = drizzle(pool, { schema });
      const grants = makeBackgroundModelGrantStore(db);
      const decision = { ...key, purpose: "decision" } as const;
      const before = await grants.compareAndSet(decision, null, "revoked");
      await db
        .insert(schema.routerModelPolicy)
        .values({ routerId: key.routerId, modelId: key.modelId, enabled: false });
      const policies = await db.select().from(schema.routerModelPolicy);
      await expect(verifyLegacyTitle(db)).rejects.toThrow(failure);
      expect(await grants.read(key)).toBeNull();
      expect(await Promise.all([captureLegacyTitle(db), captureLegacyTitle(db)])).toEqual([
        granted,
        granted,
      ]);
      expect(await captureLegacyTitle(db)).toEqual(granted);
      expect(await verifyLegacyTitle(db)).toEqual(granted);
      expect(await db.select().from(schema.integrationConnection)).toEqual([]);
      expect(await db.select().from(schema.routerModelPolicy)).toEqual(policies);
      expect(await grants.read(decision)).toEqual(before);
      expect(await db.select().from(schema.backgroundModelGrant)).toHaveLength(2);
      expect(await db.select().from(schema.legacyTitleBinding)).toEqual([
        { singleton: true, ...key },
      ]);
    });
  });

  for (const host of ["us.openrouter.ai", "eu.openrouter.ai"]) {
    test(`keeps ${host} and refuses host drift`, async () => {
      await withTitleDatabase(async (pool) => {
        const db = drizzle(pool, { schema });
        const connections = makeIntegrationConnectionStore(db);
        const row = await connections.ensureDefault("openrouter", "Router");
        await connections.setConfig(row.id, {
          metadata: { value: 1 },
          settings: { api_host: host },
        });
        const original = { ...key, configurationRevision: `openrouter:v1:${host}` };
        expect(await captureLegacyTitle(db)).toEqual({ ...granted, key: original });
        await connections.setConfig(row.id, {});
        await expect(verifyLegacyTitle(db)).rejects.toThrow(failure);
        await expect(captureLegacyTitle(db)).rejects.toThrow(failure);
        expect(await makeBackgroundModelGrantStore(db).read(key)).toBeNull();
        await connections.setConfig(row.id, { settings: { api_host: host } });
        expect(await verifyLegacyTitle(db)).toEqual({ ...granted, key: original });
      });
    });
  }

  test("invalid stored settings cannot select the global host", async () => {
    await withTitleDatabase(async (pool) => {
      const db = drizzle(pool, { schema });
      const connections = makeIntegrationConnectionStore(db);
      const row = await connections.ensureDefault("openrouter", "Router");
      for (const config of [
        null,
        [],
        "invalid",
        "{}",
        JSON.stringify({ settings: { api_host: "eu.openrouter.ai" } }),
        { api_host: "eu.openrouter.ai" },
        { settings: null },
        { settings: [] },
        { settings: "invalid" },
        { settings: { region: "eu" } },
        { settings: { api_host: 42 } },
        { settings: { api_host: "" } },
        { settings: { api_host: "private.invalid" } },
      ]) {
        await pool.query("UPDATE integration_connection SET config = $1", [JSON.stringify(config)]);
        await expect(captureLegacyTitle(db)).rejects.toThrow(failure);
      }
      expect(await makeBackgroundModelGrantStore(db).read(key)).toBeNull();
      await connections.setConfig(row.id, {});
      expect(await captureLegacyTitle(db)).toEqual(granted);
      await connections.setConfig(row.id, { settings: {} });
      expect(await verifyLegacyTitle(db)).toEqual(granted);
      await connections.setConfig(row.id, { settings: { api_host: null } });
      await expect(verifyLegacyTitle(db)).rejects.toThrow(failure);
    });
  });

  test("keeps revocations and revisions before and after capture", async () => {
    await withTitleDatabase(async (pool) => {
      const db = drizzle(pool, { schema });
      const grants = makeBackgroundModelGrantStore(db);
      await grants.compareAndSet(key, null, "granted");
      await grants.compareAndSet(key, 1, "revoked");
      expect(await captureLegacyTitle(db)).toEqual({ key, state: "revoked", revision: 2 });
      await grants.compareAndSet(key, 2, "granted");
      expect(await captureLegacyTitle(db)).toEqual({ key, state: "granted", revision: 3 });
      await grants.compareAndSet(key, 3, "revoked");
      const revoked = { key, state: "revoked", revision: 4 } as const;
      expect(await verifyLegacyTitle(db)).toEqual(revoked);
      expect(await captureLegacyTitle(db)).toEqual(revoked);
    });
  });

  test("reads the revocation that wins the first insert", async () => {
    await withTitleDatabase(async (pool) => {
      const db = drizzle(pool, { schema });
      const { capture } = await db.transaction(async (tx) => {
        await makeBackgroundModelGrantStore(tx).compareAndSet(key, null, "revoked");
        const capture = captureLegacyTitle(db);
        // Commit only once the other transaction waits for this insert.
        const deadline = performance.now() + 1000;
        while (performance.now() < deadline) {
          const waiting = await tx.execute(sql`SELECT 1 FROM pg_locks
            WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`);
          if (waiting.rowCount) return { capture };
        }
        throw new Error("Capture did not wait for the grant");
      });
      const revoked = { key, state: "revoked", revision: 1 } as const;
      expect(await capture).toEqual(revoked);
      expect(await verifyLegacyTitle(db)).toEqual(revoked);
    });
  });

  test("stops waiting for a contended grant and releases the settings lock", async () => {
    await withTitleDatabase(async (pool) => {
      const db = drizzle(pool, { schema });
      await db.transaction(async (tx) => {
        await makeBackgroundModelGrantStore(tx).compareAndSet(key, null, "revoked");
        await expect(captureLegacyTitle(db)).rejects.toThrow(failure);
        await tx.execute(sql`LOCK TABLE integration_connection IN ROW EXCLUSIVE MODE NOWAIT`);
      });
      expect(await db.select().from(schema.legacyTitleBinding)).toEqual([]);
      expect(await captureLegacyTitle(db)).toEqual({ key, state: "revoked", revision: 1 });
    });
  });

  test("a failed binding write rolls back the grant", async () => {
    await withTitleDatabase(async (pool) => {
      const db = drizzle(pool, { schema });
      await pool.query(
        "ALTER TABLE legacy_title_binding ADD CONSTRAINT private_failure CHECK (false)",
      );
      await expect(captureLegacyTitle(db)).rejects.toThrow(failure);
      expect(await makeBackgroundModelGrantStore(db).read(key)).toBeNull();
      expect(await db.select().from(schema.legacyTitleBinding)).toEqual([]);
    });
  });

  test("refuses to race a connection insert or edit", async () => {
    await withTitleDatabase(async (pool) => {
      const db = drizzle(pool, { schema });
      await db.transaction(async (tx) => {
        await makeIntegrationConnectionStore(tx).ensureDefault("openrouter", "Router");
        await expect(captureLegacyTitle(db)).rejects.toThrow(failure);
      });
      expect(await makeBackgroundModelGrantStore(db).read(key)).toBeNull();
      expect(await captureLegacyTitle(db)).toEqual(granted);
      await db.transaction(async (tx) => {
        await tx
          .update(schema.integrationConnection)
          .set({ config: { settings: { api_host: "eu.openrouter.ai" } } });
        await expect(verifyLegacyTitle(db)).rejects.toThrow(failure);
        await expect(captureLegacyTitle(db)).rejects.toThrow(failure);
      });
    });
  });
});
