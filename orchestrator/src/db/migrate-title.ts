import { getPool } from "./client.ts";

async function migrate(verb: "capture" | "verify") {
  // The host resolver loads the orchestrator configuration on import.
  const { captureLegacyTitle, verifyLegacyTitle } = await import("./legacy-title-binding.ts");
  const pool = getPool();
  try {
    const { state } = await (verb === "capture" ? captureLegacyTitle() : verifyLegacyTitle());
    if (state === "granted") return "Title permission is granted.";
    if (state === "revoked") return "Title permission is revoked.";
    throw new Error();
  } finally {
    await pool.end();
  }
}

const [verb, ...extra] = process.argv.slice(2);
if (extra.length || (verb !== "capture" && verb !== "verify")) {
  console.error("Usage: bun src/db/migrate-title.ts capture|verify");
  process.exitCode = 1;
} else {
  try {
    console.log(await migrate(verb));
  } catch {
    console.error("Cannot confirm the original title configuration.");
    process.exitCode = 1;
  }
}
