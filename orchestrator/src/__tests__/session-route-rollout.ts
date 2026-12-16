import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "pg";

const candidate = join(import.meta.dir, "../..");
const testFile = "./src/__tests__/session-route-rollout.test.ts";

function prepareBaseline(revision: string, tmp: string) {
  const archive = join(tmp, "baseline.tar");
  execFileSync("git", [
    "-C", join(candidate, ".."), "archive", "-o", archive, revision, "--",
    "orchestrator/", "crates/engram-egress-proxy/policy/google-credential-denylist.json",
  ]);
  execFileSync("tar", ["-xf", archive, "-C", tmp]);
  const baseline = join(tmp, "orchestrator");
  execFileSync("bun", ["install", "--frozen-lockfile"], { cwd: baseline, stdio: "inherit" });
  copyFileSync(join(candidate, testFile), join(baseline, testFile));
  return baseline;
}

async function runPhases(client: Client, baseline: string) {
  const namespace = `session_route_test_${crypto.randomUUID().replaceAll("-", "")}`;
  await client.query("SET search_path TO pg_catalog");
  await client.query(`CREATE SCHEMA ${namespace}`);
  try {
    // LIKE copies keys and defaults with INCLUDING ALL, but omits foreign keys.
    await client.query(`
      CREATE TABLE ${namespace}.task (LIKE public.task INCLUDING ALL);
      CREATE TABLE ${namespace}.task_session (LIKE public.task_session INCLUDING ALL);
      ALTER TABLE ${namespace}.task_session
        DROP COLUMN session_route,
        DROP COLUMN worker_launch,
        ADD FOREIGN KEY (task_id) REFERENCES ${namespace}.task (id) ON DELETE CASCADE;
    `);

    for (const [phase, cwd] of [
      ["seed", baseline],
      ["upgrade", candidate],
      ["edit", baseline],
      ["rollback", baseline],
      ["recover", candidate],
    ]) {
      const output = execFileSync("bun", ["test", testFile], {
        cwd,
        env: { ...process.env, SESSION_ROUTE_SCHEMA: namespace, SESSION_ROUTE_PHASE: phase },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "inherit"],
      });
      if (!output.split(/\r?\n/).includes(`session-route ${phase} passed`)) {
        throw new Error(`missing result for ${phase}`);
      }
      process.stdout.write(output);
    }
  } finally {
    await client.query(`DROP SCHEMA ${namespace} CASCADE`);
  }
}

const { SESSION_ROUTE_BASE_REV, ORCHESTRATOR_DATABASE_URL } = process.env;
if (!SESSION_ROUTE_BASE_REV || !/^[0-9a-f]{40}$/.test(SESSION_ROUTE_BASE_REV)) {
  throw new Error("SESSION_ROUTE_BASE_REV must be a full commit SHA");
}
if (!ORCHESTRATOR_DATABASE_URL) throw new Error("missing ORCHESTRATOR_DATABASE_URL");

const tmp = mkdtempSync(join(tmpdir(), "session-route-"));
try {
  const baseline = prepareBaseline(SESSION_ROUTE_BASE_REV, tmp);
  const client = new Client({ connectionString: ORCHESTRATOR_DATABASE_URL });
  try {
    await client.connect();
    await runPhases(client, baseline);
  } finally {
    await client.end();
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
