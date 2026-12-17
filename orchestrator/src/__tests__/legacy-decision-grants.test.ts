import { afterAll, describe, expect, test } from "bun:test";
import { and, eq, inArray, sql } from "drizzle-orm";
import { ZodError } from "zod";

import { SLACK_BRAIN_BUILTIN_KEY } from "../automations/builtins/slack-brain.ts";
import { registerEngineBlocks } from "../automations/engine/blocks/index.ts";
import { validateDefinition, type BlockDef } from "../automations/engine/definition.ts";
import { legacyDecisions, type LegacyDecisionSource } from "../automations/legacy-decisions.ts";
import { definitionOf, makeAutomationEngineStore, makeAutomationStore } from "../db/automations.ts";
import { makeBackgroundModelGrantStore } from "../db/background-model-grants.ts";
import { getDb, getPool } from "../db/client.ts";
import { makeLegacyDecisionGrantStore } from "../db/legacy-decision-grants.ts";
import { makeModelRouterStore } from "../db/model-routers.ts";
import {
  automation,
  automationVersion,
  backgroundModelGrant,
  legacyDecisionGrant as grant,
  routerModel,
  routerModelPolicy,
} from "../db/schema.ts";

const automationIds: string[] = [];
const configurationRevision = crypto.randomUUID();
const modelId = `provider/${crypto.randomUUID()}`;
const routerId = "openrouter";

function decide(id: string, config: Record<string, unknown> = {}): BlockDef {
  return {
    id,
    type: "decide",
    config: {
      state: "text",
      questions: { keep: { type: "yes_no", instructions: "Keep?" } },
      ...config,
    },
  };
}

registerEngineBlocks();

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
    decide("route"),
    {
      id: "gate",
      type: "branch",
      config: {
        conditions: { mode: "all", conditions: [{ path: "steps.route.decided", op: "is_true" }] },
      },
      then: [decide("literal", { model: modelId })],
      else: [decide("computed", { model: { $ref: "steps.choose.value" } })],
    },
    decide("expression", { model: "provider/".repeat(1024) + "${{ inputs.name }}" }),
  ],
});

async function create(): Promise<LegacyDecisionSource> {
  const row = await makeAutomationStore().create(
    { name: "Workflow", description: "", enabled: true, definition: workflow, nextFireAt: null },
    null,
  );
  automationIds.push(row.id);
  return {
    automationId: row.id,
    version: row.currentVersion,
    definition: definitionOf(row.version),
    builtinKey: row.builtinKey,
    configurationRevision,
  };
}

afterAll(async () => {
  if (!automationIds.length) return;
  const db = getDb();
  await db.delete(automation).where(inArray(automation.id, automationIds));
  await db
    .delete(backgroundModelGrant)
    .where(eq(backgroundModelGrant.configurationRevision, configurationRevision));
  await db
    .delete(routerModel)
    .where(and(eq(routerModel.routerId, routerId), eq(routerModel.modelId, modelId)));
});

describe.skipIf(!process.env["ORCHESTRATOR_DATABASE_URL"])(
  "legacy decision grants with live Postgres",
  () => {
    test("capture does not transfer authority", async () => {
      const source = await create();
      const copy = await create();
      const { automationId, version } = source;
      const automations = makeAutomationStore();
      const engine = makeAutomationEngineStore();
      const id = `autorun:${automationId}:manual:1`;
      await automations.insertRun({
        id,
        automationId,
        version,
        trigger: { source: "manual" },
        deliveryKey: "manual:1",
        concurrencyKey: null,
        scheduledFor: null,
      });
      const snapshot = await engine.loadSnapshot(id);
      const store = makeLegacyDecisionGrantStore();
      const expected = legacyDecisions(source);
      expect(expected.map((d) => d.selectionKind)).toEqual([
        "omitted",
        "literal",
        "reference",
        "template",
      ]);
      expect(await store.read(source)).toEqual([]);
      await Promise.all([store.capture(source), store.capture(source)]);
      expect(await store.read(source)).toEqual(expected);
      expect(await store.read(copy)).toEqual([]);

      const otherHost = { ...source, configurationRevision: "other" };
      expect(await store.read(otherHost)).toEqual([]);
      await expect(store.capture(otherHost)).rejects.toThrow();
      const blank = { ...source, configurationRevision: " " };
      await expect(store.read(blank)).rejects.toThrow(ZodError);
      await expect(store.capture(blank)).rejects.toThrow(ZodError);
      const otherPurpose = { ...source, builtinKey: SLACK_BRAIN_BUILTIN_KEY };
      await expect(store.read(otherPurpose)).rejects.toThrow();
      await expect(store.capture(otherPurpose)).rejects.toThrow();
      expect(await store.read(source)).toEqual(expected);

      await automations.setBlockOverrides(automationId, {
        choose: { source: 'export default () => "a/second"' },
      });
      const edited = await engine.loadSnapshot(id);
      expect(edited.definition).not.toEqual(snapshot.definition);
      expect(await store.read({ ...source, ...edited })).toEqual([]);
      const saved = await automations.saveVersion(automationId, source.definition, null);
      expect(saved?.currentVersion).toBe(2);
      expect(await store.read({ ...source, version: 2 })).toEqual([]);
      expect(await store.read({ ...source, ...snapshot })).toEqual(expected);

      await getDb()
        .delete(automationVersion)
        .where(
          and(
            eq(automationVersion.automationId, automationId),
            eq(automationVersion.version, version),
          ),
        );
      expect(await store.read(source)).toEqual([]);
      await expect(store.capture(source)).rejects.toMatchObject({ cause: { code: "23503" } });
    });

    test("capture cannot undo revocation or change session access", async () => {
      const source = await create();
      const key = { purpose: "decision", routerId, modelId, configurationRevision } as const;
      const admin = makeBackgroundModelGrantStore();
      expect(await admin.compareAndSet(key, null, "granted")).toEqual({
        state: "granted",
        revision: 1,
      });
      const revoked = { state: "revoked", revision: 2 } as const;
      expect(await admin.compareAndSet(key, 1, "revoked")).toEqual(revoked);
      await getDb()
        .insert(routerModel)
        .values({ routerId, modelId, canonicalSlug: modelId, name: "Model" });
      await getDb()
        .insert(routerModelPolicy)
        .values({ routerId, modelId, enabled: true, userEnabled: false });
      const catalog = makeModelRouterStore();
      const before = await catalog.getModel(routerId, modelId);
      expect(before).toMatchObject({ enabled: true, userEnabled: false });
      const store = makeLegacyDecisionGrantStore();
      await store.capture(source);
      await store.capture(source);
      expect(await store.read(source)).toEqual(legacyDecisions(source));
      expect(await admin.read(key)).toEqual(revoked);
      expect(
        await getDb()
          .select()
          .from(backgroundModelGrant)
          .where(eq(backgroundModelGrant.configurationRevision, configurationRevision)),
      ).toEqual([{ ...key, ...revoked }]);
      expect(await catalog.getModel(routerId, modelId)).toEqual(before);
    });

    test("a conflict on one block rolls back all missing rows", async () => {
      const source = await create();
      const [route, literal, computed] = legacyDecisions(source);
      const store = makeLegacyDecisionGrantStore();
      const db = getDb();
      const scope = eq(grant.automationId, source.automationId);
      await db.insert(grant).values([computed, route]);
      expect(await store.read(source)).toEqual([route, computed]);
      await db.delete(grant).where(scope);
      for (const conflict of [
        { ...literal, modelId: "other/destination" },
        { ...literal, configurationRevision: "stale", modelId: "other/destination" },
        { ...literal, blockId: "missing" },
        { ...route, selectionKind: "literal" as const },
        { ...computed, selectionKind: "template" as const },
      ]) {
        await db.insert(grant).values(conflict);
        await expect(store.read(source)).rejects.toThrow();
        await expect(store.capture(source)).rejects.toThrow();
        expect(await db.select().from(grant).where(scope)).toEqual([conflict]);
        await db.delete(grant).where(scope);
      }
    });

    test("Postgres rejects invalid grant fields", async () => {
      const source = await create();
      const [row] = legacyDecisions(source);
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
          getPool().query(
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

    test("an empty graph needs no table, and a failed read rejects", async () => {
      const source = await create();
      const empty = { ...source, definition: { ...source.definition, blocks: [] } };
      await getDb().transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL search_path = pg_catalog`);
        const store = makeLegacyDecisionGrantStore(tx);
        expect(await store.read(empty)).toEqual([]);
        await store.capture(empty);
      });
      await expect(
        getDb().transaction(async (tx) => {
          await tx.execute(sql`SET LOCAL search_path = pg_catalog`);
          return makeLegacyDecisionGrantStore(tx).read(source);
        }),
      ).rejects.toMatchObject({ cause: { code: "42P01" } });
    });
  },
);
