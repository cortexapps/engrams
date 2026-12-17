/** The caller must check permissions before using a saved choice. */
import { and, eq, sql, type Column } from "drizzle-orm";
import { z } from "zod";

import {
  backgroundIdentifier,
  decodeDecisionRoute,
  decodeTitleChoice,
  type DecisionRoute,
  type TitleChoice,
} from "../model-routers/background.ts";
import { getDb } from "./client.ts";
import { decisionStepRoute, titleEventRoute } from "./schema.ts";

const eventIndex = z.bigint().nonnegative().max(9223372036854775807n);

// Check the version before JS rounds decimals. Keep the row so the decoder rejects
// a mismatch. Raw SQL also prevents Drizzle from parsing JSON strings twice.
function savedChoice(column: Column) {
  return sql<unknown>`CASE WHEN (${column} -> 'version') = '1'::jsonb THEN ${column} END`;
}

function titleEventKey(sessionId: string, eventIdx: bigint) {
  return {
    sessionId: backgroundIdentifier.parse(sessionId),
    eventIdx: eventIndex.parse(eventIdx),
  };
}

export async function readTitleChoice(
  sessionId: string,
  eventIdx: bigint,
  db = getDb(),
): Promise<TitleChoice | null> {
  const key = titleEventKey(sessionId, eventIdx);
  const t = titleEventRoute;
  const [row] = await db
    .select({ choice: savedChoice(t.choice) })
    .from(t)
    .where(and(eq(t.sessionId, key.sessionId), eq(t.eventIdx, key.eventIdx)));
  return row ? decodeTitleChoice(row.choice) : null;
}

export async function insertTitleChoice(
  sessionId: string,
  eventIdx: bigint,
  choice: TitleChoice,
  tx: ReturnType<typeof getDb>,
): Promise<TitleChoice> {
  await tx
    .insert(titleEventRoute)
    .values({ ...titleEventKey(sessionId, eventIdx), choice: decodeTitleChoice(choice) })
    .onConflictDoNothing();
  // Under READ COMMITTED a competing insert can be visible only to the next statement.
  const winner = await readTitleChoice(sessionId, eventIdx, tx);
  if (!winner) throw new Error("Could not read the saved title choice.");
  return winner;
}

export async function readDecisionRoute(
  runId: string,
  framePath: string,
  db = getDb(),
): Promise<DecisionRoute | null> {
  backgroundIdentifier.parse(runId);
  backgroundIdentifier.parse(framePath);
  const t = decisionStepRoute;
  const [row] = await db
    .select({ choice: savedChoice(t.choice) })
    .from(t)
    .where(and(eq(t.runId, runId), eq(t.framePath, framePath)));
  return row ? decodeDecisionRoute(row.choice) : null;
}
