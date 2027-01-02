import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { drizzle } from "drizzle-orm/node-postgres";
import type { Pool } from "pg";

import * as schema from "../db/schema.ts";
import { readSessionRollout, readTitleRollout } from "../db/route-rollout.ts";
import { withTitleDatabase } from "./title-database.ts";

async function withRollout(run: (pool: Pool, url: string) => Promise<void>) {
  await withTitleDatabase(async (pool, url) => {
    const file = Bun.file(new URL("../../drizzle/0114_session_route_rollout.sql", import.meta.url));
    await pool.query(await file.text());
    await run(pool, url);
  });
}

for (const [name, table, read, level, defaults] of [
  ["Session", "session_route_rollout", readSessionRollout, 2, {}],
  ["Title", "title_route_rollout", readTitleRollout, 1, { enabled: true }],
] as const) {
  const invalid = `${name} route control is invalid`;
  const future = `${name} routes require a newer orchestrator`;
  describe.skipIf(!process.env.ORCHESTRATOR_DATABASE_URL)(`${name} route rollout`, () => {
    test("starts inactive and preserves every supported level when admission closes", async () => {
      await withRollout(async (pool) => {
        const db = drizzle(pool, { schema });
        expect(await read(db)).toEqual({
          active: false,
          admissionOpen: false,
          minimumReader: 0,
          ...defaults,
        });
        await expect(pool.query(`INSERT INTO ${table} TABLE ${table}`)).rejects.toMatchObject({
          code: "23505",
        });
        for (let minimumReader = 1; minimumReader <= level; minimumReader++) {
          for (const admissionOpen of [true, false]) {
            await pool.query(
              `UPDATE ${table} SET active=true, minimum_reader=$1, admission_open=$2`,
              [minimumReader, admissionOpen],
            );
            expect(await read(db)).toEqual({
              active: true,
              admissionOpen,
              minimumReader,
              ...defaults,
            });
          }
        }
      });
    });

    test("a shared lock blocks writers until commit", async () => {
      await withRollout(async (pool) => {
        const db = drizzle(pool, { schema });
        await pool.query(`UPDATE ${table} SET active=true, admission_open=true, minimum_reader=1`);
        const writers = ["UPDATE", "NO KEY UPDATE"].map(
          (lock) => `SELECT singleton FROM ${table} FOR ${lock} NOWAIT`,
        );
        await db.transaction(async (tx) => {
          expect((await read(tx)).admissionOpen).toBe(true);
          expect(
            (await pool.query(`SELECT singleton FROM ${table} FOR SHARE NOWAIT`)).rowCount,
          ).toBe(1);
          for (const writer of writers)
            await expect(pool.query(writer)).rejects.toMatchObject({ code: "55P03" });
        });
        for (const writer of writers) expect((await pool.query(writer)).rowCount).toBe(1);
      });
    });

    test("constraints and the reader each reject invalid states", async () => {
      await withRollout(async (pool) => {
        const db = drizzle(pool, { schema });
        const changes = [
          "singleton=false",
          "active=true",
          "minimum_reader=1",
          "minimum_reader=-1",
          "admission_open=true",
          "active=true, minimum_reader=-1",
          ...["singleton", "active", "admission_open", "minimum_reader"].map(
            (field) => `${field}=NULL`,
          ),
        ];
        for (const change of changes) {
          await expect(pool.query(`UPDATE ${table} SET ${change}`)).rejects.toMatchObject({
            code: change.endsWith("NULL") ? "23502" : "23514",
          });
        }
        await pool.query(`ALTER TABLE ${table} RENAME TO original`);
        await expect(read(db)).rejects.toMatchObject({ cause: { code: "42P01" } });
        await pool.query(`CREATE TABLE ${table} AS TABLE original WITH NO DATA`);
        await expect(read(db)).rejects.toThrow(invalid);
        for (const change of changes) {
          await pool.query(`INSERT INTO ${table} TABLE original; UPDATE ${table} SET ${change}`);
          await expect(read(db)).rejects.toThrow(invalid);
          await pool.query(`DELETE FROM ${table}`);
        }
        await pool.query(
          `INSERT INTO ${table} TABLE original; INSERT INTO ${table} TABLE original`,
        );
        await expect(read(db)).rejects.toThrow(invalid);
        await pool.query(`DELETE FROM ${table}; INSERT INTO ${table} TABLE original;
          ALTER TABLE ${table} ALTER COLUMN minimum_reader TYPE text;
          UPDATE ${table} SET active=true, minimum_reader='1x'`);
        await expect(read(db)).rejects.toThrow(invalid);
      });
    });

    test("a future minimum stops the real entry point before work", async () => {
      await withRollout(async (pool, url) => {
        await pool.query(`UPDATE ${table} SET active=true,minimum_reader=$1`, [level + 1]);
        await expect(read(drizzle(pool, { schema }))).rejects.toThrow(future);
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
        expect(child.stderr.toString().split("\n")).toContain(`error: ${future}`);
      });
    }, 15_000);
  });
}

describe.skipIf(!process.env.ORCHESTRATOR_DATABASE_URL)("title route rollout", () => {
  test("titles can only be disabled after activation, independently of admission", async () => {
    await withTitleDatabase(async (pool) => {
      const db = drizzle(pool, { schema });
      await expect(
        pool.query("UPDATE title_route_rollout SET enabled=false"),
      ).rejects.toMatchObject({ code: "23514" });
      await expect(pool.query("UPDATE title_route_rollout SET enabled=NULL")).rejects.toMatchObject(
        { code: "23502" },
      );
      for (const admissionOpen of [true, false]) {
        await pool.query(
          "UPDATE title_route_rollout SET active=true, minimum_reader=1, admission_open=$1, enabled=false",
          [admissionOpen],
        );
        expect(await readTitleRollout(db)).toEqual({
          active: true,
          admissionOpen,
          minimumReader: 1,
          enabled: false,
        });
      }
      await pool.query(
        "ALTER TABLE title_route_rollout RENAME TO original; CREATE TABLE title_route_rollout AS TABLE original",
      );
      for (const change of ["enabled=NULL", "active=false, minimum_reader=0, enabled=false"]) {
        await pool.query(`UPDATE title_route_rollout SET ${change}`);
        await expect(readTitleRollout(db)).rejects.toThrow("Title route control is invalid");
      }
    });
  });
});
