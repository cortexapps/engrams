import { describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { Pool } from "pg";

import { SLACK_BRAIN_BUILTIN_KEY } from "../automations/builtins/slack-brain.ts";
import { registerEngineBlocks } from "../automations/engine/blocks/index.ts";
import { validateDefinition } from "../automations/engine/definition.ts";
import { effectiveDefinition, makeAutomationStore } from "../db/automations.ts";
import type { getDb } from "../db/client.ts";
import { makeIntegrationConnectionStore } from "../db/integration-connections.ts";
import { captureLegacyDecisions, verifyLegacyDecisions } from "../db/legacy-decision-capture.ts";
import { readLegacyOpenRouter } from "../db/legacy-openrouter.ts";
import * as schema from "../db/schema.ts";
import { canonicalHash } from "../integrations/grants.ts";
import { withTitleDatabase } from "./title-database.ts";

const { legacyDecisionGrant: grant, legacyDecisionCapture: control, automationRun } = schema;
const revision = "openrouter:v1:openrouter.ai";
type Database = ReturnType<typeof getDb>;

async function withDecisions(run: (db: Database, pool: Pool) => Promise<void>) {
  await withTitleDatabase(async (pool) => {
    for (const table of ["automation", "automation_version", "automation_run"]) {
      await pool.query(`CREATE TABLE ${table} (LIKE public.${table} INCLUDING ALL)`);
    }
    for (const migration of ["0112_legacy_decision_grant", "0116_legacy_decision_capture"]) {
      await pool.query(
        await Bun.file(new URL(`../../drizzle/${migration}.sql`, import.meta.url)).text(),
      );
    }
    await run(drizzle(pool, { schema }), pool);
  });
}

registerEngineBlocks();
const config = { state: "text", questions: { keep: { type: "yes_no", instructions: "Keep?" } } };
const workflow = validateDefinition({
  engine: 1,
  trigger: { kind: "manual" },
  inputsSchema: [],
  settings: { endSessionsOnFinish: false },
  blocks: [
    {
      id: "choose",
      type: "code",
      config: { source: 'export default () => "a/first"', mode: "value" },
      tunable: ["source"],
    },
    { id: "route", type: "decide", config },
    { id: "literal", type: "decide", config: { ...config, model: "a/model" } },
    {
      id: "computed",
      type: "decide",
      config: { ...config, model: { $ref: "steps.choose.value" } },
    },
    { id: "expression", type: "decide", config: { ...config, model: "a/${{ inputs.name }}" } },
  ],
});
const overrides = { choose: { source: 'export default () => "a/current"' } };
const noCheckpoint = async () => {
  throw new Error("Unexpected checkpoint");
};

function create(db: Database, definition = workflow, builtinKey?: string) {
  return makeAutomationStore(db).create(
    {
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

function addRun(db: Database, automationId: string, id: string, status: "pending" | "waiting") {
  return db.insert(automationRun).values({
    automationId,
    id,
    status,
    trigger: { source: "manual" },
    startedAt: status === "pending" ? null : new Date(),
  });
}

async function rejected(
  operation: Promise<unknown>,
  message = "Cannot confirm the original automation decisions.",
) {
  const error = await operation.catch((e: unknown) => e);
  expect(error).toBeInstanceOf(Error);
  if (error instanceof Error) {
    expect(error.message).toBe(message);
    expect(error.cause).toBeUndefined();
  }
}

describe.skipIf(!process.env.ORCHESTRATOR_DATABASE_URL)("original decision capture", () => {
  test("one open control starts without a host and cannot close until a host is set", async () => {
    await withDecisions(async (db, pool) => {
      const initial = [{ singleton: true, closed: false, configurationRevision: null }];
      expect(await db.select().from(control)).toEqual(initial);
      expect(await db.select().from(schema.backgroundModelGrant)).toEqual([]);
      await expect(
        pool.query("INSERT INTO legacy_decision_capture (singleton, closed) VALUES (true, false)"),
      ).rejects.toMatchObject({ code: "23505" });
      await expect(
        pool.query("UPDATE legacy_decision_capture SET closed = NULL"),
      ).rejects.toMatchObject({ code: "23502" });
      for (const change of ["singleton = false", "closed = true"]) {
        await expect(
          pool.query(`UPDATE legacy_decision_capture SET ${change}`),
        ).rejects.toMatchObject({ code: "23514" });
      }
      for (const revision of [
        "",
        " ",
        " revision",
        "revision\t",
        "\u00a0revision",
        "revision\ufeff",
      ]) {
        await expect(
          pool.query("UPDATE legacy_decision_capture SET configuration_revision = $1", [revision]),
        ).rejects.toMatchObject({ code: "23514" });
      }
      const pin = { closed: true, configurationRevision: "openrouter:v1:openrouter.ai" };
      await expect(
        db.transaction(async (tx) => {
          await tx.update(control).set(pin);
          expect(await tx.select().from(control)).toEqual([{ singleton: true, ...pin }]);
          tx.rollback();
        }),
      ).rejects.toThrow("Rollback");
      expect(await db.select().from(control)).toEqual(initial);
    });
  });

  test("reads the default host from the supplied database or transaction", async () => {
    await withTitleDatabase(async (pool) => {
      const db = drizzle(pool, { schema });
      const globalRouter = {
        routerId: "openrouter",
        host: "openrouter.ai",
        configurationRevision: "openrouter:v1:openrouter.ai",
      };
      expect(await readLegacyOpenRouter(db)).toEqual(globalRouter);
      await db.transaction(async (tx) => {
        const store = makeIntegrationConnectionStore(tx);
        const row = await store.ensureDefault("openrouter", "Router");
        for (const host of ["openrouter.ai", "us.openrouter.ai", "eu.openrouter.ai"]) {
          await store.setConfig(row.id, { metadata: {}, settings: { api_host: host } });
          expect(await readLegacyOpenRouter(tx)).toEqual({
            routerId: "openrouter",
            host,
            configurationRevision: `openrouter:v1:${host}`,
          });
        }
        expect(await readLegacyOpenRouter(db)).toEqual(globalRouter);
      });
      expect((await readLegacyOpenRouter(db)).host).toBe("eu.openrouter.ai");
    });
  });

  test("rejects invalid raw settings without exposing the stored value", async () => {
    await withTitleDatabase(async (pool) => {
      const db = drizzle(pool, { schema });
      await makeIntegrationConnectionStore(db).ensureDefault("openrouter", "Router");
      for (const config of [
        null,
        JSON.stringify({ settings: { api_host: "us.openrouter.ai" } }),
        { api_host: "us.openrouter.ai" },
        { settings: { unknown: "private" } },
        { settings: { api_host: null } },
        { settings: { api_host: " eu.openrouter.ai" } },
        { settings: { api_host: "private.invalid" } },
      ]) {
        await pool.query("UPDATE integration_connection SET config = $1", [JSON.stringify(config)]);
        await rejected(
          readLegacyOpenRouter(db),
          "Cannot read the original OpenRouter configuration.",
        );
      }
      await pool.query("DROP TABLE integration_connection");
      await rejected(
        readLegacyOpenRouter(db),
        "Cannot read the original OpenRouter configuration.",
      );
    });
  });

  test("captures only distinct saved, effective and checkpoint graphs of an archived workflow", async () => {
    await withDecisions(async (db) => {
      const store = makeAutomationStore(db);
      const first = await create(db, workflow, SLACK_BRAIN_BUILTIN_KEY);
      const { id } = first;
      await addRun(db, id, "pending", "pending");
      await addRun(db, id, "old", "waiting");
      await addRun(db, id, "same", "waiting");
      await store.saveVersion(id, workflow, null);
      const latest = { ...workflow, settings: { ...workflow.settings, endSessionsOnFinish: true } };
      const current = await store.saveVersion(id, latest, null);
      if (!current) throw new Error("Missing current version");
      await store.setBlockOverrides(id, overrides);
      await store.archive(id);
      const earlier = effectiveDefinition(first.version, {
        choose: { source: 'export default () => "a/earlier"' },
      });
      const checkpoint = async () => earlier;
      const key = { routerId: "openrouter", modelId: "a/model" };
      await db.insert(schema.backgroundModelGrant).values({
        ...key,
        purpose: "decision",
        state: "revoked",
        configurationRevision: revision,
        revision: 2,
      });
      await db
        .insert(schema.routerModelPolicy)
        .values({ ...key, enabled: true, userEnabled: false });
      const preserved = async () => ({
        head: await db.select().from(schema.automation),
        versions: await db
          .select()
          .from(schema.automationVersion)
          .orderBy(schema.automationVersion.version),
        runs: await db.select().from(automationRun).orderBy(automationRun.id),
        grants: await db.select().from(schema.backgroundModelGrant),
        policy: await db.select().from(schema.routerModelPolicy),
        title: await db.select().from(schema.legacyTitleBinding),
      });
      const before = await preserved();
      expect(await captureLegacyDecisions(id, db, checkpoint)).toBe(24);
      expect(await captureLegacyDecisions(id, db, checkpoint)).toBe(24);
      expect(await verifyLegacyDecisions(id, db, checkpoint)).toBe(24);
      expect(await preserved()).toEqual(before);
      const rows = await db.select().from(grant);
      expect(rows).toHaveLength(24);
      for (const [version, definition] of [
        [1, workflow],
        [2, workflow],
        [3, latest],
        [1, effectiveDefinition(first.version, overrides)],
        [3, effectiveDefinition(current.version, overrides)],
        [1, earlier],
      ] as const) {
        const scope = {
          automationId: id,
          version,
          definitionHash: canonicalHash(definition),
          routerId: "openrouter",
          configurationRevision: revision,
          purpose: "decision",
        } as const;
        expect(rows).toContainEqual({
          ...scope,
          blockId: "route",
          purpose: "slack_routing",
          selectionKind: "omitted",
          modelId: "typesafe/jev-1.13",
        });
        expect(rows).toContainEqual({
          ...scope,
          blockId: "literal",
          selectionKind: "literal",
          modelId: "a/model",
        });
        expect(rows).toContainEqual({
          ...scope,
          blockId: "computed",
          selectionKind: "reference",
          modelId: null,
        });
        expect(rows).toContainEqual({
          ...scope,
          blockId: "expression",
          selectionKind: "template",
          modelId: null,
        });
      }
      await db.delete(automationRun);
      expect(await verifyLegacyDecisions(id, db, noCheckpoint)).toBe(16);
      expect(await captureLegacyDecisions(id, db, noCheckpoint)).toBe(16);
      expect(await db.select().from(grant)).toHaveLength(24);
    });
  });

  test("an empty workflow needs a pin but adds no decisions", async () => {
    await withDecisions(async (db) => {
      const { id } = await create(db, { ...workflow, blocks: workflow.blocks.slice(0, 1) });
      await rejected(verifyLegacyDecisions(id, db, noCheckpoint));
      expect(await captureLegacyDecisions(id, db, noCheckpoint)).toBe(0);
      expect(await verifyLegacyDecisions(id, db, noCheckpoint)).toBe(0);
      expect(await db.select().from(grant)).toEqual([]);
    });
  });

  test("verification detects a missing computed selection without replacing it", async () => {
    await withDecisions(async (db) => {
      const { id } = await create(db);
      expect(await captureLegacyDecisions(id, db, noCheckpoint)).toBe(4);
      await db.delete(grant).where(eq(grant.blockId, "computed"));
      await rejected(verifyLegacyDecisions(id, db, noCheckpoint));
      expect(await db.select().from(grant)).toHaveLength(3);
    });
  });

  test("a different workflow cannot pin a second host", async () => {
    await withDecisions(async (db) => {
      const { id } = await create(db);
      const copy = await create(db);
      const connections = makeIntegrationConnectionStore(db);
      const row = await connections.ensureDefault("openrouter", "Router");
      await connections.setConfig(row.id, { settings: { api_host: "eu.openrouter.ai" } });
      expect(await captureLegacyDecisions(id, db, noCheckpoint)).toBe(4);
      await rejected(verifyLegacyDecisions(copy.id, db, noCheckpoint));
      for (const host of ["us.openrouter.ai", "invalid"]) {
        await connections.setConfig(row.id, { settings: { api_host: host } });
        await rejected(captureLegacyDecisions(copy.id, db, noCheckpoint));
        await rejected(verifyLegacyDecisions(id, db, noCheckpoint));
      }
      expect(await db.select().from(control)).toEqual([
        { singleton: true, closed: false, configurationRevision: "openrouter:v1:eu.openrouter.ai" },
      ]);
      expect(await db.select().from(grant)).toHaveLength(4);
    });
  });

  for (const change of ["checkpoint failure", "override", "run start", "default host", "close"]) {
    test(`${change} during a checkpoint read stops capture`, async () => {
      await withDecisions(async (db, pool) => {
        const { id } = await create(db);
        await addRun(db, id, "pending", "pending");
        await addRun(db, id, "wait", "waiting");
        let checked = false;
        await rejected(
          captureLegacyDecisions(id, db, async () => {
            expect(pool.idleCount).toBe(pool.totalCount);
            switch (change) {
              case "override":
                await makeAutomationStore(db).setBlockOverrides(id, overrides);
                break;
              case "run start":
                await db
                  .update(automationRun)
                  .set({ startedAt: new Date(), status: "running" })
                  .where(eq(automationRun.id, "pending"));
                break;
              case "default host": {
                const store = makeIntegrationConnectionStore(db);
                const row = await store.ensureDefault("openrouter", "Router");
                await store.setConfig(row.id, { settings: { api_host: "eu.openrouter.ai" } });
                break;
              }
              case "close":
                await db.update(control).set({ configurationRevision: revision, closed: true });
                break;
            }
            checked = true;
            if (change === "checkpoint failure") throw new Error(id);
            return workflow;
          }),
        );
        expect(checked).toBe(true);
        expect(await db.select().from(grant)).toEqual([]);
        expect((await db.select().from(control))[0].configurationRevision).toBe(
          change === "close" ? revision : null,
        );
      });
    });
  }

  test("missing or invalid control stops capture and verification", async () => {
    await withDecisions(async (db) => {
      const { id } = await create(db);
      await db.execute(
        sql`ALTER TABLE legacy_decision_capture DROP CONSTRAINT legacy_decision_capture_singleton`,
      );
      await db.update(control).set({ singleton: false });
      await rejected(captureLegacyDecisions(id, db, noCheckpoint));
      await db.delete(control);
      await rejected(captureLegacyDecisions(id, db, noCheckpoint));
      await rejected(verifyLegacyDecisions(id, db, noCheckpoint));
      expect(await db.select().from(grant)).toEqual([]);
      expect(await db.select().from(control)).toEqual([]);
    });
  });

  test("a conflict in the last source rolls back earlier writes and the first pin", async () => {
    await withDecisions(async (db) => {
      const { id } = await create(db);
      await makeAutomationStore(db).saveVersion(id, workflow, null);
      const conflict = {
        automationId: id,
        version: 2,
        definitionHash: canonicalHash(workflow),
        blockId: "literal",
        purpose: "decision",
        routerId: "openrouter",
        selectionKind: "literal",
        modelId: "different",
        configurationRevision: revision,
      } as const;
      await db.insert(grant).values(conflict);
      await rejected(captureLegacyDecisions(id, db, noCheckpoint));
      expect(await db.select().from(grant)).toEqual([conflict]);
      expect((await db.select().from(control))[0].configurationRevision).toBeNull();
    });
  });

  test("an uncommitted default insert prevents capture until the lock clears", async () => {
    await withDecisions(async (db) => {
      const { id } = await create(db);
      await db.transaction(async (tx) => {
        await makeIntegrationConnectionStore(tx).ensureDefault("openrouter", "Router");
        await rejected(captureLegacyDecisions(id, db, noCheckpoint));
      });
      expect(await db.select().from(grant)).toEqual([]);
      expect(await captureLegacyDecisions(id, db, noCheckpoint)).toBe(4);
    });
  });

  test("closure waits for the last insert and permits only verification thereafter", async () => {
    await withDecisions(async (db, pool) => {
      const { id } = await create(db);
      await makeAutomationStore(db).saveVersion(id, workflow, null);
      await db.update(control).set({ configurationRevision: revision });
      await pool.query(`
        CREATE TABLE barrier (n int);
        CREATE FUNCTION wait_at_last_version() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          PERFORM n FROM barrier;
          RETURN NEW;
        END $$;
        CREATE TRIGGER last_version BEFORE INSERT ON legacy_decision_grant
        FOR EACH ROW WHEN (NEW.version = 2) EXECUTE FUNCTION wait_at_last_version();
      `);
      const { capture, close } = await db.transaction(async (tx) => {
        await tx.execute(sql`LOCK TABLE barrier IN ACCESS EXCLUSIVE MODE`);
        async function waiter(blocker: number) {
          const deadline = performance.now() + 1000;
          while (performance.now() < deadline) {
            const result = await tx.execute<{ pid: number }>(
              sql`SELECT pid FROM pg_locks WHERE NOT granted AND ${blocker}::int = ANY(pg_blocking_pids(pid))`,
            );
            if (result.rows.length) return result.rows[0].pid;
          }
          throw new Error("Expected a blocked transaction");
        }
        const blocker = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
        const capture = captureLegacyDecisions(id, db, noCheckpoint);
        const writer = await waiter(blocker.rows[0].pid);
        const close = pool.query("UPDATE legacy_decision_capture SET closed=true");
        await waiter(writer);
        return { capture, close };
      });
      expect(await capture).toBe(8);
      await close;
      expect(await verifyLegacyDecisions(id, db, noCheckpoint)).toBe(8);
      await rejected(captureLegacyDecisions(id, db, noCheckpoint));
      const copy = await create(db);
      await rejected(captureLegacyDecisions(copy.id, db, noCheckpoint));
      expect(await db.select().from(grant)).toHaveLength(8);
    });
  });
});
