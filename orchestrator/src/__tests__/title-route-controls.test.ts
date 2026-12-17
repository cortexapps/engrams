import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { drizzle } from "drizzle-orm/node-postgres";

import * as schema from "../db/schema.ts";
import { readTitleRollout } from "../db/title-route-rollout.ts";
import { withTitleDatabase } from "./title-database.ts";

describe.skipIf(!process.env.ORCHESTRATOR_DATABASE_URL)("title route rollout", () => {
  test("starts with legacy titles and closes admission independently", async () => {
    await withTitleDatabase(async (pool) => {
      const db = drizzle(pool, { schema });
      expect(await readTitleRollout(db)).toEqual({
        active: false,
        admissionOpen: false,
        minimumReader: 0,
        enabled: true,
      });
      await expect(
        pool.query("INSERT INTO title_route_rollout TABLE title_route_rollout"),
      ).rejects.toMatchObject({ code: "23505" });
      for (const change of [
        "singleton = false",
        "active = true",
        "minimum_reader = 1",
        "minimum_reader = -1",
        "admission_open = true",
        "enabled = false",
      ]) {
        await expect(pool.query(`UPDATE title_route_rollout SET ${change}`)).rejects.toMatchObject({
          code: "23514",
        });
      }
      for (const field of ["singleton", "active", "admission_open", "minimum_reader", "enabled"]) {
        await expect(
          pool.query(`UPDATE title_route_rollout SET ${field} = NULL`),
        ).rejects.toMatchObject({ code: "23502" });
      }
      for (const admissionOpen of [true, false]) {
        for (const enabled of [true, false]) {
          await pool.query(
            "UPDATE title_route_rollout SET active = true, minimum_reader = 1, admission_open = $1, enabled = $2",
            [admissionOpen, enabled],
          );
          expect(await readTitleRollout(db)).toEqual({
            active: true,
            admissionOpen,
            minimumReader: 1,
            enabled,
          });
        }
      }
    });
  });

  test("holds a shared admission lock", async () => {
    await withTitleDatabase(async (pool) => {
      const db = drizzle(pool, { schema });
      const writer = "SELECT singleton FROM title_route_rollout FOR NO KEY UPDATE NOWAIT";
      await db.transaction(async (tx) => {
        await readTitleRollout(tx);
        expect(
          (await pool.query("SELECT singleton FROM title_route_rollout FOR SHARE NOWAIT")).rowCount,
        ).toBe(1);
        await expect(pool.query(writer)).rejects.toMatchObject({ code: "55P03" });
      });
      expect((await pool.query(writer)).rowCount).toBe(1);
    });
  });

  test("refuses invalid controls and a future reader level", async () => {
    await withTitleDatabase(async (pool) => {
      const db = drizzle(pool, { schema });
      const invalid = "Title route control is invalid";
      await pool.query("UPDATE title_route_rollout SET active = true, minimum_reader = 2");
      await expect(readTitleRollout(db)).rejects.toThrow(
        "Title routes require a newer orchestrator",
      );
      await pool.query("DROP TABLE title_route_rollout");
      await expect(readTitleRollout(db)).rejects.toMatchObject({ cause: { code: "42P01" } });
      await pool.query(`CREATE TABLE title_route_rollout (
        singleton boolean, active boolean, admission_open boolean, minimum_reader integer, enabled boolean
      )`);
      await expect(readTitleRollout(db)).rejects.toThrow(invalid);
      for (const values of [
        "(true, false, false, 0, true), (true, false, false, 0, true)",
        "(false, false, false, 0, true)",
        "(null, false, false, 0, true)",
        "(true, null, false, 0, true)",
        "(true, false, null, 0, true)",
        "(true, true, false, null, true)",
        "(true, true, true, 1, null)",
        "(true, false, true, 0, true)",
        "(true, false, false, 0, false)",
        "(true, false, false, 1, true)",
        "(true, true, false, 0, true)",
        "(true, true, false, -1, true)",
      ]) {
        await pool.query(`INSERT INTO title_route_rollout VALUES ${values}`);
        await expect(readTitleRollout(db)).rejects.toThrow(invalid);
        await pool.query("DELETE FROM title_route_rollout");
      }
      await pool.query("ALTER TABLE title_route_rollout ALTER COLUMN minimum_reader TYPE text");
      await pool.query("INSERT INTO title_route_rollout VALUES (true, true, false, '1x', true)");
      await expect(readTitleRollout(db)).rejects.toThrow(invalid);
    });
  });

  test("a future title minimum stops the real entry point before work", async () => {
    await withTitleDatabase(async (pool, url) => {
      const migration = Bun.file(
        new URL("../../drizzle/0114_session_route_rollout.sql", import.meta.url),
      );
      await pool.query(await migration.text());
      await pool.query("UPDATE title_route_rollout SET active = true, minimum_reader = 2");
      const child = Bun.spawnSync([process.execPath, "--no-env-file", "src/index.ts"], {
        cwd: resolve(import.meta.dir, "../.."),
        env: {
          NODE_ENV: "test",
          ORCHESTRATOR_DATABASE_URL: url,
          CONTROL_PLANE_HTTP_URL: "http://127.0.0.1:1",
          CONTROL_PLANE_GRPC_URL: "http://127.0.0.1:1",
        },
        timeout: 10_000,
        killSignal: "SIGKILL",
      });
      expect(child.signalCode).toBeUndefined();
      expect(child.exitCode).toBeGreaterThan(0);
      expect(child.stderr.toString()).toMatch(
        /^error: Title routes require a newer orchestrator$/m,
      );
    });
  }, 15_000);
});
