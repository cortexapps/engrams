import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { eq, sql } from "drizzle-orm";

import { SLACK_BRAIN_BUILTIN_KEY } from "../automations/builtins/slack-brain.ts";
import { registerEngineBlocks } from "../automations/engine/blocks/index.ts";
import { validateDefinition } from "../automations/engine/definition.ts";
import { makeAutomationStore } from "../db/automations.ts";
import type { getDb } from "../db/client.ts";
import { makeIntegrationConnectionStore } from "../db/integration-connections.ts";
import {
  automationRun,
  backgroundModelGrant,
  integrationConnection,
  legacyDecisionCapture as control,
  legacyDecisionGrant as grant,
  routerModelPolicy,
} from "../db/schema.ts";
import { withDecisions } from "./decision-database.ts";

const usage = {
  code: 1,
  stdout: "",
  stderr: "Usage: bun src/db/migrate-decisions.ts capture|verify\n",
};
const failure = {
  code: 1,
  stdout: "",
  stderr: "Cannot confirm the original automation decisions.\n",
};
const verified = { code: 0, stdout: "Verified the original automation decisions.\n", stderr: "" };
const empty = { code: 0, stdout: "No automations to check.\n", stderr: "" };

async function run(url: string, args: string[], env: Record<string, string> = {}) {
  const child = Bun.spawn(
    [process.execPath, "--no-env-file", "src/db/migrate-decisions.ts", ...args],
    {
      cwd: resolve(import.meta.dir, "../.."),
      env: { NODE_ENV: "test", ORCHESTRATOR_DATABASE_URL: url, ...env },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 5_000,
      killSignal: "SIGKILL",
    },
  );
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  expect(child.signalCode).toBeNull();
  return { code, stdout, stderr };
}

test("checks the verb and argument count before configuration", async () => {
  for (const args of [[], ["private-id"], ["capture", "--all"], ["verify", "private-id"]]) {
    expect(await run("", args, { ORCHESTRATOR_PORT: "private-port" })).toEqual(usage);
  }
}, 15_000);

test("a missing database or an invalid URL gives a fixed error", async () => {
  expect(await run("", ["capture"])).toEqual(failure);
  expect(await run("postgres://a:private-password@127.0.0.1:invalid/db", ["verify"])).toEqual(
    failure,
  );
}, 15_000);

type Database = ReturnType<typeof getDb>;
const revision = "openrouter:v1:openrouter.ai";
registerEngineBlocks();
const workflow = validateDefinition({
  engine: 1,
  trigger: { kind: "manual" },
  inputsSchema: [],
  settings: { endSessionsOnFinish: false },
  blocks: [
    {
      id: "route",
      type: "decide",
      tunable: ["state"],
      config: {
        state: "private-text",
        model: "a/private-model",
        questions: { keep: { type: "yes_no", instructions: "Keep?" } },
      },
    },
  ],
});

function create(db: Database, id: string, builtinKey?: string, definition = workflow) {
  return makeAutomationStore(db).create(
    {
      id,
      name: "Workflow",
      description: "",
      enabled: false,
      definition,
      nextFireAt: null,
      builtinKey,
      kind: builtinKey ? "builtin" : "user",
    },
    null,
  );
}

// Block the first grant read or write after the command has read the graph.
async function changeDuringPass(
  db: Database,
  url: string,
  verb: "capture" | "verify",
  change: (tx: Database, pid: number) => Promise<unknown>,
) {
  const { result } = await db.transaction(async (tx) => {
    await tx.execute(sql`LOCK TABLE ${grant} IN ACCESS EXCLUSIVE MODE`);
    const result = run(url, [verb]);
    const deadline = performance.now() + 3000;
    while (performance.now() < deadline) {
      const waits = await tx.execute<{ pid: number }>(sql`
        SELECT pid FROM pg_locks
        WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))
      `);
      if (waits.rows.length) {
        await change(tx, waits.rows[0].pid);
        return { result };
      }
    }
    throw new Error("The command did not reach the grant table.");
  });
  return result;
}

describe.skipIf(!process.env.ORCHESTRATOR_DATABASE_URL)("decision migration command", () => {
  test("configuration and connection errors leave the control open and unpinned", async () => {
    await withDecisions(async (db, _pool, url) => {
      await create(db, "private-id");
      expect(await run(url, ["capture"], { ORCHESTRATOR_PORT: "private-port" })).toEqual(failure);
      const unavailable = new URL(url);
      unavailable.searchParams.set(
        "options",
        unavailable.searchParams.get("options") + " -c private_sentinel=invalid",
      );
      expect(await run(unavailable.toString(), ["capture"])).toEqual(failure);
      // The driver can print a fixed advisory for this TLS mode.
      unavailable.searchParams.set("sslmode", "require");
      unavailable.password = "private-password";
      const tls = await run(unavailable.toString(), ["verify"]);
      expect(tls.code).toBe(failure.code);
      expect(tls.stdout).toBe("");
      expect(tls.stderr.endsWith(failure.stderr)).toBe(true);
      if (tls.stderr !== failure.stderr) {
        expect(tls.stderr).toMatch(/^\(node:\d+\) Warning: SECURITY WARNING: The SSL modes /);
      }
      expect(tls.stderr).not.toMatch(/postgres(ql)?:\/\/|private|title_binding_/);
      expect(await run(url.replace(/^postgres(ql)?:/, "https:"), ["capture"])).toEqual(failure);
      expect(await db.select().from(control)).toEqual([
        { singleton: true, closed: false, configurationRevision: null },
      ]);
      expect(await db.select().from(grant)).toEqual([]);
    });
  }, 15_000);

  test("a lost connection during a transaction reports only the fixed error", async () => {
    await withDecisions(async (db, _pool, url) => {
      await create(db, "private-id");
      const child = new URL(url);
      const name = `private-${crypto.randomUUID()}`;
      child.searchParams.set("application_name", name);
      const result = await changeDuringPass(db, child.toString(), "capture", async (tx, pid) => {
        const stopped = await tx.execute(sql`
          SELECT pg_terminate_backend(pid) AS terminated FROM pg_stat_activity
          WHERE datname = current_database() AND application_name = ${name}
            AND pid = ${pid} AND pg_backend_pid() = ANY(pg_blocking_pids(pid))
        `);
        expect(stopped.rows).toEqual([{ terminated: true }]);
      });
      expect(result).toEqual(failure);
      expect(await db.select().from(control)).toEqual([
        { singleton: true, closed: false, configurationRevision: null },
      ]);
      expect(await db.select().from(grant)).toEqual([]);
    });
  }, 15_000);

  test("an empty pass checks the control without pinning a host or opening capture", async () => {
    await withDecisions(async (db, _pool, url) => {
      expect(await run(url, ["capture"])).toEqual(empty);
      expect(await run(url, ["verify"])).toEqual(empty);
      expect(await db.select().from(control)).toEqual([
        { singleton: true, closed: false, configurationRevision: null },
      ]);
      await db.update(control).set({ closed: true, configurationRevision: revision });
      expect(await run(url, ["capture"])).toEqual(failure);
      expect(await run(url, ["verify"])).toEqual(empty);
      await db.delete(control);
      expect(await run(url, ["capture"])).toEqual(failure);
      expect(await run(url, ["verify"])).toEqual(failure);
      expect(await db.select().from(backgroundModelGrant)).toEqual([]);
      expect(await db.select().from(integrationConnection)).toEqual([]);
    });
  }, 15_000);

  test("captures disabled, archived and built-in workflows and a pending run, preserving revocation", async () => {
    await withDecisions(async (db, _pool, url) => {
      const store = makeAutomationStore(db);
      await create(db, "builtin", SLACK_BRAIN_BUILTIN_KEY);
      await create(db, "disabled");
      await create(db, "archived");
      await store.archive("archived");
      await db.insert(automationRun).values({
        id: "private-run",
        automationId: "disabled",
        status: "pending",
        trigger: { source: "manual" },
      });
      await store.saveVersion("disabled", workflow, null);
      await store.setBlockOverrides("disabled", { route: { state: "new" } });
      await db.insert(backgroundModelGrant).values({
        routerId: "openrouter",
        modelId: "a/private-model",
        purpose: "decision",
        state: "revoked",
        configurationRevision: revision,
        revision: 2,
      });
      const before = await db.select().from(backgroundModelGrant);
      expect(await run(url, ["verify"])).toEqual(failure);
      expect(await run(url, ["capture"])).toEqual(verified);
      expect(await run(url, ["capture"])).toEqual(verified);
      expect(await run(url, ["verify"])).toEqual(verified);
      const evidence = await db
        .select({ id: grant.automationId, version: grant.version, purpose: grant.purpose })
        .from(grant)
        .orderBy(grant.automationId, grant.version);
      expect(evidence).toEqual([
        { id: "archived", version: 1, purpose: "decision" },
        { id: "builtin", version: 1, purpose: "slack_routing" },
        { id: "disabled", version: 1, purpose: "decision" },
        { id: "disabled", version: 1, purpose: "decision" },
        { id: "disabled", version: 2, purpose: "decision" },
        { id: "disabled", version: 2, purpose: "decision" },
      ]);
      await db.delete(grant).where(eq(grant.automationId, "archived"));
      expect(await run(url, ["verify"])).toEqual(failure);
      expect(await db.select().from(grant)).toHaveLength(5);
      expect(await db.select().from(backgroundModelGrant)).toEqual(before);
      expect(await db.select().from(integrationConnection)).toEqual([]);
      expect(await db.select().from(routerModelPolicy)).toEqual([]);
    });
  }, 15_000);

  test("a missing checkpoint stops the pass after the first commit and permits a retry", async () => {
    await withDecisions(async (db, _pool, url) => {
      await create(db, "z-private");
      await create(db, "a-first");
      const id = "private-checkpoint-" + crypto.randomUUID();
      await db.insert(automationRun).values({
        id,
        automationId: "z-private",
        status: "waiting",
        startedAt: new Date(),
        trigger: { source: "manual" },
      });
      expect(await run(url, ["capture"])).toEqual(failure);
      expect(await db.select({ id: grant.automationId }).from(grant)).toEqual([{ id: "a-first" }]);
      await db.update(automationRun).set({ status: "completed", endedAt: new Date() });
      expect(await run(url, ["capture"])).toEqual(verified);
      expect(await db.select().from(grant)).toHaveLength(2);
      expect(await run(url, ["verify"])).toEqual(verified);
    });
  }, 15_000);

  test("a workflow without decisions pins a host, respects closure and detects host drift", async () => {
    await withDecisions(async (db, _pool, url) => {
      await create(db, "private-id", undefined, { ...workflow, blocks: [] });
      expect(await run(url, ["capture"])).toEqual(verified);
      expect(await db.select().from(grant)).toEqual([]);
      expect(await db.select().from(control)).toEqual([
        { singleton: true, closed: false, configurationRevision: revision },
      ]);
      const connections = makeIntegrationConnectionStore(db);
      const row = await connections.ensureDefault("openrouter", "Router");
      await connections.setConfig(row.id, { settings: { api_host: "eu.openrouter.ai" } });
      expect(await run(url, ["capture"])).toEqual(failure);
      expect(await run(url, ["verify"])).toEqual(failure);
      await connections.setConfig(row.id, { settings: { api_host: "openrouter.ai" } });
      await db.update(control).set({ closed: true });
      expect(await run(url, ["capture"])).toEqual(failure);
      expect(await run(url, ["verify"])).toEqual(verified);
      expect(await db.select().from(control)).toEqual([
        { singleton: true, closed: true, configurationRevision: revision },
      ]);
    });
  }, 15_000);

  for (const verb of ["capture", "verify"] as const) {
    test(`a copy during ${verb} requires another pass`, async () => {
      await withDecisions(async (db, _pool, url) => {
        await create(db, "first");
        if (verb === "verify") expect(await run(url, ["capture"])).toEqual(verified);
        const result = await changeDuringPass(db, url, verb, () => create(db, "copy"));
        expect(result).toEqual(failure);
        expect(await db.select({ id: grant.automationId }).from(grant)).toEqual([{ id: "first" }]);
        expect(await run(url, ["capture"])).toEqual(verified);
        expect(await db.select().from(grant)).toHaveLength(2);
      });
    }, 15_000);
  }

  test("an older writer can add a version after the first read", async () => {
    await withDecisions(async (db, _pool, url) => {
      await create(db, "first");
      const result = await changeDuringPass(db, url, "capture", () =>
        makeAutomationStore(db).saveVersion("first", workflow, null),
      );
      expect(result).toEqual(failure);
      expect(await db.select().from(grant)).toHaveLength(1);
      expect(await run(url, ["capture"])).toEqual(verified);
      expect(await db.select().from(grant)).toHaveLength(2);
    });
  }, 15_000);

  test("a smaller count fails even if all remaining decisions verify", async () => {
    await withDecisions(async (db, _pool, url) => {
      await create(db, "first");
      const store = makeAutomationStore(db);
      await store.setBlockOverrides("first", { route: { state: "new" } });
      const result = await changeDuringPass(db, url, "capture", () =>
        store.setBlockOverrides("first", {}),
      );
      expect(result).toEqual(failure);
      expect(await db.select().from(grant)).toHaveLength(2);
      expect(await run(url, ["verify"])).toEqual(verified);
    });
  }, 15_000);
});
