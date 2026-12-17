import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";
import { ZodError } from "zod";

import { framePath } from "../automations/engine/step-name.ts";
import { readDecisionRoute, readTitleChoice } from "../db/background-routes.ts";
import { getDb } from "../db/client.ts";
import {
  automation,
  automationRun,
  automationStepRun,
  consumerCursor,
  decisionStepRoute,
  titleEventRoute,
} from "../db/schema.ts";
import { decodeDecisionRoute, decodeTitleChoice } from "../model-routers/background.ts";
import { makeCursorStore } from "../listeners/cursor-store.ts";

const title = {
  version: 1,
  kind: "route",
  purpose: "title",
  operation: "generate_text",
  routerId: "retired",
  modelId: "a/Mixed:2",
  protocol: "text",
  apiOperation: "chat.completions",
  adapterVersion: "a1",
  configurationRevision: "c2",
  policyRevision: "p3",
} as const;
const skip = { version: 1, kind: "skip", purpose: "title" } as const;
const decision = {
  ...title,
  purpose: "decision",
  operation: "decide",
  scoringVersion: "s4",
} as const;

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

test("malformed saved JSON does not leak data in errors", () => {
  for (const [choice, decode] of [[title, decodeTitleChoice], [skip, decodeTitleChoice], [decision, decodeDecisionRoute]] as const) {
    for (const invalid of [
      null, [], JSON.stringify(choice), { ...choice, version: "1" }, { ...choice, version: 2 },
      { ...choice, credential: "private" }, { ...choice, ["__proto__"]: "private" },
      ...["", " padded", "x\ud800", "x\0"].map(modelId => ({ ...choice, modelId })),
    ]) {
      expect(() => decode(invalid)).toThrow(/^Invalid saved background choice\.$/);
    }
  }
});

describe.skipIf(!process.env["ORCHESTRATOR_DATABASE_URL"])("saved background routes", () => {
  const session = crypto.randomUUID();
  const otherSession = crypto.randomUUID();
  const automationId = crypto.randomUUID();
  const runId = `autorun:${automationId}:manual:1`;
  const otherRun = `autorun:${automationId}:manual:2`;

  beforeAll(async () => {
    const db = getDb();
    await db.insert(automation).values({ id: automationId, name: "Route test" });
    const trigger = { source: "manual", receivedAt: "2026-08-21T10:00:00Z" } as const;
    await db.insert(automationRun).values([
      { id: runId, automationId, trigger },
      { id: otherRun, automationId, trigger },
    ]);
  });

  afterAll(async () => {
    const db = getDb();
    await db.delete(automation).where(eq(automation.id, automationId));
    await db.delete(consumerCursor).where(eq(consumerCursor.sessionId, session));
    await db
      .delete(titleEventRoute)
      .where(inArray(titleEventRoute.sessionId, [session, otherSession]));
  });

  test("the title cursor can move without changing a saved event", async () => {
    const db = getDb();
    const max = 9223372036854775807n;
    await db.insert(titleEventRoute).values([
      { sessionId: session, eventIdx: 0n, choice: title },
      { sessionId: session, eventIdx: 9007199254740992n, choice: title },
      { sessionId: session, eventIdx: 9007199254740993n, choice: skip },
      { sessionId: session, eventIdx: max, choice: skip },
      { sessionId: otherSession, eventIdx: 0n, choice: skip },
    ]);

    expect(await readTitleChoice(session, 0n)).toEqual(title);
    expect(await readTitleChoice(otherSession, 0n)).toEqual(skip);
    expect(await readTitleChoice(session, 9007199254740992n)).toEqual(title);
    expect(await readTitleChoice(session, 9007199254740993n)).toEqual(skip);
    expect(await readTitleChoice(session, max)).toEqual(skip);
    expect(await readTitleChoice(otherSession, 9007199254740993n)).toBeNull();
    const cursor = makeCursorStore();
    await cursor.set(session, "title", max);
    expect(await cursor.get(session, "title")).toBe(max);
    expect(await readTitleChoice(session, 9007199254740992n)).toEqual(title);
    expect(await readTitleChoice(session, 9007199254740993n)).toEqual(skip);
  });

  test("two retries share a frame and two loop iterations do not", async () => {
    const db = getDb();
    const loop = (iteration: number) =>
      framePath([{ blockId: "loop", iteration }, { blockId: "route" }]);
    const hook = framePath([{ blockId: "__finalize__" }, { blockId: "route" }]);
    const second = { ...decision, scoringVersion: "s5" };
    const slack = { ...decision, purpose: "slack_routing" } as const;
    const other = { ...decision, configurationRevision: "c6" };
    await db.insert(decisionStepRoute).values([
      { runId: otherRun, framePath: loop(0), choice: decision },
      { runId: otherRun, framePath: loop(1), choice: second },
      { runId: otherRun, framePath: hook, choice: slack },
      { runId, framePath: loop(0), choice: other },
    ]);
    for (const attempt of [1, 2]) {
      await db.insert(automationStepRun).values({ runId: otherRun, blockId: loop(0), attempt });
      expect(await readDecisionRoute(otherRun, loop(0))).toEqual(decision);
    }
    expect(await readDecisionRoute(otherRun, loop(1))).toEqual(second);
    expect(await readDecisionRoute(otherRun, hook)).toEqual(slack);
    expect(await readDecisionRoute(otherRun, "route")).toBeNull();
    expect(await readDecisionRoute(runId, loop(0))).toEqual(other);
    await db.delete(automationRun).where(eq(automationRun.id, otherRun));
    expect(await readDecisionRoute(otherRun, loop(0))).toBeNull();
    expect(await readDecisionRoute(runId, loop(0))).toEqual(other);
  });

  test("invalid keys fail before the query", async () => {
    for (const id of ["", " ", " a", "a\t", "a\0", "a\ud800"]) {
      await expect(readTitleChoice(id, 0n)).rejects.toThrow(ZodError);
      await expect(readDecisionRoute(id, "route")).rejects.toThrow(ZodError);
      await expect(readDecisionRoute(runId, id)).rejects.toThrow(ZodError);
    }
    for (const idx of [-1n, 1n << 63n, 0, "0"]) {
      await expect(Reflect.apply(readTitleChoice, null, [session, idx])).rejects.toThrow(ZodError);
    }
  });

  test("Postgres rejects duplicate keys, negative indices and non-object choices", async () => {
    const db = getDb();
    const event = (choice: unknown, eventIdx = 1n) =>
      db.insert(titleEventRoute).values({ sessionId: session, eventIdx, choice }).execute();
    const step = (choice: unknown) =>
      db.insert(decisionStepRoute).values({ runId, framePath: "unique", choice }).execute();

    for (const value of [[], JSON.stringify(title), sql`'null'::jsonb`]) {
      await expect(event(value)).rejects.toMatchObject({ cause: { code: "23514" } });
      await expect(step(value)).rejects.toMatchObject({ cause: { code: "23514" } });
    }
    await expect(event(null)).rejects.toMatchObject({ cause: { code: "23502" } });
    await expect(step(null)).rejects.toMatchObject({ cause: { code: "23502" } });
    await expect(event(title, -1n)).rejects.toMatchObject({ cause: { code: "23514" } });
    await event(title);
    await step(decision);
    await expect(event(skip)).rejects.toMatchObject({ cause: { code: "23505" } });
    await expect(step(decision)).rejects.toMatchObject({ cause: { code: "23505" } });
  });

  test("bad records and versions that round to one fail closed", async () => {
    const db = getDb();
    const future = (value: object) =>
      sql`${JSON.stringify(value)}::jsonb || '{"version":1.00000000000000001}'::jsonb`;
    const invalid = [
      [decision, title],
      [
        { ...title, policyRevision: undefined },
        { ...decision, scoringVersion: undefined },
      ],
      [
        { ...skip, credential: "private" },
        { ...decision, ["__proto__"]: "private" },
      ],
      [future(skip), future(decision)],
    ] as const;
    for (const [i, [badTitle, badDecision]] of invalid.entries()) {
      const eventIdx = BigInt(i + 2);
      const path = `invalid[${i}]`;
      await db.insert(titleEventRoute).values({ sessionId: session, eventIdx, choice: badTitle });
      await db.insert(decisionStepRoute).values({ runId, framePath: path, choice: badDecision });
      const error = /^Invalid saved background choice\.$/;
      await expect(readTitleChoice(session, eventIdx)).rejects.toThrow(error);
      await expect(readDecisionRoute(runId, path)).rejects.toThrow(error);
    }
  });

  test("database errors cannot become absent choices", async () => {
    for (const read of [
      (db: ReturnType<typeof getDb>) => readTitleChoice(session, 0n, db),
      (db: ReturnType<typeof getDb>) => readDecisionRoute(runId, "route", db),
    ]) {
      await expect(
        getDb().transaction(async (tx) => {
          await tx.execute(sql`SET LOCAL search_path = pg_catalog`);
          return read(tx);
        }),
      ).rejects.toMatchObject({ cause: { code: "42P01" } });
    }
  });
});
