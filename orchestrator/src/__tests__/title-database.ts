import { Pool } from "pg";

export async function withTitleDatabase(run: (pool: Pool, url: string) => Promise<void>) {
  const database = process.env.ORCHESTRATOR_DATABASE_URL;
  if (!database) throw new Error("missing ORCHESTRATOR_DATABASE_URL");
  const name = `title_binding_${crypto.randomUUID().replaceAll("-", "")}`;
  const url = new URL(database);
  url.searchParams.set("options", `-c search_path=${name}`);
  const connectionString = url.toString();
  const pool = new Pool({ connectionString, max: 3 });
  try {
    await pool.query(`CREATE SCHEMA ${name}`);
    try {
      const { rows } = await pool.query("SHOW search_path");
      if (rows[0].search_path !== name) throw new Error("Unexpected title test schema");
      for (const table of [
        "connector",
        "integration_connection",
        "router_model_policy",
        "router_inventory",
      ]) {
        await pool.query(`CREATE TABLE ${table} (LIKE public.${table} INCLUDING ALL)`);
      }
      for (const migration of [
        "0111_background_model_grant",
        "0115_legacy_title_binding",
        "0117_title_route_rollout",
      ]) {
        const file = Bun.file(new URL(`../../drizzle/${migration}.sql`, import.meta.url));
        await pool.query(await file.text());
      }
      await run(pool, connectionString);
    } finally {
      await pool.query(`DROP SCHEMA ${name} CASCADE`);
    }
  } finally {
    await pool.end();
  }
}
