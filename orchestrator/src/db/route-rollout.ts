import { getTableColumns, sql } from "drizzle-orm";
import { getDb } from "./client.ts";
import { sessionRouteRollout, titleRouteRollout } from "./schema.ts";

/** A transaction holds the shared lock until commit or rollback. */
async function readRollout(
  db: ReturnType<typeof getDb>,
  table: typeof sessionRouteRollout | typeof titleRouteRollout,
  level: number,
) {
  const rows = await db
    .select({
      ...getTableColumns(table),
      // The integer decoder accepts a numeric prefix in a malformed text value.
      minimumReader: sql`${table.minimumReader}`,
    })
    .from(table)
    .for("share");
  const name = table === titleRouteRollout ? "Title" : "Session";
  const [row] = rows;
  if (rows.length !== 1) throw new Error(`${name} route control is invalid`);
  const { active, admissionOpen, minimumReader } = row;
  const enabled = table === sessionRouteRollout || ("enabled" in row ? row.enabled : undefined);
  if (
    row.singleton !== true ||
    typeof active !== "boolean" ||
    typeof admissionOpen !== "boolean" ||
    typeof enabled !== "boolean" ||
    typeof minimumReader !== "number" ||
    !Number.isInteger(minimumReader) ||
    (active ? minimumReader < 1 : minimumReader !== 0 || admissionOpen || !enabled)
  ) {
    throw new Error(`${name} route control is invalid`);
  }
  if (minimumReader > level) throw new Error(`${name} routes require a newer orchestrator`);
  return { active, admissionOpen, minimumReader, enabled };
}

export const FRESH_WORKER_READER_LEVEL = 2;

export async function readSessionRollout(db = getDb()) {
  const { active, admissionOpen, minimumReader } = await readRollout(db, sessionRouteRollout, FRESH_WORKER_READER_LEVEL);
  return { active, admissionOpen, minimumReader };
}

export function readTitleRollout(db = getDb()) {
  return readRollout(db, titleRouteRollout, 1);
}
