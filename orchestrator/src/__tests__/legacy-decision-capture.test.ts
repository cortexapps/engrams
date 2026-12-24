import { describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";

import { SLACK_BRAIN_BUILTIN_KEY } from "../automations/builtins/slack-brain.ts";
import { effectiveDefinition, makeAutomationStore } from "../db/automations.ts";
import { makeIntegrationConnectionStore } from "../db/integration-connections.ts";
import { migrateWorkflow } from "../db/legacy-decision-capture.ts";
import { readLegacyOpenRouter } from "../db/legacy-openrouter.ts";
import * as schema from "../db/schema.ts";
import type { DecisionRun } from "../workflows/decision-checkpoint.ts";
import { canonicalHash } from "../integrations/grants.ts";
import {
  withDecisions,
  addRun,
  create,
  workflow,
  overrides,
  noCheckpoint,
  revision,
  rejected,
  waiter,
} from "./decision-database.ts";

const { legacyDecisionGrant: grant, legacyDecisionCapture: control, automationRun } = schema;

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
      const pin = { closed: true, configurationRevision: revision };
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
    await withDecisions(async (db) => {
      const globalRouter = {
        routerId: "openrouter",
        host: "openrouter.ai",
        configurationRevision: revision,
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
    await withDecisions(async (db, pool) => {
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
      const first = await create(db, workflow, "builtin", SLACK_BRAIN_BUILTIN_KEY);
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
      const calls: string[] = [];
      const checkpoint = async ({ id }: DecisionRun) => {
        calls.push(id);
        return earlier;
      };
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
      expect(await migrateWorkflow("capture", id, db, checkpoint)).toBe(24);
      expect(await migrateWorkflow("capture", id, db, checkpoint)).toBe(24);
      expect(await migrateWorkflow("verify", id, db, checkpoint)).toBe(24);
      expect(calls).toEqual(["old", "same", "old", "same", "old", "same"]);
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
      expect(await migrateWorkflow("verify", id, db, noCheckpoint)).toBe(16);
      expect(await migrateWorkflow("capture", id, db, noCheckpoint)).toBe(16);
      expect(await db.select().from(grant)).toHaveLength(24);
    });
  });

  test("an empty workflow needs a pin but adds no decisions", async () => {
    await withDecisions(async (db) => {
      const { id } = await create(db, {
        ...workflow,
        blocks: workflow.blocks.slice(0, 1),
      });
      await rejected(migrateWorkflow("verify", id, db, noCheckpoint));
      expect(await migrateWorkflow("capture", id, db, noCheckpoint)).toBe(0);
      expect(await migrateWorkflow("verify", id, db, noCheckpoint)).toBe(0);
      expect(await db.select().from(grant)).toEqual([]);
    });
  });

  test("verification checks all selections without trying to write", async () => {
    await withDecisions(async (db, pool) => {
      const { id } = await create(db);
      expect(await migrateWorkflow("capture", id, db, noCheckpoint)).toBe(4);
      // A statement trigger catches even an insert that would hit only conflicts.
      await pool.query(`
        CREATE FUNCTION reject_write() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'unexpected write'; END $$;
        CREATE TRIGGER reject_write BEFORE INSERT OR UPDATE ON legacy_decision_grant
          FOR EACH STATEMENT EXECUTE FUNCTION reject_write();
      `);
      expect(await migrateWorkflow("verify", id, db, noCheckpoint)).toBe(4);
      await db.delete(grant).where(eq(grant.blockId, "computed"));
      await rejected(migrateWorkflow("verify", id, db, noCheckpoint));
      expect(await db.select().from(grant)).toHaveLength(3);
      await pool.query("DROP TRIGGER reject_write ON legacy_decision_grant");
      expect(await migrateWorkflow("capture", id, db, noCheckpoint)).toBe(4);
      expect(await migrateWorkflow("verify", id, db, noCheckpoint)).toBe(4);
    });
  });

  test("a different workflow cannot pin a second host", async () => {
    await withDecisions(async (db) => {
      const { id } = await create(db);
      const copy = await create(db);
      const connections = makeIntegrationConnectionStore(db);
      const row = await connections.ensureDefault("openrouter", "Router");
      await connections.setConfig(row.id, { settings: { api_host: "eu.openrouter.ai" } });
      expect(await migrateWorkflow("capture", id, db, noCheckpoint)).toBe(4);
      await rejected(migrateWorkflow("verify", copy.id, db, noCheckpoint));
      for (const host of ["us.openrouter.ai", "invalid"]) {
        await connections.setConfig(row.id, { settings: { api_host: host } });
        await rejected(migrateWorkflow("capture", copy.id, db, noCheckpoint));
        await rejected(migrateWorkflow("verify", id, db, noCheckpoint));
      }
      expect(await db.select().from(control)).toEqual([
        { singleton: true, closed: false, configurationRevision: "openrouter:v1:eu.openrouter.ai" },
      ]);
      expect(await db.select().from(grant)).toHaveLength(4);
    });
  });

  for (const change of [
    "checkpoint failure",
    "override",
    "version",
    "run start",
    "instance",
    "default host",
    "close",
  ]) {
    test(`${change} during a checkpoint read stops capture`, async () => {
      await withDecisions(async (db, pool) => {
        const { id } = await create(db);
        await addRun(db, id, "pending", "pending");
        await addRun(db, id, "wait", "waiting");
        let checked = false;
        await rejected(
          migrateWorkflow("capture", id, db, async () => {
            expect(pool.idleCount).toBe(pool.totalCount);
            switch (change) {
              case "override":
                await makeAutomationStore(db).setBlockOverrides(id, overrides);
                break;
              case "version":
                await makeAutomationStore(db).saveVersion(id, workflow, null);
                break;
              case "instance":
                await db
                  .update(automationRun)
                  .set({ instanceId: "changed" })
                  .where(eq(automationRun.id, "pending"));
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
      await rejected(migrateWorkflow("capture", id, db, noCheckpoint));
      await db.delete(control);
      await rejected(migrateWorkflow("capture", id, db, noCheckpoint));
      await rejected(migrateWorkflow("verify", id, db, noCheckpoint));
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
      await rejected(migrateWorkflow("capture", id, db, noCheckpoint));
      expect(await db.select().from(grant)).toEqual([conflict]);
      expect((await db.select().from(control))[0].configurationRevision).toBeNull();
    });
  });

  test("an uncommitted default insert prevents capture until the lock clears", async () => {
    await withDecisions(async (db) => {
      const { id } = await create(db);
      await db.transaction(async (tx) => {
        await makeIntegrationConnectionStore(tx).ensureDefault("openrouter", "Router");
        await rejected(migrateWorkflow("capture", id, db, noCheckpoint));
      });
      expect(await db.select().from(grant)).toEqual([]);
      expect(await migrateWorkflow("capture", id, db, noCheckpoint)).toBe(4);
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
        const blocker = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
        const capture = migrateWorkflow("capture", id, db, noCheckpoint);
        const writer = await waiter(tx, blocker.rows[0].pid);
        const close = pool.query("UPDATE legacy_decision_capture SET closed=true");
        await waiter(tx, writer);
        return { capture, close };
      });
      expect(await capture).toBe(8);
      await close;
      expect(await migrateWorkflow("verify", id, db, noCheckpoint)).toBe(8);
      await rejected(migrateWorkflow("capture", id, db, noCheckpoint));
      const copy = await create(db);
      await rejected(migrateWorkflow("capture", copy.id, db, noCheckpoint));
      expect(await db.select().from(grant)).toHaveLength(8);
    });
  });
});
