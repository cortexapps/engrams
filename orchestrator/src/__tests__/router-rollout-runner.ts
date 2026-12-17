import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "pg";

const { ROUTER_BASE_REV: base, ORCHESTRATOR_DATABASE_URL: connectionString } = process.env;
if (!base || !/^[0-9a-f]{40}$/.test(base) || !connectionString) {
  throw new Error("Set ROUTER_BASE_REV and ORCHESTRATOR_DATABASE_URL");
}

const current = join(import.meta.dir, "../../..");
const previous = mkdtempSync(join(tmpdir(), "router-rollout-"));
const catalog = "src/__tests__/model-router-rollout.test.ts";
const sessions = "src/__tests__/session-route-rollout.test.ts";
const settings = "src/__tests__/router-settings-rollout.test.ts";
const panel = "web/src/components/settings/ModelRoutersPanel.rollout.test.tsx";
const db = new Client({ connectionString });

function prepare(revision: string) {
  const archive = join(previous, "baseline.tar");
  execFileSync("git", [
    "-C", current, "archive", "-o", archive, revision,
    "orchestrator", "web", "crates/engram-egress-proxy/policy/google-credential-denylist.json",
  ]);
  execFileSync("tar", ["-xf", archive, "-C", previous]);
  for (const [dir, command] of [["orchestrator", "bun"], ["web", "pnpm"]]) {
    execFileSync(command, ["install", "--frozen-lockfile"], {
      cwd: join(previous, dir), stdio: "inherit", timeout: 180_000,
    });
  }
  for (const file of [panel, ...[settings, catalog, sessions].map(file => "orchestrator/" + file)]) {
    copyFileSync(join(current, file), join(previous, file));
  }
}

async function exercise(file: string, marker: string) {
  const schema = "router_test_" + crypto.randomUUID().replaceAll("-", "");
  await db.query("CREATE SCHEMA " + schema);
  try {
    // LIKE omits foreign keys. Start each test with the columns from the previous release.
    await db.query(`SET search_path TO ${schema}`);
    await db.query(file === sessions ? `
      CREATE TABLE task (LIKE public.task INCLUDING ALL);
      CREATE TABLE task_session (LIKE public.task_session INCLUDING ALL);
      ALTER TABLE task_session DROP COLUMN session_route, DROP COLUMN worker_launch,
        ADD FOREIGN KEY (task_id) REFERENCES task (id) ON DELETE CASCADE;
    ` : `
      CREATE TABLE router_model (LIKE public.router_model INCLUDING ALL);
      CREATE TABLE router_model_policy (LIKE public.router_model_policy INCLUDING ALL);
      ALTER TABLE router_model_policy ADD FOREIGN KEY (router_id, model_id)
        REFERENCES router_model (router_id, model_id) ON DELETE CASCADE;
      CREATE TABLE router_sync_state (LIKE public.router_sync_state INCLUDING ALL);
      CREATE TABLE fixture_key (generation integer NOT NULL, host text NOT NULL);
      INSERT INTO fixture_key VALUES (0, 'us.openrouter.ai');
    `);
    function run(phase: string, service: string, web = service) {
      const output = execFileSync("bun", ["test", "./" + file], {
        cwd: join(service, "orchestrator"),
        env: {
          ...process.env,
          ROUTER_TEST_SCHEMA: schema,
          ROUTER_TEST_PHASE: phase,
          ROUTER_TEST_WEB: file === settings ? join(web, "web") : undefined,
        },
        timeout: 60_000,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "inherit"],
      });
      if (!output.split(/\r?\n/).includes(`${marker} ${phase} passed`)) {
        throw new Error(`Missing result for ${marker} ${phase}`);
      }
      process.stdout.write(output);
    }
    run("seed", previous);
    if (file === settings) {
      run("upgrade", previous, current);
      run("edit", current, previous);
    } else {
      if (file === catalog) {
        await db.query(await Bun.file(join(current, "orchestrator/drizzle/0108_router_inventory.sql")).text());
      }
      run("upgrade", current);
      run("edit", previous);
    }
    if (file !== sessions) run("rotate", current);
    run("rollback", previous);
    if (file !== settings) run("recover", current);
  } finally {
    await db.query("DROP SCHEMA " + schema + " CASCADE");
  }
}

try {
  prepare(base);
  await db.connect();
  await exercise(catalog, "router-rollout");
  await exercise(settings, "router-settings");
  await exercise(sessions, "session-route");
} finally {
  await db.end();
  rmSync(previous, { recursive: true, force: true });
}
