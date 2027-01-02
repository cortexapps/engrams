import { expect } from "bun:test";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { Pool } from "pg";

import { registerEngineBlocks } from "../automations/engine/blocks/index.ts";
import { validateDefinition } from "../automations/engine/definition.ts";
import { makeAutomationStore } from "../db/automations.ts";
import type { getDb } from "../db/client.ts";
import * as schema from "../db/schema.ts";
import { withTitleDatabase } from "./title-database.ts";

export type Database = ReturnType<typeof getDb>;

export async function withDecisions(run: (db: Database, pool: Pool, url: string) => Promise<void>) {
  await withTitleDatabase(async (pool, url) => {
    for (const table of ["automation", "automation_version", "automation_run"]) {
      await pool.query(`CREATE TABLE ${table} (LIKE public.${table} INCLUDING ALL)`);
    }
    for (const migration of ["0112_legacy_decision_grant", "0116_legacy_decision_capture"]) {
      await pool.query(
        await Bun.file(new URL(`../../drizzle/${migration}.sql`, import.meta.url)).text(),
      );
    }
    await run(drizzle(pool, { schema }), pool, url);
  });
}

export const revision = "openrouter:v1:openrouter.ai";

registerEngineBlocks();
const config = { state: "text", questions: { keep: { type: "yes_no", instructions: "Keep?" } } };
export const workflow = validateDefinition({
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
export const overrides = { choose: { source: 'export default () => "a/current"' } };
export const noCheckpoint = async () => {
  throw new Error("Unexpected checkpoint");
};

export function create(db: Database, definition = workflow, id?: string, builtinKey?: string) {
  return makeAutomationStore(db).create(
    {
      id,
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

export function addRun(
  db: Database,
  automationId: string,
  id: string,
  status: string,
  fields: Partial<typeof schema.automationRun.$inferInsert> = {},
) {
  return db.insert(schema.automationRun).values({
    automationId,
    id,
    status,
    trigger: { source: "manual" },
    startedAt: status === "pending" ? null : new Date(),
    ...fields,
  });
}

export async function rejected(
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

export async function waiter(tx: Database, blocker: number, timeout = 1000) {
  const deadline = performance.now() + timeout;
  while (performance.now() < deadline) {
    const result = await tx.execute<{ pid: number }>(
      sql`SELECT pid FROM pg_locks WHERE NOT granted AND ${blocker}::int = ANY(pg_blocking_pids(pid))`,
    );
    if (result.rows.length) return result.rows[0].pid;
  }
  throw new Error("Expected a blocked transaction");
}
