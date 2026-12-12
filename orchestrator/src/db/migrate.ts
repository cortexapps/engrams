/** Apply committed SQL with the runtime dependencies available to the migration job. */
import { readMigrationFiles } from "drizzle-orm/migrator";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool, type PoolClient } from "pg";

const migrationConfig = { migrationsFolder: "./drizzle" };
const ledger = "drizzle.__drizzle_migrations";
const commonMigration = 1793241391817; // 0100_profile_programmatic_only
const childRoleMigration = 1795115737039; // 0116_automation_session_child_role
const oidcMigration = 1796672044322; // 0117_generic_oidc_issuer

// A custom connector and a managed connection cannot share the provider key.
// A deleted connector can leave a default or named connection behind.
async function checkProviderKey(client: PoolClient, hasMcp: boolean): Promise<void> {
  const {
    rows: [tables],
  } = await client.query<{ connectors: boolean; connections: boolean }>(
    `select to_regclass('connector') is not null as connectors,
            to_regclass('integration_connection') is not null as connections`,
  );
  if (tables?.connectors) {
    const custom = await client.query("select 1 from connector where provider = 'mcp' limit 1");
    if (custom.rowCount) throw new Error("A custom connector uses the reserved provider key mcp");
  }
  if (tables?.connections) {
    const conflict = await client.query(
      `select 1 from integration_connection where provider = 'mcp'
       and (not $1::boolean or is_default or not (config ?& array['endpoint', 'zone', 'auth']))
       limit 1`,
      [hasMcp],
    );
    if (conflict.rowCount)
      throw new Error("An existing connection uses the reserved provider key mcp");
  }
}

// The child-role migration can be present before the MCP migrations. Drizzle
// uses the highest recorded timestamp, so it skips this older range.
async function repairMcpMigrationHistory(pool: Pool): Promise<void> {
  const relation = await pool.query<{ exists: boolean }>(
    "select to_regclass($1) is not null as exists",
    [ledger],
  );
  if (!relation.rows[0]?.exists) return;

  const range = readMigrationFiles(migrationConfig).filter(
    ({ folderMillis }) => folderMillis >= commonMigration && folderMillis <= oidcMigration,
  );
  const hashes = new Map(range.map(({ folderMillis, hash }) => [folderMillis, hash]));
  const mcp = range.filter(
    ({ folderMillis }) => folderMillis > commonMigration && folderMillis < childRoleMigration,
  );

  const client = await pool.connect();
  try {
    await client.query("begin");
    await client.query(`lock table ${ledger} in share row exclusive mode`);
    const { rows } = await client.query<{ created_at: string; hash: string }>(
      `select created_at, hash from ${ledger} where created_at between $1 and $2`,
      [commonMigration, oidcMigration],
    );
    const applied = new Set<number>();
    for (const row of rows) {
      const timestamp = Number(row.created_at);
      if (applied.has(timestamp) || hashes.get(timestamp) !== row.hash) {
        throw new Error(`Unexpected migration record at ${timestamp}`);
      }
      applied.add(timestamp);
    }
    const hasChild = applied.has(childRoleMigration);
    if (
      (applied.size > 0 && !applied.has(commonMigration)) ||
      (applied.has(oidcMigration) && !hasChild)
    ) {
      throw new Error("Missing journal record for the MCP migration history");
    }

    const appliedCount = mcp.filter(({ folderMillis }) => applied.has(folderMillis)).length;
    if (mcp.slice(0, appliedCount).some(({ folderMillis }) => !applied.has(folderMillis))) {
      throw new Error("The applied MCP migrations have a gap in the journal");
    }
    await checkProviderKey(client, appliedCount > 0);
    // Without a newer upstream record, Drizzle applies the suffix itself.
    for (const migration of hasChild ? mcp.slice(appliedCount) : []) {
      for (const statement of migration.sql) {
        await client.query(statement);
      }
      await client.query(`insert into ${ledger} (hash, created_at) values ($1, $2)`, [
        migration.hash,
        migration.folderMillis,
      ]);
    }
    await client.query("commit");
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
  }
}

const url = process.env["ORCHESTRATOR_DATABASE_URL"];
if (!url) {
  console.error("orchestrator migrate: ORCHESTRATOR_DATABASE_URL is not set — cannot connect");
  process.exit(1);
}

const pool = new Pool({
  connectionString: url,
  max: 1,
  connectionTimeoutMillis: 10_000,
});

try {
  await repairMcpMigrationHistory(pool);
  await migrate(drizzle(pool), migrationConfig);
  console.log("orchestrator migrate: schema up to date");
} catch (err) {
  console.error("orchestrator migrate: FAILED", err);
  process.exitCode = 1;
} finally {
  await pool.end();
}
