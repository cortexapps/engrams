import { afterAll, describe, expect, test } from "bun:test";
import { and, eq, inArray, sql } from "drizzle-orm";

import { SLACK_BRAIN_BUILTIN_KEY } from "../automations/builtins/slack-brain.ts";
import { registerEngineBlocks } from "../automations/engine/blocks/index.ts";
import { validateDefinition, type AutomationDefinition } from "../automations/engine/definition.ts";
import { RUN_TERMINAL_STATUSES } from "../automations/engine/interpreter.ts";
import { legacyDecisions, type LegacyDecisionSource } from "../automations/legacy-decisions.ts";
import { definitionOf, effectiveDefinition, makeAutomationStore } from "../db/automations.ts";
import { getDb } from "../db/client.ts";
import { readLegacyDecisionSources } from "../db/legacy-decision-sources.ts";
import {
  automation,
  automationRun,
  automationVersion,
  backgroundModelGrant,
  legacyDecisionGrant,
  routerModel,
  routerModelPolicy,
} from "../db/schema.ts";
import type { DecisionRun } from "../workflows/decision-checkpoint.ts";

const ids: string[] = [];
const host = async () => "eu.openrouter.ai";
const configurationRevision = "openrouter:v1:eu.openrouter.ai";
const modelId = `provider/${crypto.randomUUID()}`;
const overrides = { choose: { source: 'export default () => "a/current"' } };

registerEngineBlocks();

const questions = { keep: { type: "yes_no", instructions: "Keep?" } };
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
    { id: "route", type: "decide", config: { state: "text", questions } },
    { id: "literal", type: "decide", config: { state: "text", questions, model: modelId } },
    {
      id: "computed",
      type: "decide",
      config: { state: "text", questions, model: { $ref: "steps.choose.value" } },
    },
  ],
});

async function create(definition = workflow, builtinKey?: string) {
  const row = await makeAutomationStore().create(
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
  ids.push(row.id);
  return row;
}

async function createThreeVersions() {
  const { id } = await create();
  const store = makeAutomationStore();
  await store.saveVersion(id, workflow, null);
  const head = await store.saveVersion(id, workflow, null);
  expect(head?.currentVersion).toBe(3);
  return id;
}

async function deleteVersion(id: string, version: number) {
  await getDb()
    .delete(automationVersion)
    .where(and(eq(automationVersion.automationId, id), eq(automationVersion.version, version)));
}

async function run(
  automationId: string,
  status: string,
  fields: Partial<typeof automationRun.$inferInsert> = {},
) {
  const id = `${status}:${crypto.randomUUID()}`;
  await getDb()
    .insert(automationRun)
    .values({
      id,
      automationId,
      status,
      startedAt: status === "pending" ? null : new Date(),
      trigger: { source: "manual" },
      ...fields,
    });
  return id;
}

async function rejected(
  id: string,
  checkpoint: (run: DecisionRun) => Promise<AutomationDefinition> = async () => workflow,
  readHost = host,
) {
  const error = await readLegacyDecisionSources(id, getDb(), { checkpoint, host: readHost }).catch(
    (error: unknown) => error,
  );
  expect(error).toBeInstanceOf(Error);
  if (error instanceof Error) {
    expect(error.message).toBe("Cannot determine the original automation decisions");
    expect(error.cause).toBeUndefined();
  }
}

afterAll(async () => {
  if (!ids.length) return;
  const db = getDb();
  await db.delete(automation).where(inArray(automation.id, ids));
  await db.delete(backgroundModelGrant).where(eq(backgroundModelGrant.modelId, modelId));
  await db.delete(routerModel).where(eq(routerModel.modelId, modelId));
});

describe.skipIf(!process.env["ORCHESTRATOR_DATABASE_URL"])(
  "original decision sources with live Postgres",
  () => {
    test("an override applies to current and pending versions", async () => {
      const db = getDb();
      const store = makeAutomationStore();
      const first = await create();
      const { id } = first;
      await run(id, "pending");
      const second = await store.saveVersion(id, workflow, null);
      const third = await store.saveVersion(
        id,
        {
          ...workflow,
          blocks: workflow.blocks.slice(0, 2),
        },
        null,
      );
      if (!second || !third) throw new Error("Missing saved version");
      const earlier = effectiveDefinition(first.version, {
        choose: { source: 'export default () => "a/earlier"' },
      });
      const waiting = [await run(id, "waiting"), await run(id, "waiting")].sort();
      await store.setBlockOverrides(id, overrides);
      await store.archive(id);

      const calls: string[] = [];
      const checkpoint = async (run: DecisionRun) => {
        calls.push(run.id);
        return earlier;
      };
      const source = (version: number, definition: AutomationDefinition): LegacyDecisionSource => ({
        automationId: id,
        version,
        builtinKey: null,
        configurationRevision,
        definition,
      });
      const expected = [
        source(1, definitionOf(first.version)),
        source(2, definitionOf(second.version)),
        source(3, definitionOf(third.version)),
        source(3, effectiveDefinition(third.version, overrides)),
        source(1, effectiveDefinition(first.version, overrides)),
        source(1, earlier),
      ];

      const sources = await readLegacyDecisionSources(id, db, { host, checkpoint });
      expect(await readLegacyDecisionSources(id, db, { host, checkpoint })).toEqual(sources);
      expect(calls).toEqual([...waiting, ...waiting]);
      expect(sources).toEqual(expected);
      expect(sources.flatMap(legacyDecisions)).toEqual(expected.flatMap(legacyDecisions));
      const copy = await create();
      expect(await readLegacyDecisionSources(copy.id, db, { host })).toEqual([
        { ...expected[0], automationId: copy.id },
      ]);
    });

    test("a started run adds only its checkpoint and terminal runs add nothing", async () => {
      const { id } = await create();
      await makeAutomationStore().saveVersion(id, workflow, null);
      await makeAutomationStore().setBlockOverrides(id, overrides);
      const running = await run(id, "running", { instanceId: "bound" });
      for (const status of RUN_TERMINAL_STATUSES) await run(id, status, { version: 9 });
      const saved = { ...workflow, extra: true };
      const calls: DecisionRun[] = [];
      const sources = await readLegacyDecisionSources(id, getDb(), {
        host,
        checkpoint: async (run) => {
          calls.push(run);
          return saved;
        },
      });
      expect(calls).toEqual([
        { id: running, automationId: id, version: 1, entrypointId: "main", instanceId: "bound" },
      ]);
      expect(sources.filter((s) => s.version === 1).map((s) => s.definition)).toEqual([
        workflow,
        saved,
      ]);
    });

    test("the scan preserves the builtin key, grants, revocations and session policy", async () => {
      const builtinKey = crypto.randomUUID();
      const { id } = await create(workflow, builtinKey);
      const db = getDb();
      const key = { routerId: "openrouter", modelId };
      await db.insert(routerModel).values({ ...key, canonicalSlug: modelId, name: "Model" });
      await db.insert(routerModelPolicy).values({ ...key, enabled: true, userEnabled: false });
      await db.insert(backgroundModelGrant).values([
        { ...key, configurationRevision, purpose: "decision", state: "revoked", revision: 2 },
        { ...key, configurationRevision, purpose: "slack_routing", state: "granted", revision: 1 },
      ]);
      const policy = async () => ({
        legacy: await db
          .select()
          .from(legacyDecisionGrant)
          .where(eq(legacyDecisionGrant.automationId, id)),
        grants: await db
          .select()
          .from(backgroundModelGrant)
          .where(eq(backgroundModelGrant.modelId, modelId))
          .orderBy(backgroundModelGrant.purpose),
        session: await db
          .select()
          .from(routerModelPolicy)
          .where(eq(routerModelPolicy.modelId, modelId)),
      });
      const before = await policy();
      const sources = await readLegacyDecisionSources(id, db, { host });
      expect(sources.map((source) => source.builtinKey)).toEqual([builtinKey]);
      expect(legacyDecisions({ ...sources[0], builtinKey: SLACK_BRAIN_BUILTIN_KEY })).toMatchObject(
        [
          { purpose: "slack_routing", selectionKind: "omitted" },
          { purpose: "decision", selectionKind: "literal" },
          { purpose: "decision", selectionKind: "reference" },
        ],
      );
      expect(await policy()).toEqual(before);
    });

    test("a graph without decisions needs no source", async () => {
      const { id } = await create({ ...workflow, blocks: workflow.blocks.slice(0, 1) });
      expect(await readLegacyDecisionSources(id, getDb(), { host })).toEqual([]);
    });

    test("a missing automation or head rejects the scan", async () => {
      await rejected(crypto.randomUUID());
      const { id } = await create();
      await deleteVersion(id, 1);
      await rejected(id);
    });

    test("a missing unpinned middle version rejects the scan", async () => {
      const id = await createThreeVersions();
      await deleteVersion(id, 2);
      await rejected(id);
    });

    test("a version past the head rejects the scan even when the row count matches", async () => {
      const id = await createThreeVersions();
      await getDb().update(automation).set({ currentVersion: 2 }).where(eq(automation.id, id));
      await rejected(id);
      await deleteVersion(id, 1);
      await rejected(id);
    });

    test("a bad override or an invalid saved graph rejects the scan", async () => {
      const { id } = await create();
      await makeAutomationStore().setBlockOverrides(id, { route: { model: "private" } });
      await rejected(id);
      await getDb()
        .update(automation)
        .set({ blockOverrides: sql`'{"choose":[]}'::jsonb` })
        .where(eq(automation.id, id));
      await rejected(id);
      const invalid = await create({
        ...workflow,
        blocks: [{ id: "other", type: "unknown", config: {} }],
      });
      await rejected(invalid.id);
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
        const { id } = await create();
        await run(id, status, fields);
        await rejected(id);
      });
    }

    test("host and checkpoint failures do not expose saved values or identifiers", async () => {
      const { id } = await create();
      await run(id, "running");
      const unavailable = async () => {
        throw new Error(id);
      };
      await rejected(id, unavailable);
      await rejected(id, undefined, unavailable);
      await rejected(id, undefined, async () => "");
    });

    for (const change of ["override", "version", "pending run", "host"]) {
      test(`reject a changed ${change} during a checkpoint read`, async () => {
        const { id } = await create();
        const pending = await run(id, "pending");
        await run(id, "waiting");
        let currentHost = await host();
        let called = false;
        await rejected(
          id,
          async () => {
            switch (change) {
              case "override":
                await makeAutomationStore().setBlockOverrides(id, overrides);
                break;
              case "version":
                await makeAutomationStore().saveVersion(id, workflow, null);
                break;
              case "pending run":
                await getDb()
                  .update(automationRun)
                  .set({ instanceId: "changed" })
                  .where(eq(automationRun.id, pending));
                break;
              case "host":
                currentHost = "us.openrouter.ai";
                break;
            }
            called = true;
            return workflow;
          },
          async () => currentHost,
        );
        expect(called).toBe(true);
      });
    }
  },
);
