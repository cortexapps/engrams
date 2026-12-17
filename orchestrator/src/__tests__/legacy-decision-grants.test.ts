import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { makeAutomationEngineStore, makeAutomationStore } from "../db/automations.ts";
import { makeBackgroundModelGrantStore } from "../db/background-model-grants.ts";
import { migrateWorkflow } from "../db/legacy-decision-capture.ts";
import {
  automationVersion,
  backgroundModelGrant,
  legacyDecisionGrant as grant,
} from "../db/schema.ts";
import { canonicalHash } from "../integrations/grants.ts";
import {
  addRun,
  create,
  noCheckpoint,
  overrides,
  rejected,
  revision,
  withDecisions,
  workflow,
} from "./decision-database.ts";

describe.skipIf(!process.env.ORCHESTRATOR_DATABASE_URL)("original decision grants", () => {
  test("a copy, edit or new version cannot reuse a captured grant", async () => {
    await withDecisions(async (db) => {
      const { id } = await create(db);
      const copy = await create(db);
      await addRun(db, id, "run", "pending");
      const engine = makeAutomationEngineStore({ db });
      const snapshot = await engine.loadSnapshot("run");
      expect(await migrateWorkflow("capture", id, db, noCheckpoint)).toBe(4);
      const rows = await db.select().from(grant).orderBy(grant.blockId);
      expect(rows.map((row) => row.definitionHash)).toEqual(
        Array(4).fill(canonicalHash(snapshot.definition)),
      );
      await rejected(migrateWorkflow("verify", copy.id, db, noCheckpoint));
      const store = makeAutomationStore(db);
      await store.setBlockOverrides(id, overrides);
      expect((await engine.loadSnapshot("run")).definition).not.toEqual(snapshot.definition);
      await rejected(migrateWorkflow("verify", id, db, noCheckpoint));
      await store.setBlockOverrides(id, {});
      expect(await migrateWorkflow("verify", id, db, noCheckpoint)).toBe(4);
      await store.saveVersion(id, workflow, null);
      await rejected(migrateWorkflow("verify", id, db, noCheckpoint));
      expect(await db.select().from(grant).orderBy(grant.blockId)).toEqual(rows);
      await db.delete(automationVersion).where(eq(automationVersion.version, 1));
      expect(await db.select().from(grant)).toEqual([]);
      await expect(db.insert(grant).values(rows).execute()).rejects.toMatchObject({
        cause: { code: "23503" },
      });
    });
  });

  test("repeated capture preserves each revocation and explicit regrant", async () => {
    await withDecisions(async (db) => {
      const { id } = await create(db);
      const key = {
        purpose: "decision",
        routerId: "openrouter",
        modelId: "a/model",
        configurationRevision: revision,
      } as const;
      const admin = makeBackgroundModelGrantStore(db);
      for (const [index, state] of (["granted", "revoked", "granted"] as const).entries()) {
        const expected = { state, revision: index + 1 };
        expect(await admin.compareAndSet(key, index || null, state)).toEqual(expected);
        expect(await migrateWorkflow("capture", id, db, noCheckpoint)).toBe(4);
        expect(await migrateWorkflow("capture", id, db, noCheckpoint)).toBe(4);
        expect(await db.select().from(backgroundModelGrant)).toEqual([{ ...key, ...expected }]);
      }
    });
  });

  test("a conflicting block prevents repair of all missing rows", async () => {
    await withDecisions(async (db) => {
      const { id } = await create(db);
      await migrateWorkflow("capture", id, db, noCheckpoint);
      const rows = await db.select().from(grant);
      const literal = rows.find((row) => row.blockId === "literal");
      if (!literal) throw new Error("Missing literal decision");
      await db.delete(grant);
      for (const conflict of [
        { ...literal, modelId: "other/destination" },
        { ...literal, configurationRevision: "stale" },
        { ...literal, configurationRevision: "stale", modelId: "other/destination" },
        { ...literal, blockId: "missing" },
        { ...literal, purpose: "slack_routing" as const },
        { ...literal, selectionKind: "omitted" as const },
        { ...literal, blockId: "computed", selectionKind: "template" as const, modelId: null },
      ]) {
        const others = rows.filter((row) => row.blockId !== conflict.blockId);
        await db.insert(grant).values([...others, conflict]);
        await rejected(migrateWorkflow("verify", id, db, noCheckpoint));
        await db.delete(grant);
        await db.insert(grant).values(conflict);
        await rejected(migrateWorkflow("capture", id, db, noCheckpoint));
        expect(await db.select().from(grant)).toEqual([conflict]);
        await db.delete(grant);
      }
    });
  });

  test("Postgres rejects invalid grant fields", async () => {
    await withDecisions(async (db, pool) => {
      const { id } = await create(db);
      await migrateWorkflow("capture", id, db, noCheckpoint);
      const [row] = await db.select().from(grant).where(eq(grant.blockId, "route"));
      await db.delete(grant);
      for (const invalid of [
        { automationId: " " },
        { blockId: "\ufeffroute" },
        { version: 0 },
        { definitionHash: "sha256:abcd" },
        { definitionHash: "sha256:" + "G".repeat(64) },
        { purpose: "title" },
        { routerId: "other" },
        { configurationRevision: "" },
        { configurationRevision: "r\u00a0" },
        { selectionKind: "unknown" },
        { modelId: "" },
        { modelId: "a/first\n" },
        { modelId: null },
        { selectionKind: "literal", modelId: null },
        { selectionKind: "template" },
        { selectionKind: "reference" },
      ]) {
        const value = { ...row, ...invalid };
        await expect(
          pool.query(
            `INSERT INTO legacy_decision_grant
              (automation_id, version, definition_hash, block_id, purpose, router_id,
               configuration_revision, selection_kind, model_id)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
            [
              value.automationId,
              value.version,
              value.definitionHash,
              value.blockId,
              value.purpose,
              value.routerId,
              value.configurationRevision,
              value.selectionKind,
              value.modelId,
            ],
          ),
        ).rejects.toMatchObject({ code: "23514" });
      }
    });
  });
});
