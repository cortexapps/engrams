import { describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/node-postgres";

import { makeIntegrationConnectionStore } from "../db/integration-connections.ts";
import { readLegacyOpenRouter } from "../db/legacy-openrouter.ts";
import * as schema from "../db/schema.ts";
import { withTitleDatabase } from "./title-database.ts";

describe.skipIf(!process.env.ORCHESTRATOR_DATABASE_URL)("original decision capture", () => {
  test("one open control starts without a host and cannot close until a host is set", async () => {
    await withTitleDatabase(async (pool) => {
      const file = Bun.file(
        new URL("../../drizzle/0116_legacy_decision_capture.sql", import.meta.url),
      );
      await pool.query(await file.text());
      const db = drizzle(pool, { schema });
      const control = schema.legacyDecisionCapture;
      const initial = [{ singleton: true, closed: false, configurationRevision: null }];
      expect(await db.select().from(control)).toEqual(initial);
      expect(await db.select().from(schema.backgroundModelGrant)).toEqual([]);
      await expect(
        pool.query("INSERT INTO legacy_decision_capture (singleton, closed) VALUES (true, false)"),
      ).rejects.toMatchObject({ code: "23505" });
      await expect(
        pool.query("UPDATE legacy_decision_capture SET closed = NULL"),
      ).rejects.toMatchObject({ code: "23502" });
      for (const change of ["singleton = false", "closed = true"]) {
        await expect(
          pool.query(`UPDATE legacy_decision_capture SET ${change}`),
        ).rejects.toMatchObject({ code: "23514" });
      }
      for (const revision of [
        "",
        " ",
        " revision",
        "revision\t",
        "\u00a0revision",
        "revision\ufeff",
      ]) {
        await expect(
          pool.query("UPDATE legacy_decision_capture SET configuration_revision = $1", [revision]),
        ).rejects.toMatchObject({ code: "23514" });
      }
      const pin = { closed: true, configurationRevision: "openrouter:v1:openrouter.ai" };
      await expect(
        db.transaction(async (tx) => {
          await tx.update(control).set(pin);
          expect(await tx.select().from(control)).toEqual([{ singleton: true, ...pin }]);
          tx.rollback();
        }),
      ).rejects.toThrow("Rollback");
      expect(await db.select().from(control)).toEqual(initial);
    });
  });

  test("reads the default host from the supplied database or transaction", async () => {
    await withTitleDatabase(async (pool) => {
      const db = drizzle(pool, { schema });
      const globalRouter = {
        routerId: "openrouter",
        host: "openrouter.ai",
        configurationRevision: "openrouter:v1:openrouter.ai",
      };
      expect(await readLegacyOpenRouter(db)).toEqual(globalRouter);
      await db.transaction(async (tx) => {
        const store = makeIntegrationConnectionStore(tx);
        const row = await store.ensureDefault("openrouter", "Router");
        for (const host of ["openrouter.ai", "us.openrouter.ai", "eu.openrouter.ai"]) {
          await store.setConfig(row.id, { metadata: {}, settings: { api_host: host } });
          expect(await readLegacyOpenRouter(tx)).toEqual({
            routerId: "openrouter",
            host,
            configurationRevision: `openrouter:v1:${host}`,
          });
        }
        expect(await readLegacyOpenRouter(db)).toEqual(globalRouter);
      });
      expect((await readLegacyOpenRouter(db)).host).toBe("eu.openrouter.ai");
    });
  });

  test("rejects invalid raw settings without exposing the stored value", async () => {
    await withTitleDatabase(async (pool) => {
      const db = drizzle(pool, { schema });
      await makeIntegrationConnectionStore(db).ensureDefault("openrouter", "Router");
      for (const config of [
        null,
        JSON.stringify({ settings: { api_host: "us.openrouter.ai" } }),
        { api_host: "us.openrouter.ai" },
        { settings: { unknown: "private" } },
        { settings: { api_host: null } },
        { settings: { api_host: " eu.openrouter.ai" } },
        { settings: { api_host: "private.invalid" } },
      ]) {
        await pool.query("UPDATE integration_connection SET config = $1", [JSON.stringify(config)]);
        await expect(readLegacyOpenRouter(db)).rejects.toThrow(
          /^Cannot read the original OpenRouter configuration\.$/,
        );
      }
    });
  });
});
