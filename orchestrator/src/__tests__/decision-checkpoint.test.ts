import { expect, test } from "bun:test";

import type { RunSnapshot } from "../automations/engine/context.ts";
import { SNAPSHOT_STEP } from "../automations/engine/step-name.ts";
import { readDecisionCheckpoint, type DecisionRun } from "../workflows/decision-checkpoint.ts";

const run: DecisionRun = {
  id: "run",
  automationId: "original",
  version: 2,
  entrypointId: "followup",
  instanceId: "thread",
};
const input = { runId: run.id, automationId: run.automationId };
const status = {
  workflowID: run.id,
  workflowName: "AutomationRunWorkflow",
  input: [input],
};
const definition = {
  engine: 1,
  trigger: { kind: "manual" },
  blocks: [],
  entrypoints: [
    {
      id: "followup",
      trigger: { kind: "manual" },
      blocks: [
        {
          id: "pick",
          type: "decide",
          config: {
            state: "text",
            questions: { keep: { type: "yes_no", instructions: "Keep?" } },
            model: { $ref: "inputs.model" },
          },
        },
      ],
    },
  ],
  inputsSchema: [{ key: "model", type: "string", label: "Model" }],
  settings: { endSessionsOnFinish: false, instance: { keyTemplate: "thread" } },
} satisfies RunSnapshot["definition"];

const savedDefinition = { ...definition, savedField: "keep" };
const snapshot = {
  automationId: run.automationId,
  automationName: "Example",
  version: run.version,
  definition: savedDefinition,
  inputs: { model: "private-input" },
  trigger: { kind: "manual", receivedAt: "2026-01-01", payload: { value: "private-trigger" } },
  aliases: [],
  startedAtMs: 1,
} satisfies RunSnapshot;
const saved = { ...snapshot, entrypointId: run.entrypointId, instanceId: run.instanceId };
const step = {
  functionID: 0,
  name: SNAPSHOT_STEP,
  output: saved,
  childWorkflowID: null,
  error: null,
};
type Reader = NonNullable<Parameters<typeof readDecisionCheckpoint>[1]>;
const reader: Reader = {
  async getWorkflowStatus() {
    return status;
  },
  async listWorkflowSteps() {
    return [step];
  },
};

test("a saved graph survives a later edit", async () => {
  const requests: unknown[] = [];
  const statuses: string[] = [];
  const current = structuredClone(saved.definition);
  const checkpoint = { ...saved, definition: structuredClone(current) };
  current.entrypoints[0].blocks[0].config.model.$ref = "inputs.replacement";
  const result = await readDecisionCheckpoint(run, {
    async getWorkflowStatus(id) {
      statuses.push(id);
      return status;
    },
    async listWorkflowSteps(id, options) {
      requests.push([id, options]);
      return [{ ...step, output: checkpoint }];
    },
  });
  expect(result).toEqual(saved.definition);
  expect(result).not.toEqual(current);
  expect(statuses).toEqual([run.id]);
  expect(requests).toEqual([[run.id, { limit: 1 }]]);
});

function withOutput(output: unknown): Reader {
  return {
    ...reader,
    async listWorkflowSteps() {
      return [{ ...step, output }];
    },
  };
}

const main = { ...run, entrypointId: "main", instanceId: "" };

test("an older snapshot defaults to the unbound main entrypoint", async () => {
  expect(await readDecisionCheckpoint(main, withOutput(snapshot))).toEqual(snapshot.definition);
});

async function rejects(candidate: Reader, expectedRun = run) {
  await expect(readDecisionCheckpoint(expectedRun, candidate)).rejects.toThrow(
    /^Cannot verify the saved automation decision graph$/,
  );
}

for (const [name, workflow] of Object.entries({
  "missing status": null,
  "wrong workflow ID": { ...status, workflowID: "other" },
  "wrong workflow name": { ...status, workflowName: "OtherWorkflow" },
  "missing input": { ...status, input: [] },
  "unreadable input": { ...status, input: ["private-input"] },
  "wrong run": { ...status, input: [{ ...input, runId: "other" }] },
  "wrong automation": { ...status, input: [{ ...input, automationId: "copy" }] },
})) {
  test(`rejects workflow with ${name}`, () =>
    rejects({
      ...reader,
      async getWorkflowStatus() {
        return workflow;
      },
    }));
}

for (const [name, steps] of Object.entries({
  "missing workflow": undefined,
  "uncommitted step": [],
  "multiple steps": [step, step],
  "wrong function ID": [{ ...step, functionID: 1 }],
  "wrong name": [{ ...step, name: "other" }],
  "child workflow": [{ ...step, childWorkflowID: "other" }],
  "failed step": [{ ...step, error: new Error("private failure") }],
})) {
  test(`rejects ${name}`, () =>
    rejects({
      ...reader,
      async listWorkflowSteps() {
        return steps;
      },
    }));
}

for (const [name, output] of Object.entries({
  "incomplete output": undefined,
  "missing output": null,
  "unreadable output": "private-output",
  "wrong automation": { ...saved, automationId: "copy" },
  "wrong version": { ...saved, version: 3 },
  "wrong entrypoint": { ...saved, entrypointId: "main" },
  "wrong instance": { ...saved, instanceId: "" },
  "absent entrypoint on a secondary run": { ...snapshot, instanceId: run.instanceId },
  "absent instance on a bound run": { ...snapshot, entrypointId: run.entrypointId },
  "missing definition": { ...saved, definition: undefined },
  "missing saved entrypoint": { ...saved, definition: { ...definition, entrypoints: [] } },
  "invalid block": {
    ...saved,
    definition: { ...definition, blocks: [{ id: "bad", type: "private", config: {} }] },
  },
})) {
  test(`rejects snapshot with ${name}`, () => rejects(withOutput(output)));
}

for (const key of ["entrypointId", "instanceId"]) {
  test(`only defaults an absent ${key}`, async () => {
    await rejects(withOutput({ ...snapshot, [key]: null }), main);
    await rejects(withOutput({ ...snapshot, [key]: undefined }), main);
  });
}

test("hides SDK failures from either read", async () => {
  async function fail(): Promise<never> {
    throw new Error("private SDK details");
  }
  await rejects({ ...reader, getWorkflowStatus: fail });
  await rejects({ ...reader, listWorkflowSteps: fail });
});
