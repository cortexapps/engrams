import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";

const orchestratorDir = join(import.meta.dir, "..", "..");
const drizzleDir = join(orchestratorDir, "drizzle");
const databaseUrl = process.env["ORCHESTRATOR_DATABASE_URL"];
const ledger = "drizzle.__drizzle_migrations";

for (const history of [
  "fresh",
  "common",
  "child",
  "upstream",
  "mcp",
  "partial",
  "partial-upstream",
]) {
  test.skipIf(!databaseUrl)(
    `upgrades the ${history} migration history without changing applied SQL`,
    async () => {
      const name = `mcp_upgrade_${crypto.randomUUID().replaceAll("-", "")}`;
      const admin = new Pool({ connectionString: databaseUrl, max: 1 });
      const url = new URL(databaseUrl!);
      url.pathname = `/${name}`;
      const connectionString = url.toString();
      const pool = new Pool({ connectionString, max: 1 });
      const upstreamFolder = await mkdtemp(join(tmpdir(), "engram-upstream-migrations-"));
      try {
        await admin.query(`create database "${name}"`);
        const journal = JSON.parse(
          await readFile(join(drizzleDir, "meta", "_journal.json"), "utf8"),
        ) as {
          entries: { idx: number; when: number; tag: string }[];
        };
        const child = journal.entries.find(
          (entry) => entry.tag === "0116_automation_session_child_role",
        )!;
        const upstream = {
          ...child,
          idx: 101,
          tag: "0101_automation_session_child_role",
        };
        expect(upstream.when).toBe(1795115737039);
        const oidc = journal.entries.find((entry) => entry.tag === "0117_generic_oidc_issuer")!;
        const issuer = { ...oidc, idx: 102, tag: "0102_generic_oidc_issuer" };
        expect(issuer.when).toBe(1796672044322);
        const entries = history === "fresh" ? [] : journal.entries.slice(0, 101);
        if (history === "mcp") entries.push(...journal.entries.slice(101, 117));
        if (history.startsWith("partial")) entries.push(...journal.entries.slice(101, 106));
        if (history === "child" || history.endsWith("upstream")) entries.push(upstream);
        if (history.endsWith("upstream")) entries.push(issuer);
        await mkdir(join(upstreamFolder, "meta"));
        await writeFile(join(upstreamFolder, "meta", "_journal.json"), JSON.stringify({ entries }));
        for (const entry of entries) {
          const tag = entry === upstream ? child.tag : entry === issuer ? oidc.tag : entry.tag;
          await symlink(join(drizzleDir, `${tag}.sql`), join(upstreamFolder, `${entry.tag}.sql`));
        }
        if (entries.length) await migrate(drizzle(pool), { migrationsFolder: upstreamFolder });
        const applied = async () =>
          (await pool.query(`select hash, created_at from ${ledger} order by created_at`)).rows;
        const before = entries.length ? await applied() : [];
        const expected = readMigrationFiles({ migrationsFolder: drizzleDir }).map(
          ({ hash, folderMillis }) => ({ hash, created_at: String(folderMillis) }),
        );
        expect(journal.entries.map(({ idx }) => idx)).toEqual(journal.entries.map((_, i) => i));
        const run = () =>
          Bun.spawnSync([process.execPath, "run", "migrate"], {
            cwd: orchestratorDir,
            env: { ...process.env, ORCHESTRATOR_DATABASE_URL: connectionString },
          });

        if (history === "common") {
          await pool.query("insert into connector (provider, config) values ('mcp', '{}')");
          const custom = run();
          expect(custom.exitCode).toBe(1);
          expect(custom.stderr.toString()).toContain(
            "custom connector uses the reserved provider key mcp",
          );
          expect(await applied()).toEqual(before);
          await pool.query("delete from connector where provider = 'mcp'");
          await pool.query(`insert into integration_connection (id, alias, provider, display_name)
              values ('custom', 'custom', 'mcp', 'Custom')`);
          const orphan = run();
          expect(orphan.exitCode).toBe(1);
          expect(orphan.stderr.toString()).toContain(
            "existing connection uses the reserved provider key mcp",
          );
          expect(await applied()).toEqual(before);
          expect(
            (await pool.query("delete from integration_connection where id = 'custom'")).rowCount,
          ).toBe(1);
        }
        if (history === "mcp") {
          await pool.query(
            `insert into integration_connection (id, alias, provider, display_name, config)
              values ('managed', 'managed', 'mcp', 'Managed', $1)`,
            [
              {
                endpoint: "https://tools.example/mcp",
                zone: "public",
                auth: { kind: "api_key", secretRef: "" },
              },
            ],
          );
        }
        if (history === "upstream") {
          for (const [entry, hash] of [
            [upstream, "014fbc7a977d5c1e47a5e4692943c1354513931fe7ba62716290e59b87011bb6"],
            [issuer, "924ed69463b4ac8f04c2540c85ef5441d6c96d84706a97281a9242771f9d4cfb"],
          ] as const) {
            const record = before.find((row) => row.created_at === String(entry.when));
            expect(record?.hash).toBe(hash);
            await pool.query(`update ${ledger} set hash = 'unexpected' where created_at = $1`, [
              entry.when,
            ]);
            const stale = run();
            expect(stale.exitCode).toBe(1);
            expect(stale.stderr.toString()).toContain(
              `Unexpected migration record at ${entry.when}`,
            );
            await pool.query(`update ${ledger} set hash = $1 where created_at = $2`, [
              record.hash,
              entry.when,
            ]);
            expect(await applied()).toEqual(before);
          }

          await pool.query("create table mcp_discovery_admission (id text)");
          const failure = run();
          expect(failure.exitCode).toBe(1);
          expect(failure.stderr.toString()).toContain(
            'relation "mcp_discovery_admission" already exists',
          );
          expect(await applied()).toEqual(before);
          expect(
            (await pool.query("select to_regclass('public.mcp_admission') as table_name")).rows,
          ).toEqual([{ table_name: null }]);
          await pool.query("drop table mcp_discovery_admission");
        }
        const success = run();
        expect(success.exitCode, success.stderr.toString()).toBe(0);
        const after = await applied();
        expect(after).toEqual(expected);
        if (history === "mcp") {
          expect(
            (
              await pool.query(
                "select config->>'zone' as zone from integration_connection where id = 'managed'",
              )
            ).rows,
          ).toEqual([{ zone: "public" }]);
        }
        expect(
          after.filter((row) => before.some((old) => old.created_at === row.created_at)),
        ).toEqual(before);
        expect(
          (await pool.query("select generic_oidc_issuer from integration_connection limit 0"))
            .fields[0]?.name,
        ).toBe("generic_oidc_issuer");
        expect(
          (await pool.query("select to_regclass('public.mcp_discovery_admission') as table_name"))
            .rows,
        ).toEqual([{ table_name: "mcp_discovery_admission" }]);
        expect(run().exitCode).toBe(0);
        expect(await applied()).toEqual(after);
      } finally {
        await pool.end();
        try {
          await admin.query(`drop database if exists "${name}"`);
        } finally {
          await admin.end();
          await rm(upstreamFolder, { recursive: true, force: true });
        }
      }
    },
    60_000,
  );
}
