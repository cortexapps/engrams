import { Writable } from "node:stream";
import { isDeepStrictEqual } from "node:util";
import type { DBOSClient } from "@dbos-inc/dbos-sdk";

import type { DecisionCheckpoint } from "../workflows/decision-checkpoint.ts";
import { getDb, getPool } from "./client.ts";
import type { Mode } from "./legacy-decision-capture.ts";
import { automation, legacyDecisionCapture as control } from "./schema.ts";

async function listIds() {
  const rows = await getDb().select({ id: automation.id }).from(automation).orderBy(automation.id);
  return rows.map(({ id }) => id);
}

async function scan(verb: Mode, checkpoint: DecisionCheckpoint) {
  const { migrateWorkflow, checkedControl } = await import("./legacy-decision-capture.ts");
  const db = getDb();
  const ids = await listIds();
  const captured = new Map<string, number>();
  if (verb === "capture") {
    for (const id of ids) {
      captured.set(id, await migrateWorkflow("capture", id, db, checkpoint));
    }
    if (!isDeepStrictEqual(ids, await listIds())) throw new Error();
  }

  for (const id of ids) {
    const count = await migrateWorkflow("verify", id, db, checkpoint);
    if (verb === "capture" && count !== captured.get(id)) throw new Error();
  }

  const row = checkedControl(await db.select().from(control), verb);
  if (ids.length || row.closed || row.configurationRevision !== null) {
    const { readLegacyOpenRouter } = await import("./legacy-openrouter.ts");
    const { configurationRevision } = await readLegacyOpenRouter(db);
    if (row.configurationRevision !== configurationRevision) throw new Error();
  }
  if (!isDeepStrictEqual(ids, await listIds())) throw new Error();
  return ids.length ? "Verified the original automation decisions." : "No automations to check.";
}

async function migrate(verb: Mode) {
  // Configuration validation errors can contain private values.
  const { config } = await import("../config.ts");
  const url = new URL(config.databaseUrl);
  if (!["postgres:", "postgresql:", "socket:"].includes(url.protocol)) throw new Error();

  const sdk = await import("@dbos-inc/dbos-sdk");
  const { readDecisionCheckpoint } = await import("../workflows/decision-checkpoint.ts");
  // pgpass writes file paths and read errors directly to its warning stream.
  const pgpass: { warnTo(stream: Writable): Writable } = require("pgpass");
  pgpass.warnTo(
    new Writable({
      write(_chunk, _encoding, done) {
        console.error("Warning: Cannot use the database password file.");
        done();
      },
    }),
  );
  const pool = getPool();
  let connectionError: Error | undefined;
  function recordError(error: Error) {
    connectionError = error;
  }
  // The pool removes its own error listener while a transaction holds the client.
  pool.on("error", recordError);
  pool.on("connect", (connection) => connection.on("error", recordError));
  let client: DBOSClient | undefined;
  try {
    const result = await scan(verb, async (run) => {
      client ??= await sdk.DBOSClient.create({
        systemDatabaseUrl: config.databaseUrl,
        systemDatabaseSchemaName: "dbos",
        logger: { debug() {}, info() {}, warn() {}, error() {} },
      });
      return readDecisionCheckpoint(run, client);
    });
    if (connectionError) throw connectionError;
    return result;
  } finally {
    try {
      await client?.destroy();
    } finally {
      await pool.end();
    }
  }
}

const [verb, ...extra] = process.argv.slice(2);
if (extra.length || (verb !== "capture" && verb !== "verify")) {
  console.error("Usage: bun src/db/migrate-decisions.ts capture|verify");
  process.exitCode = 1;
} else {
  try {
    console.log(await migrate(verb));
  } catch {
    console.error("Cannot confirm the original automation decisions.");
    // A failed SCRAM exchange can leave a socket outside the pool.
    process.exit(1);
  }
}
