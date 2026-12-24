/** Read saved choices. The caller must check permissions before use. */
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

export async function readTitleChoice(
  sessionId: string,
  eventIdx: bigint,
  db = getDb(),
): Promise<TitleChoice | null> {
  backgroundIdentifier.parse(sessionId);
  eventIndex.parse(eventIdx);
  const t = titleEventRoute;
  const [row] = await db
    .select({ choice: savedChoice(t.choice) })
    .from(t)
    .where(and(eq(t.sessionId, sessionId), eq(t.eventIdx, eventIdx)));
  return row ? decodeTitleChoice(row.choice) : null;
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
