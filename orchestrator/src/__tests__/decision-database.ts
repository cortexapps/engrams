import { drizzle } from "drizzle-orm/node-postgres";
import type { Pool } from "pg";

import type { getDb } from "../db/client.ts";
import * as schema from "../db/schema.ts";
import { withTitleDatabase } from "./title-database.ts";

type Database = ReturnType<typeof getDb>;

export async function withDecisions(run: (db: Database, pool: Pool, url: string) => Promise<void>) {
  await withTitleDatabase(async (pool, url) => {
    for (const table of ["automation", "automation_version", "automation_run"]) {
      await pool.query(`CREATE TABLE ${table} (LIKE public.${table} INCLUDING ALL)`);
    }
    for (const migration of ["0112_legacy_decision_grant", "0116_legacy_decision_capture"]) {
      await pool.query(
        await Bun.file(new URL(`../../drizzle/${migration}.sql`, import.meta.url)).text(),
      );
    }
    await run(drizzle(pool, { schema }), pool, url);
  });
}
