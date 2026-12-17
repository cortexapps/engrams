import { getTableColumns, sql } from "drizzle-orm";
import { getDb } from "./client.ts";
import { titleRouteRollout } from "./schema.ts";

const READER_LEVEL = 1;

/** A transaction holds the shared lock until the title choice commits or rolls back. */
export async function readTitleRollout(db = getDb()) {
  const rows = await db
    .select({
      ...getTableColumns(titleRouteRollout),
      // The integer decoder accepts a numeric prefix in a malformed text value.
      minimumReader: sql`${titleRouteRollout.minimumReader}`,
    })
    .from(titleRouteRollout)
    .for("share");
  const [row] = rows;
  if (
    rows.length !== 1 ||
    row.singleton !== true ||
    typeof row.active !== "boolean" ||
    typeof row.admissionOpen !== "boolean" ||
    typeof row.enabled !== "boolean" ||
    typeof row.minimumReader !== "number" ||
    !Number.isInteger(row.minimumReader) ||
    (row.active
      ? row.minimumReader < 1
      : row.minimumReader !== 0 || row.admissionOpen || !row.enabled)
  ) {
    throw new Error("Title route control is invalid");
  }
  const { active, admissionOpen, minimumReader, enabled } = row;
  if (minimumReader > READER_LEVEL) {
    throw new Error("Title routes require a newer orchestrator");
  }
  return { active, admissionOpen, minimumReader, enabled };
}
