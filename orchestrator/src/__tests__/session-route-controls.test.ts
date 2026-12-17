import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";

import * as schema from "../db/schema.ts";
import { readSessionRollout } from "../db/session-route-rollout.ts";

const database = process.env.ORCHESTRATOR_DATABASE_URL;

async function withRollout(run: (pool: Pool, url: string) => Promise<void>) {
  if (!database) throw new Error("missing ORCHESTRATOR_DATABASE_URL");
  const name = `route_control_${crypto.randomUUID().replaceAll("-", "")}`;
  const url = new URL(database);
  url.searchParams.set("options", `-c search_path=${name}`);
  const connectionString = url.toString();
  const pool = new Pool({ connectionString, max: 2 });
  try {
    await pool.query(`CREATE SCHEMA ${name}`);
    try {
      expect((await pool.query("SHOW search_path")).rows).toEqual([{ search_path: name }]);
      const migration = Bun.file(
        new URL("../../drizzle/0114_session_route_rollout.sql", import.meta.url),
      );
      await pool.query(await migration.text());
      await run(pool, connectionString);
    } finally {
      await pool.query(`DROP SCHEMA ${name} CASCADE`);
    }
  } finally {
    await pool.end();
  }
}

describe.skipIf(!database)("session route rollout", () => {
  test("control states survive closing admission", async () => {
    await withRollout(async (pool) => {
      const db = drizzle(pool, { schema });
      expect(await readSessionRollout(db)).toEqual({
        active: false,
        admissionOpen: false,
        minimumReader: 0,
      });
      await expect(
        pool.query("INSERT INTO session_route_rollout VALUES (true, false, false, 0)"),
      ).rejects.toMatchObject({ code: "23505" });
      for (const change of [
        "singleton = false",
        "active = true",
        "minimum_reader = 1",
        "minimum_reader = -1",
        "admission_open = true",
      ]) {
        await expect(
          pool.query(`UPDATE session_route_rollout SET ${change}`),
        ).rejects.toMatchObject({ code: "23514" });
      }
      await pool.query(
        "UPDATE session_route_rollout SET active = true, admission_open = true, minimum_reader = 1",
      );
      const locks = [
        "SELECT singleton FROM session_route_rollout FOR UPDATE NOWAIT",
        "SELECT singleton FROM session_route_rollout FOR NO KEY UPDATE NOWAIT",
      ];
      await db.transaction(async (tx) => {
        expect(await readSessionRollout(tx)).toEqual({
          active: true,
          admissionOpen: true,
          minimumReader: 1,
        });
        // The transaction owns one connection. The pool must take another for the writer.
        expect(
          (await pool.query("SELECT singleton FROM session_route_rollout FOR SHARE NOWAIT"))
            .rowCount,
        ).toBe(1);
        for (const lock of locks) {
          await expect(pool.query(lock)).rejects.toMatchObject({ code: "55P03" });
        }
      });
      for (const lock of locks) expect((await pool.query(lock)).rowCount).toBe(1);
      await pool.query("UPDATE session_route_rollout SET admission_open = false");
      expect(await readSessionRollout(db)).toEqual({
        active: true,
        admissionOpen: false,
        minimumReader: 1,
      });
      await pool.query("DELETE FROM session_route_rollout");
      await expect(readSessionRollout(db)).rejects.toThrow("Session route control is invalid");
      await pool.query("DROP TABLE session_route_rollout");
      await expect(readSessionRollout(db)).rejects.toMatchObject({ cause: { code: "42P01" } });
    });
  });

  test.each([false, true])("level 2 permits reading with admission_open = %p", async (open) => {
    await withRollout(async (pool) => {
      await pool.query(
        "UPDATE session_route_rollout SET active = true, admission_open = $1, minimum_reader = 2",
        [open],
      );
      expect(await readSessionRollout(drizzle(pool, { schema }))).toEqual({
        active: true,
        admissionOpen: open,
        minimumReader: 2,
      });
    });
  });

  test("the reader rejects duplicate and invalid controls without database constraints", async () => {
    await withRollout(async (pool) => {
      const db = drizzle(pool, { schema });
      await pool.query("ALTER TABLE session_route_rollout RENAME TO original");
      await pool.query("CREATE TABLE session_route_rollout AS TABLE original");
      await pool.query("INSERT INTO session_route_rollout TABLE original");
      await expect(readSessionRollout(db)).rejects.toThrow("Session route control is invalid");
      await pool.query("DELETE FROM session_route_rollout");
      await pool.query("INSERT INTO session_route_rollout VALUES (true, false, true, 0)");
      await expect(readSessionRollout(db)).rejects.toThrow("Session route control is invalid");
    });
  });

  test("a future minimum stops the real entry point before work", async () => {
    await withRollout(async (pool, url) => {
      await pool.query("UPDATE session_route_rollout SET active = true, minimum_reader = 3");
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
        /^error: Session routes require a newer orchestrator$/m,
      );
    });
  }, 15_000);
});
