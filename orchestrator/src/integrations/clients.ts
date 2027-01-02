/** Build an SDK client from a coordinator credential and cache it by provider. */

import { resolveIntegrationCredential, resolveIntegrationHost, type RunOpDeps } from "./run-op.ts";
import type { ResolvedCredential } from "../gen/engram/app/v1/integration_op_pb.ts";

export type { ResolvedCredential };

/** The raw token from a single-secret / minted-bearer credential. */
export function asBearer(cred: ResolvedCredential): string {
  if (cred.cred.case === "bearer") return cred.cred.value.token;
  throw new Error(`expected a bearer credential, got "${cred.cred.case ?? "none"}"`);
}

/** The header-name → raw-value map from a multi-secret inject credential (e.g.
 * Datadog's two keys). A bearer collapses to a single Authorization header. */
export function asHeaders(cred: ResolvedCredential): Record<string, string> {
  switch (cred.cred.case) {
    case "headers":
      return cred.cred.value.values;
    case "bearer":
      return { Authorization: `Bearer ${cred.cred.value.token}` };
    default:
      throw new Error(`expected a header credential, got "${cred.cred.case ?? "none"}"`);
  }
}

/** Maps a resolved credential onto a provider's SDK client instance. */
export type IntegrationClientAdapter<T = unknown> = (cred: ResolvedCredential, host: string) => T;

const adapters = new Map<string, IntegrationClientAdapter>();

/** Register a provider's SDK adapter (idempotent; last registration wins). */
export function registerIntegrationClient<T>(
  provider: string,
  adapter: IntegrationClientAdapter<T>,
): void {
  adapters.set(provider, adapter);
}

interface ConnectionSnapshot {
  isCurrent(): Promise<boolean>;
}

interface ClientGuard {
  expectedConfigurationRevision?: string;
  configurationRevision(host: string): string;
  metadataSource: object;
  checkReadiness(): Promise<ConnectionSnapshot | null>;
}

interface CachedClient {
  checked?: {
    revision: string;
    metadataSource: object;
    credentialSource: RunOpDeps["integrationOp"];
    connection: ConnectionSnapshot;
  };
  client: unknown;
  host: string;
  /** epoch ms after which the cached client must be re-resolved. */
  expiresAt: number;
}
const cache = new Map<string, CachedClient>();

/** Maximum cache time for credentials with no expiry. */
const STATIC_TTL_MS = 5 * 60_000;
/** Refresh a minted/expiring credential this far ahead of its stated expiry. */
const EXPIRY_SKEW_MS = 30_000;

/** A guarded client is valid only for the host and connection checked at acquisition. */
export async function getIntegrationClient<T>(
  provider: string,
  deps?: RunOpDeps,
  guard?: ClientGuard,
): Promise<T> {
  const now = Date.now();
  const adapter = adapters.get(provider);
  if (!adapter) throw new Error(`no integration client registered for "${provider}"`);

  const host = await resolveIntegrationHost(provider, deps);
  const hit = cache.get(provider);
  const fresh = hit && hit.host === host && hit.expiresAt > now;

  async function isCurrent(connection: ConnectionSnapshot): Promise<boolean> {
    const current = await connection.isCurrent();
    if ((await resolveIntegrationHost(provider, deps)) !== host) {
      throw new Error("The integration host changed.");
    }
    return current;
  }

  let checked: CachedClient["checked"];
  if (guard) {
    const { expectedConfigurationRevision, metadataSource } = guard;
    const revision = guard.configurationRevision(host);
    if (expectedConfigurationRevision !== undefined && revision !== expectedConfigurationRevision) {
      throw new Error("The integration configuration changed.");
    }
    // A snapshot checks the metadata source that created it.
    const credentialSource = deps?.integrationOp;
    if (
      fresh &&
      hit.checked?.revision === revision &&
      hit.checked.metadataSource === metadataSource &&
      hit.checked.credentialSource === credentialSource
    ) {
      const current = await isCurrent(hit.checked.connection);
      // The entry can expire or be invalidated while the checks run.
      if (current && cache.get(provider) === hit && hit.expiresAt > Date.now()) {
        return hit.client as T;
      }
    }
    const connection = await guard.checkReadiness();
    if (!connection) throw new Error("The integration is not connected.");
    checked = { revision, metadataSource, credentialSource, connection };
  } else if (fresh && !hit.checked) {
    return hit.client as T;
  }

  const cred = await resolveIntegrationCredential(provider, deps);
  if (checked && !(await isCurrent(checked.connection))) {
    throw new Error("The integration connection changed.");
  }
  const client = adapter(cred, host);
  const expiresAt = cred.expiresAt
    ? Date.parse(cred.expiresAt) - EXPIRY_SKEW_MS
    : now + STATIC_TTL_MS;
  cache.set(provider, { client, host, expiresAt, checked });
  return client as T;
}

/** Drop a cached client (e.g. after a credential rotation or an auth failure). */
export function invalidateIntegrationClient(provider: string): void {
  cache.delete(provider);
}
