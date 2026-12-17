import { getDb } from "./client.ts";
import { sessionRouteRollout } from "./schema.ts";

const READER_LEVEL = 1;

/** A transaction holds the shared lock until the child selection commits or rolls back. */
export async function readSessionRollout(db = getDb()) {
  const rows = await db.select().from(sessionRouteRollout).for("share");
  const [row] = rows;
  if (
    rows.length !== 1 ||
    row.singleton !== true ||
    typeof row.active !== "boolean" ||
    typeof row.admissionOpen !== "boolean" ||
    !Number.isInteger(row.minimumReader) ||
    (row.active ? row.minimumReader < 1 : row.minimumReader !== 0 || row.admissionOpen)
  ) {
    throw new Error("Session route control is invalid");
  }
  const { active, admissionOpen, minimumReader } = row;
  if (minimumReader > READER_LEVEL) {
    throw new Error("Session routes require a newer orchestrator");
  }
  return { active, admissionOpen, minimumReader };
}
