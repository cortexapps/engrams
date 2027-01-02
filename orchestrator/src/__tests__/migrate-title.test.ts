import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { drizzle } from "drizzle-orm/node-postgres";
import type { Pool } from "pg";

import { makeIntegrationConnectionStore } from "../db/integration-connections.ts";
import * as schema from "../db/schema.ts";
import { withTitleDatabase } from "./title-database.ts";

const usage = {
  code: 1,
  stdout: "",
  stderr: "Usage: bun src/db/migrate-title.ts capture|verify\n",
};
const failure = {
  code: 1,
  stdout: "",
  stderr: "Cannot confirm the original title configuration.\n",
};
const granted = { code: 0, stdout: "Title permission is granted.\n", stderr: "" };
const revoked = { code: 0, stdout: "Title permission is revoked.\n", stderr: "" };

function run(url: string, args: string[], env: Record<string, string> = {}) {
  const child = Bun.spawnSync(
    [process.execPath, "--no-env-file", "src/db/migrate-title.ts", ...args],
    {
      cwd: resolve(import.meta.dir, "../.."),
      env: { NODE_ENV: "test", ORCHESTRATOR_DATABASE_URL: url, ...env },
      timeout: 5_000,
      killSignal: "SIGKILL",
    },
  );
  expect(child.signalCode).toBeUndefined();
  return { code: child.exitCode, stdout: child.stdout.toString(), stderr: child.stderr.toString() };
}

async function expectEmpty(pool: Pool) {
  for (const table of [
    "legacy_title_binding",
    "background_model_grant",
    "integration_connection",
    "router_model_policy",
  ]) {
    expect((await pool.query(`SELECT * FROM ${table}`)).rows).toEqual([]);
  }
}

test("a missing database URL gives a fixed error", () => {
  expect(run("", ["capture"])).toEqual(failure);
});

describe.skipIf(!process.env.ORCHESTRATOR_DATABASE_URL)("title migration command", () => {
  test("requires exactly one verb and cannot verify before capture", async () => {
    await withTitleDatabase(async (pool, url) => {
      for (const args of [[], ["private-argument"], ["capture", "verify"], ["verify", ""]]) {
        expect(run(url, args)).toEqual(usage);
      }
      expect(run(url, ["verify"])).toEqual(failure);
      await expectEmpty(pool);
    });
  }, 15_000);

  test("capture and verification report the current grant and preserve a revocation", async () => {
    await withTitleDatabase(async (pool, url) => {
      expect(run(url, ["capture"])).toEqual(granted);
      expect(run(url, ["capture"])).toEqual(granted);
      expect(run(url, ["verify"])).toEqual(granted);
      const read = "SELECT state, revision FROM background_model_grant";
      expect((await pool.query(read)).rows).toEqual([{ state: "granted", revision: 1 }]);
      await pool.query("UPDATE background_model_grant SET state = 'revoked', revision = 2");
      expect(run(url, ["verify"])).toEqual(revoked);
      expect(run(url, ["capture"])).toEqual(revoked);
      expect((await pool.query(read)).rows).toEqual([{ state: "revoked", revision: 2 }]);
      expect((await pool.query("SELECT * FROM integration_connection")).rows).toEqual([]);
      expect((await pool.query("SELECT * FROM router_model_policy")).rows).toEqual([]);
    });
  }, 15_000);

  test("a host change stops both verbs without a new grant or a settings change", async () => {
    await withTitleDatabase(async (pool, url) => {
      expect(run(url, ["capture"])).toEqual(granted);
      const connections = makeIntegrationConnectionStore(drizzle(pool, { schema }));
      const row = await connections.ensureDefault("openrouter", "Private connection");
      const saved = await connections.setConfig(row.id, {
        settings: { api_host: "eu.openrouter.ai" },
      });
      if (!saved) throw new Error("Cannot set the test host.");
      expect(run(url, ["verify"])).toEqual(failure);
      expect(run(url, ["capture"])).toEqual(failure);
      expect(await connections.list()).toEqual([saved]);
      expect(
        (await pool.query("SELECT configuration_revision FROM background_model_grant")).rows,
      ).toEqual([{ configuration_revision: "openrouter:v1:openrouter.ai" }]);
    });
  }, 15_000);

  test("configuration and database errors stay private and leave no grant", async () => {
    await withTitleDatabase(async (pool, url) => {
      expect(run(url, ["capture"], { ORCHESTRATOR_PORT: "private-port" })).toEqual(failure);
      const unavailable = new URL(url);
      const options = unavailable.searchParams.get("options");
      unavailable.searchParams.set("options", `${options} -c private_sentinel=invalid`);
      expect(run(unavailable.toString(), ["capture"])).toEqual(failure);
      await pool.query(
        "ALTER TABLE legacy_title_binding ADD CONSTRAINT private_sentinel CHECK (false)",
      );
      expect(run(url, ["capture"])).toEqual(failure);
      await expectEmpty(pool);
    });
  }, 15_000);
});
