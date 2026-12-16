import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { getDb } from "../db/client.ts";
import { mcpDestination, type McpDestination } from "../db/schema.ts";
import { oauthCredential } from "../control-plane/client.ts";
import type { authorizationTarget } from "./authorization.ts";

export async function approvedDestination(fingerprint: string) {
  const [row] = await getDb()
    .select()
    .from(mcpDestination)
    .where(eq(mcpDestination.fingerprint, fingerprint));
  return row?.destination;
}

// JSONB does not preserve property order.
export function destinationHash(fingerprint: string, destination: McpDestination) {
  return createHash("sha256")
    .update(JSON.stringify([fingerprint, Object.entries(destination).sort()]))
    .digest("hex");
}

export async function previewDestination(account: ReturnType<typeof authorizationTarget>) {
  const metadata = await oauthCredential.discoverMcpAuthorization(
    {
      endpoint: account.endpoint,
      approvedIssuer: account.auth.issuer,
    },
    { timeoutMs: 20000 },
  );
  const {
    resource,
    issuer,
    authorizationEndpoint,
    tokenEndpoint,
    registrationEndpoint,
    revocationEndpoint,
  } = metadata;
  const destination = {
    resource,
    issuer,
    authorizationEndpoint,
    tokenEndpoint,
    registrationEndpoint,
    revocationEndpoint,
  };
  const hash = destinationHash(account.fingerprint, destination);
  return { destination, hash, metadata };
}

export async function approveDestination(
  fingerprint: string,
  destination: McpDestination,
  previous: string,
) {
  const current = await approvedDestination(fingerprint);
  if ((current ? destinationHash(fingerprint, current) : "") !== previous) return false;
  const rows = current
    ? await getDb()
        .update(mcpDestination)
        .set({ destination })
        .where(
          and(eq(mcpDestination.fingerprint, fingerprint), eq(mcpDestination.destination, current)),
        )
        .returning()
    : await getDb()
        .insert(mcpDestination)
        .values({ fingerprint, destination })
        .onConflictDoNothing()
        .returning();
  return rows.length === 1;
}
