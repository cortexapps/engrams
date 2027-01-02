import { describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";

import { RUN_TERMINAL_STATUSES } from "../automations/engine/interpreter.ts";
import { makeAutomationStore } from "../db/automations.ts";
import { migrateWorkflow } from "../db/legacy-decision-capture.ts";
import { automation, automationVersion, legacyDecisionGrant as grant } from "../db/schema.ts";
import { canonicalHash } from "../integrations/grants.ts";
import type { DecisionRun } from "../workflows/decision-checkpoint.ts";
import {
  addRun,
  create,
  noCheckpoint,
  overrides,
  rejected,
  withDecisions,
  workflow,
} from "./decision-database.ts";

describe.skipIf(!process.env.ORCHESTRATOR_DATABASE_URL)("original decision sources", () => {
  test("a started run contributes only its exact checkpoint and terminal runs add nothing", async () => {
    await withDecisions(async (db) => {
      const { id } = await create(db);
      const store = makeAutomationStore(db);
      await store.saveVersion(id, workflow, null);
      await store.setBlockOverrides(id, overrides);
      await addRun(db, id, "running", "running", { instanceId: "bound" });
      for (const status of RUN_TERMINAL_STATUSES)
        await addRun(db, id, status, status, { version: 9 });
      const saved = { ...workflow, extra: true };
      const calls: DecisionRun[] = [];
      expect(
        await migrateWorkflow("capture", id, db, async (run) => {
          calls.push(run);
          return saved;
        }),
      ).toBe(16);
      expect(calls).toEqual([
        { id: "running", automationId: id, version: 1, entrypointId: "main", instanceId: "bound" },
      ]);
      const rows = await db
        .selectDistinct({ hash: grant.definitionHash })
        .from(grant)
        .where(eq(grant.version, 1));
      expect(new Set(rows.map((row) => row.hash))).toEqual(
        new Set([canonicalHash(workflow), canonicalHash(saved)]),
      );
    });
  });

  test("a checkpoint needs a valid graph and the run's entrypoint", async () => {
    await withDecisions(async (db) => {
      const { id } = await create(db);
      await addRun(db, id, "waiting", "waiting", { entrypointId: "followup" });
      for (const saved of [
        undefined,
        workflow,
        {
          ...workflow,
          entrypoints: [
            {
              id: "followup",
              trigger: { kind: "manual" },
              blocks: [{ id: "other", type: "unknown", config: {} }],
            },
          ],
        },
      ]) {
        await rejected(migrateWorkflow("capture", id, db, async () => saved));
      }
      expect(await db.select().from(grant)).toEqual([]);
    });
  });

  test("an automation needs every version through the current head", async () => {
    await withDecisions(async (db) => {
      await rejected(migrateWorkflow("capture", "missing", db, noCheckpoint));
      const { id } = await create(db);
      const check = () => rejected(migrateWorkflow("capture", id, db, noCheckpoint));
      const store = makeAutomationStore(db);
      await store.saveVersion(id, workflow, null);
      await store.saveVersion(id, workflow, null);
      await db.update(automation).set({ currentVersion: 2 });
      await check();
      // The count matches but the middle version is absent.
      await db.delete(automationVersion).where(eq(automationVersion.version, 2));
      await check();
      await db.update(automation).set({ currentVersion: 3 });
      await check();
      await db.delete(automationVersion);
      await check();
      expect(await db.select().from(grant)).toEqual([]);
    });
  });

  test("invalid overrides or a corrupt saved graph stop capture", async () => {
    await withDecisions(async (db) => {
      const { id } = await create(db);
      await makeAutomationStore(db).setBlockOverrides(id, { route: { model: "private" } });
      await rejected(migrateWorkflow("capture", id, db, noCheckpoint));
      await db.update(automation).set({ blockOverrides: sql`'{"choose":[]}'::jsonb` });
      await rejected(migrateWorkflow("capture", id, db, noCheckpoint));
      const invalid = await create(db, {
        ...workflow,
        blocks: [{ id: "other", type: "unknown", config: {} }],
      });
      await rejected(migrateWorkflow("capture", invalid.id, db, noCheckpoint));
    });
  });

  for (const [status, fields] of [
    ["pending", { version: 9 }],
    ["waiting", { version: 9 }],
    ["pending", { startedAt: new Date() }],
    ["pending", { entrypointId: "missing" }],
    ["running", { startedAt: null }],
    ["waiting", { endedAt: new Date() }],
    ["unrecognized", {}],
  ] as const) {
    test(`reject ${status} run with invalid ${Object.keys(fields)[0] ?? "status"}`, async () => {
      await withDecisions(async (db) => {
        const { id } = await create(db);
        await addRun(db, id, "run", status, fields);
        await rejected(migrateWorkflow("capture", id, db, async () => workflow));
      });
    });
  }
});
