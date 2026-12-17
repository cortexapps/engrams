import { expect, test } from "bun:test";

import { decodeDecisionRoute, decodeTitleChoice } from "../model-routers/background.ts";

const title = {
  version: 1,
  kind: "route",
  purpose: "title",
  operation: "generate_text",
  routerId: "openrouter",
  modelId: "deepseek/deepseek-v4-flash",
  protocol: "text",
  apiOperation: "chat.completions",
  adapterVersion: "a1",
  configurationRevision: "c2",
  policyRevision: "p3",
} as const;

const decision = {
  ...title,
  purpose: "decision",
  operation: "decide",
  modelId: "typesafe/jev-1.13",
  scoringVersion: "s4",
} as const;
const skip = { version: 1, kind: "skip", purpose: "title" } as const;

test("a title choice cannot serve a decision", () => {
  expect(decodeTitleChoice(title)).toEqual(title);
  expect(decodeTitleChoice(skip)).toEqual(skip);
  expect(decodeDecisionRoute(decision)).toEqual(decision);
  const slack = { ...decision, purpose: "slack_routing" } as const;
  expect(decodeDecisionRoute(slack)).toEqual(slack);
  const other = { ...title, routerId: "fixture", protocol: "custom-text", apiOperation: "invoke" };
  expect(decodeTitleChoice(other)).toEqual(other);

  for (const value of [title, skip, { ...decision, scoringVersion: "" }]) {
    expect(() => decodeDecisionRoute(value)).toThrow();
  }
  for (const value of [decision, { ...title, scoringVersion: "s4" }, { ...skip, routerId: "r" }]) {
    expect(() => decodeTitleChoice(value)).toThrow();
  }
});

const cases = [
  [title, decodeTitleChoice],
  [skip, decodeTitleChoice],
  [decision, decodeDecisionRoute],
] as const;

test("invalid options give no usable choice or private data in errors", () => {
  const sentinel = "private-sentinel";
  for (const [choice, decode] of cases) {
    let getterCalled = false;
    const invalid: unknown[] = [
      ...Object.keys(choice).map((key) =>
        Object.fromEntries(Object.entries(choice).filter(([field]) => field !== key)),
      ),
      { ...choice, version: "1" },
      { ...choice, version: 2 },
      { ...choice, kind: sentinel },
      { ...choice, purpose: sentinel },
      { ...choice, operation: sentinel },
      { ...choice, credential: sentinel },
      { ...choice, [sentinel]: true },
      { ...choice, ["__proto__"]: sentinel },
      Object.create(choice),
      Object.assign(Object.create({ [sentinel]: true }), choice),
      Object.defineProperty({ ...choice }, "version", {
        get() {
          getterCalled = true;
          return choice.version;
        },
      }),
      new Proxy(choice, {
        ownKeys() {
          throw new Error(sentinel);
        },
      }),
      { ...choice, [Symbol(sentinel)]: true },
      Object.defineProperty({ ...choice }, sentinel, { value: true }),
      JSON.stringify(choice),
      null,
      [],
    ];
    for (const key of Object.keys(choice)) {
      if (["version", "purpose", "kind", "operation"].includes(key)) continue;
      for (const value of ["", " padded", "x\ud800", "x\0"]) {
        invalid.push({ ...choice, [key]: value });
      }
    }
    for (const value of invalid) {
      expect(() => decode(value)).toThrow(/^Invalid saved background choice\.$/);
    }
    expect(getterCalled).toBe(false);
  }
});
