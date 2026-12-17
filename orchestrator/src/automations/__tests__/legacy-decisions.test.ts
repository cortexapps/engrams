import { expect, test } from "bun:test";

import { canonicalHash } from "../../integrations/grants.ts";
import {
  SLACK_BRAIN_BUILTIN_KEY,
  SLACK_BRAIN_DEFINITION,
  SLACK_BRAIN_DEFINITION_VERSION,
} from "../builtins/slack-brain.ts";
import {
  applyBlockOverrides,
  type AutomationDefinition,
  type BlockDef,
} from "../engine/definition.ts";
import { legacyDecisions, type LegacyDecisionSource } from "../legacy-decisions.ts";

const pin = "typesafe/jev-1.13";
const slack = {
  automationId: "original",
  version: SLACK_BRAIN_DEFINITION_VERSION,
  builtinKey: SLACK_BRAIN_BUILTIN_KEY,
  definition: SLACK_BRAIN_DEFINITION,
  configurationRevision: "Rev-2",
} satisfies LegacyDecisionSource;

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

function workflow(
  ...blocks: BlockDef[]
): LegacyDecisionSource & { definition: AutomationDefinition } {
  return {
    automationId: "workflow",
    version: 2,
    builtinKey: null,
    configurationRevision: "Rev-2",
    definition: {
      engine: 1,
      trigger: { kind: "manual" },
      blocks,
      inputsSchema: [],
      settings: { endSessionsOnFinish: false },
    },
  };
}

test("only the built-in route uses the Slack routing purpose", () => {
  expect(legacyDecisions(slack)).toEqual([
    {
      automationId: slack.automationId,
      version: slack.version,
      blockId: "route",
      purpose: "slack_routing",
      routerId: "openrouter",
      configurationRevision: "Rev-2",
      definitionHash: canonicalHash(slack.definition),
      selectionKind: "omitted",
      modelId: pin,
    },
  ]);
  const copy = { ...slack, automationId: "copy", builtinKey: null };
  expect(legacyDecisions(copy)[0]).toMatchObject({ automationId: "copy", purpose: "decision" });
  expect(
    legacyDecisions({ ...workflow(decide("other")), builtinKey: slack.builtinKey })[0]?.purpose,
  ).toBe("decision");
});

test("each decision keeps its exact selection", () => {
  const source = workflow({
    id: "gate",
    type: "branch",
    config: {
      conditions: { mode: "all", conditions: [{ path: "inputs.on", op: "is_true" }] },
    },
    then: [decide("implicit")],
    else: [decide("explicit", { model: pin })],
  });
  source.definition.entrypoints = [
    {
      id: "secondary",
      trigger: { kind: "manual" },
      blocks: [decide("computed", { model: { $ref: "inputs.model" } })],
    },
  ];
  source.definition.settings.onFinalize = [
    {
      when: ["completed"],
      block: decide("last", { model: "provider/${{ inputs.name }}" }),
    },
  ];
  expect(legacyDecisions(source)).toMatchObject([
    { blockId: "implicit", selectionKind: "omitted", modelId: pin },
    { blockId: "explicit", selectionKind: "literal", modelId: pin },
    { blockId: "computed", selectionKind: "reference", modelId: null },
    { blockId: "last", selectionKind: "template", modelId: null },
  ]);
  const model = "a/Mixed:2-𐀀";
  expect(legacyDecisions(workflow(decide("pick", { model })))[0]?.modelId).toBe(model);
  expect(legacyDecisions(workflow())).toEqual([]);
});

test("a reference to the whole decision config can supply a model", () => {
  const config = decide("pick", { model: "a/first" }).config;
  const source = workflow(
    {
      id: "choose",
      type: "code",
      config: { mode: "value", source: `export default () => (${JSON.stringify(config)})` },
    },
    { id: "pick", type: "decide", config: { $ref: "steps.choose.value" } },
  );
  expect(legacyDecisions(source)).toMatchObject([
    { blockId: "pick", selectionKind: "reference", modelId: null },
  ]);
});

test("an extra $ref field leaves the decision model unchanged", () => {
  const source = workflow(
    decide("implicit", { $ref: "inputs.config" }),
    decide("explicit", { $ref: "inputs.config", model: "a/first" }),
  );
  expect(legacyDecisions(source)).toMatchObject([
    { blockId: "implicit", selectionKind: "omitted", modelId: pin },
    { blockId: "explicit", selectionKind: "literal", modelId: "a/first" },
  ]);
});

test("a saved extra key prevents a whole-config reference even when validation omits it", () => {
  const config = JSON.parse('{"$ref":"inputs.config","__proto__":{}}');
  const source = workflow({ id: "pick", type: "decide", config });
  expect(legacyDecisions(source)).toMatchObject([{ selectionKind: "omitted", modelId: pin }]);
});

test("invalid references to the whole decision config cannot claim the default model", () => {
  for (const config of [{ $ref: "steps.__proto__" }, { $ref: "steps..value" }, { $ref: 1 }]) {
    const source = workflow({ id: "pick", type: "decide", config });
    expect(() => legacyDecisions(source)).toThrow();
  }
});

test("an invalid model is never an omission", () => {
  for (const model of [
    null,
    undefined,
    false,
    1,
    [],
    "",
    " ",
    " model",
    "model\n",
    "a/\0",
    "a/\ud800",
    { $ref: "inputs.__proto__" },
    { $ref: "steps..model" },
    { $ref: 1 },
    { $ref: "inputs.model", extra: true },
  ]) {
    expect(() => legacyDecisions(workflow(decide("pick", { model })))).toThrow();
  }
});

test("invalid identifiers and versions cannot identify a decision", () => {
  for (const id of ["", " ", " padded", "a\u00a0", "a\0", "a\udc00"]) {
    for (const key of ["automationId", "configurationRevision", "builtinKey"]) {
      expect(() => legacyDecisions({ ...slack, [key]: id })).toThrow();
    }
    expect(() => legacyDecisions(workflow(decide(id)))).toThrow();
  }
  for (const version of [0, -1, 1.5, NaN, Infinity, 2 ** 31]) {
    expect(() => legacyDecisions({ ...slack, version })).toThrow();
  }
});

test("a nested block and a finalize hook cannot share an ID", () => {
  const source = workflow({
    id: "gate",
    type: "branch",
    config: { conditions: { mode: "all", conditions: [{ path: "inputs.on", op: "is_true" }] } },
    then: [decide("pick")],
  });
  source.definition.settings.onFinalize = [
    { when: ["failed"], block: { id: "pick", type: "code", config: {} } },
  ];
  expect(() => legacyDecisions(source)).toThrow(/duplicate/i);
});

function onlyHash(source: LegacyDecisionSource): string {
  const rows = legacyDecisions(source);
  expect(rows).toHaveLength(1);
  return rows[0].definitionHash;
}

test("a pinned graph retains its scope after a mutable override", () => {
  const upstream: BlockDef = {
    id: "choose",
    type: "code",
    tunable: ["source"],
    config: { source: 'export default () => "a/first"', mode: "value" },
  };
  const pick = decide("pick", { model: { $ref: "steps.choose.value" } });
  const source = workflow(upstream, pick);
  const pinned = structuredClone(source);
  const original = legacyDecisions(source);
  const definition = applyBlockOverrides(source.definition, {
    choose: { source: 'export default () => "a/second"' },
  });
  expect(onlyHash({ ...source, definition })).not.toBe(original[0].definitionHash);
  expect(legacyDecisions(pinned)).toEqual(original);
  expect(legacyDecisions(source)).toEqual(original);
  const reordered = { ...upstream, config: { mode: "value", source: upstream.config.source } };
  expect(legacyDecisions(workflow(reordered, pick))).toEqual(original);
  const changed = workflow(upstream, decide("pick", { model: { $ref: "inputs.model" } }));
  expect(onlyHash(changed)).not.toBe(original[0].definitionHash);
});

test("the definition hash preserves the whole template including whitespace", () => {
  const model = " " + "provider/".repeat(1024) + "${{ inputs.model }} ";
  const source = workflow(decide("pick", { model }));
  const row = legacyDecisions(source)[0];
  expect(row).toMatchObject({
    selectionKind: "template",
    modelId: null,
    definitionHash: canonicalHash(source.definition),
  });
  const trimmed = workflow(decide("pick", { model: model.trim() }));
  expect(onlyHash(trimmed)).not.toBe(row.definitionHash);
});
