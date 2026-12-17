import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "pg";

const readinessTest = "./src/__tests__/model-router-rollout.test.ts";
const textTest = "./src/__tests__/router-text-rollout.test.ts";
const discoveryTest = "./src/__tests__/router-discovery-rollout.test.ts";
const settingsTest = "./src/__tests__/router-settings-rollout.test.ts";
const panelTest = "web/src/components/settings/ModelRoutersPanel.rollout.test.tsx";
const installOptions = { stdio: "inherit", timeout: 180_000, killSignal: "SIGKILL" } as const;

function git(...args: string[]): string {
  return execFileSync("git", args, { encoding: "utf8", timeout: 30_000 }).trim();
}

function prepareBaseline(root: string, revision: string, tmp: string, testFile: string) {
  const archive = join(tmp, "baseline.tar");
  const paths = ["orchestrator/", "crates/engram-egress-proxy/policy/google-credential-denylist.json"];
  const sources = ["orchestrator/src/rpc/model-routers.ts"];
  if (testFile === textTest) sources.push("orchestrator/src/db/router-inventory.ts");
  if (testFile === discoveryTest || testFile === textTest) {
    sources.push("orchestrator/src/model-routers/catalog.ts", "orchestrator/src/db/model-routers.ts");
  }
  if (testFile === settingsTest) {
    paths.push("web/");
    sources.push("web/src/components/settings/ModelRoutersPanel.tsx");
  }
  git("-C", root, "archive", "--format=tar", "-o", archive, revision, "--", ...paths);
  execFileSync("tar", ["-xf", archive, "-C", tmp], { timeout: 30_000 });
  for (const source of sources) {
    if (realpathSync(join(tmp, source)) === realpathSync(join(root, source))) {
      throw new Error(`baseline and candidate paths must differ for ${source}`);
    }
  }
  const baseline = join(tmp, "orchestrator");
  execFileSync("bun", ["install", "--frozen-lockfile"], { cwd: baseline, ...installOptions });
  copyFileSync(join(root, "orchestrator", testFile), join(baseline, testFile));
  if (testFile === settingsTest) {
    execFileSync("pnpm", ["install", "--frozen-lockfile"], { cwd: join(tmp, "web"), ...installOptions });
    copyFileSync(join(root, panelTest), join(tmp, panelTest));
  }
}

async function runPhases(baseline: string, candidate: string, testFile: string, databaseUrl: string, client: Client) {
  const schema = `router_test_${crypto.randomUUID().replaceAll("-", "")}`;
  await client.query(`CREATE SCHEMA ${schema}`);
  try {
    const tables = ["router_model", "router_model_policy", "router_sync_state"];
    if (testFile === textTest) tables.push("router_inventory");
    for (const table of tables) {
      await client.query(`CREATE TABLE ${schema}.${table} (LIKE public.${table} INCLUDING ALL)`);
    }
    // LIKE INCLUDING ALL omits foreign keys.
    await client.query(`
      ALTER TABLE ${schema}.router_model_policy
      ADD CONSTRAINT router_model_policy_model_fk
      FOREIGN KEY (router_id, model_id)
      REFERENCES ${schema}.router_model (router_id, model_id) ON DELETE CASCADE
    `);
    await client.query(`CREATE TABLE ${schema}.fixture_key (generation integer NOT NULL, host text NOT NULL)`);
    await client.query(`INSERT INTO ${schema}.fixture_key VALUES (0, 'us.openrouter.ai')`);

    const settings = testFile === settingsTest;
    // The settings test can run the panel and service from different revisions.
    const phases = [
      ["seed", baseline, baseline],
      ["upgrade", candidate, baseline],
      ["edit", baseline, candidate],
      ["rotate", candidate, candidate],
      ["rollback", baseline, baseline],
    ];
    if (testFile === textTest) phases.push(["recover", candidate, candidate]);
    for (const [phase, revision, settingsService] of phases) {
      const output = execFileSync("bun", ["test", testFile], {
        cwd: join(settings ? settingsService : revision, "orchestrator"),
        timeout: 60_000,
        killSignal: "SIGKILL",
        env: {
          ...process.env,
          ORCHESTRATOR_DATABASE_URL: databaseUrl,
          ROUTER_TEST_SCHEMA: schema,
          ROUTER_TEST_PHASE: phase,
          ROUTER_TEST_WEB: settings ? join(revision, "web") : undefined,
        },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "inherit"],
      });
      process.stdout.write(output);
      const marker = settings ? "router-settings" : "router-rollout";
      if (!output.split(/\r?\n/).includes(`${marker} ${phase} passed`)) {
        throw new Error(`missing result for ${phase}`);
      }
    }
  } finally {
    await client.query(`DROP SCHEMA ${schema} CASCADE`);
  }
}

export async function runRollout(
  base: string,
  databaseUrl: string,
  settingsBase = "",
  discovery = process.env.ROUTER_DISCOVERY_ROLLOUT === "1",
): Promise<void> {
  if (Boolean(base) === Boolean(settingsBase) || !databaseUrl) {
    throw new Error("set ORCHESTRATOR_DATABASE_URL and exactly one of ROUTER_BASE_REV or ROUTER_SETTINGS_BASE_REV");
  }
  const modes = [
    settingsBase && settingsTest,
    discovery && discoveryTest,
    process.env.ROUTER_INVENTORY_ROLLOUT === "1" && readinessTest,
    process.env.ROUTER_TEXT_ROLLOUT === "1" && textTest,
  ].filter(Boolean);
  if (modes.length > 1) throw new Error("cannot combine router rollout modes");
  const testFile = modes[0] || readinessTest;
  const root = git("rev-parse", "--show-toplevel");
  const revision = git("rev-parse", "--verify", "--end-of-options", `${settingsBase || base}^{commit}`);
  const head = git("rev-parse", "HEAD");
  const dirty = git("status", "--porcelain") !== "";
  console.log(`router-rollout baseline ${revision} candidate ${head}${dirty ? " (uncommitted changes)" : ""}`);
  if (revision === head) throw new Error("baseline and candidate revisions must differ");

  const tmp = mkdtempSync(join(tmpdir(), "router-rollout-"));
  try {
    prepareBaseline(root, revision, tmp, testFile);
    const client = new Client({ connectionString: databaseUrl });
    try {
      await client.connect();
      await runPhases(tmp, root, testFile, databaseUrl, client);
    } finally {
      await client.end();
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  await runRollout(
    process.env.ROUTER_BASE_REV ?? "",
    process.env.ORCHESTRATOR_DATABASE_URL ?? "",
    process.env.ROUTER_SETTINGS_BASE_REV,
  );
}
