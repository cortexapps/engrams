import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "pg";

const testFile = "./src/__tests__/model-router-rollout.test.ts";

function git(...args: string[]): string {
  return execFileSync("git", args, { encoding: "utf8" }).trim();
}

function prepareBaseline(root: string, revision: string, tmp: string): string {
  const archive = join(tmp, "baseline.tar");
  git("-C", root, "archive", "--format=tar", "-o", archive, revision, "--",
    "orchestrator/", "crates/engram-egress-proxy/policy/google-credential-denylist.json");
  execFileSync("tar", ["-xf", archive, "-C", tmp]);
  const baseline = join(tmp, "orchestrator");
  const service = "orchestrator/src/rpc/model-routers.ts";
  if (realpathSync(join(tmp, service)) === realpathSync(join(root, service))) {
    throw new Error("router service paths must differ");
  }
  execFileSync("bun", ["install", "--frozen-lockfile"], { cwd: baseline, stdio: "inherit" });
  copyFileSync(join(root, "orchestrator", testFile), join(baseline, testFile));
  return baseline;
}

async function runPhases(baseline: string, candidate: string, databaseUrl: string, client: Client) {
  const schema = `router_test_${crypto.randomUUID().replaceAll("-", "")}`;
  await client.query(`CREATE SCHEMA ${schema}`);
  try {
    for (const table of ["router_model", "router_model_policy", "router_sync_state"]) {
      await client.query(`CREATE TABLE ${schema}.${table} (LIKE public.${table} INCLUDING ALL)`);
    }
    // LIKE INCLUDING ALL omits foreign keys.
    await client.query(`
      ALTER TABLE ${schema}.router_model_policy
      ADD CONSTRAINT router_model_policy_model_fk
      FOREIGN KEY (router_id, model_id)
      REFERENCES ${schema}.router_model (router_id, model_id) ON DELETE CASCADE
    `);
    await client.query(`CREATE TABLE ${schema}.fixture_key (generation integer NOT NULL)`);
    await client.query(`INSERT INTO ${schema}.fixture_key VALUES (0)`);

    for (const [phase, cwd] of [
      ["seed", baseline],
      ["upgrade", candidate],
      ["edit", baseline],
      ["rotate", candidate],
      ["rollback", baseline],
    ]) {
      const output = execFileSync("bun", ["test", testFile], {
        cwd,
        env: {
          ...process.env,
          ORCHESTRATOR_DATABASE_URL: databaseUrl,
          ROUTER_TEST_SCHEMA: schema,
          ROUTER_TEST_PHASE: phase,
        },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "inherit"],
      });
      process.stdout.write(output);
      if (!output.split(/\r?\n/).includes(`router-rollout ${phase} passed`)) {
        throw new Error(`missing result for ${phase}`);
      }
    }
  } finally {
    await client.query(`DROP SCHEMA ${schema} CASCADE`);
  }
}

export async function runRollout(base: string, databaseUrl: string): Promise<void> {
  if (!base || !databaseUrl) throw new Error("ROUTER_BASE_REV and ORCHESTRATOR_DATABASE_URL are required");
  const root = git("rev-parse", "--show-toplevel");
  const revision = git("rev-parse", "--verify", "--end-of-options", `${base}^{commit}`);
  const head = git("rev-parse", "HEAD");
  const dirty = git("status", "--porcelain") !== "";
  console.log(`router-rollout baseline ${revision} candidate ${head}${dirty ? " (uncommitted changes)" : ""}`);
  if (revision === head) throw new Error("baseline and candidate revisions must differ");

  const tmp = mkdtempSync(join(tmpdir(), "router-rollout-"));
  try {
    const baseline = prepareBaseline(root, revision, tmp);
    const client = new Client({ connectionString: databaseUrl });
    try {
      await client.connect();
      await runPhases(baseline, join(root, "orchestrator"), databaseUrl, client);
    } finally {
      await client.end();
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  await runRollout(process.env.ROUTER_BASE_REV ?? "", process.env.ORCHESTRATOR_DATABASE_URL ?? "");
}
