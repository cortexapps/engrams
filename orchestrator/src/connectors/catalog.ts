import { connectorExtension } from "./extensions.ts";
import {
  isTool,
  nativeAuthorization,
  operationsFor,
  requirements,
  surfaces,
  type Surface,
} from "./mcp.ts";
import {
  type Credential,
  isGraphqlMatch,
  type ConnectorDisplay,
  type Connector,
  resolveSettings,
  settingsComplete,
  effectiveHosts,
  resolveConnectorFederated,
} from "./schema.ts";

// ---------------------------------------------------------------------------
// Connected-status derivation + the member-safe provider catalog (redesign #1)
// ---------------------------------------------------------------------------

export type ConnectorStatus = "connected" | "available" | "needs_reconnect";

/** The coordinator's derived credential lifecycle for an OAuth connector
 * (`OAuthCredentialMeta.status`). */
export type OauthCredentialStatus = "connected" | "expired" | "broken" | "revoked";

/**
 * Whether a connector's credential is configured (*connected*), not yet
 * (*available*), or terminally rejected (*needs_reconnect*). Pure — the caller
 * supplies the org-secret name set, mint requirements, and (for oauth-facet
 * connectors) the coordinator's per-provider credential status:
 *   - oauth  → status comes SOLELY from the sealed credential store. No row ⇒
 *              available; broken/revoked/expired ⇒ needs_reconnect; connected ⇒
 *              connected. `expired` is degraded, not transient: the scanner
 *              refreshes max(30 min, 25% TTL) AHEAD of expiry, so a row only
 *              reaches `expired` after hours of failed refreshes — guest
 *              requests are 401ing by then. Self-healing: the row stays in
 *              the due set; a successful refresh restores `connected`.
 *   - inject → connected ⇔ every `secretRef` exists in the org secret store.
 *   - mint   → connected ⇔ every required mint field exists as an org secret
 *              (caller derives the names as `${kind}.${field}` from the
 *              coordinator's mint-kind registry). None given ⇒ available.
 *   - federated → connected ⇔ an identity provider can fetch the deployment's
 *              issuer documents (`issuerReady`) and the exchange resolves
 *              with the stored settings. No secret exists to check.
 */
export function connectorStatus(
  connector: Connector,
  orgSecretNames: ReadonlySet<string>,
  requiredMintSecretNames: ReadonlyArray<string> = [],
  oauthStatus?: OauthCredentialStatus,
  storedSettings?: Readonly<Record<string, string>>,
  issuerReady = false,
): ConnectorStatus {
  // A setting without a default (e.g. a self-hosted API host) is part of the
  // connection: until it is set there is no host to inject onto.
  if (!settingsComplete(connector, storedSettings)) return "available";
  if (connector.credential.source === "none")
    return nativeAuthorization(connector) ? "available" : "connected";
  if (connector.oauth) {
    if (oauthStatus === undefined) return "available";
    return oauthStatus === "connected" ? "connected" : "needs_reconnect";
  }
  if (connector.credential.source === "inject") {
    // Connected ⇔ every injected header's secret is present in the org store.
    return connector.credential.injects.every(
      (i) => i.secretRef !== undefined && orgSecretNames.has(i.secretRef),
    )
      ? "connected"
      : "available";
  }
  if (connector.credential.source === "federated") {
    if (!issuerReady) return "available";
    try {
      resolveConnectorFederated(connector, storedSettings);
      return "connected";
    } catch {
      return "available";
    }
  }
  if (requiredMintSecretNames.length === 0) return "available";
  return requiredMintSecretNames.every((n) => orgSecretNames.has(n)) ? "connected" : "available";
}

export type CatalogAccess = "read" | "write";

/** One grantable power, derived for display (the slug stays canonical). */
export interface CatalogCapability {
  /** The capability `action` (e.g. `issues:write`). */
  action: string;
  surfaces?: Surface[];
  personalSurfaces?: Surface[];
  access: CatalogAccess;
  /** The asset kind this op surfaces, if any (e.g. `pull_request`). */
  asset?: string;
  /** Operator-facing name, for a provider that serves its own operations. */
  label?: string;
  /** The exact host a curated operation calls. */
  host?: string;
  /** For a host-less operation, the endpoint kind that makes it usable. */
  endpointRule?: "google-api" | "non-google-api";
  /** The connection setting that must have a value for the operation to be usable. */
  requiresSetting?: string;
}

/** Member-safe view of one connector — display identity + the powers it grants +
 * the hosts it opens. Carries NO secretRef / header / template / mint kind, so it
 * is safe to expose to non-admins (the Launch receipt + in-session provenance). */
export interface ProviderCatalogEntry {
  provider: string;
  display: ConnectorDisplay;
  credentialSource: Credential["source"];
  hosts: string[];
  capabilities: CatalogCapability[];
  /**
   * "singleton" — one org-wide credential slot; "named" — an administrator
   * configures connections, each its own authority (ADR 0109). The web used to
   * decide this by hard-coding the one provider it knew was named.
   */
  connectionModel: "singleton" | "named";
  /** ADR 0115: user-scoped credential support, when declared. `tokenHint` is
   * the member-facing setup line for PAT mode. Drives the profile editor's
   * per-integration toggle and the Settings → Credentials cards. */
  userCredential?: { oauth: boolean; token: boolean; tokenHint?: string };
}

/** GET/HEAD/OPTIONS → read; otherwise write (a method-less op is conservatively write). */
function accessOf(method: string | undefined): CatalogAccess {
  const m = (method ?? "").trim().toUpperCase();
  return m === "GET" || m === "HEAD" || m === "OPTIONS" ? "read" : "write";
}

/** A power's access is the level its name declares: `<resource>:read` reads,
 * any other level writes. Only a power with no level takes its operation's
 * access, because an RPC-style API (Slack, Notion search) reads over POST.
 * Mirrored by the web's `powerAccess` (lib/connectorModel.ts). */
export function powerAccess(action: string, operationAccess: CatalogAccess): CatalogAccess {
  const colon = action.lastIndexOf(":");
  if (colon < 0) return operationAccess;
  return action.slice(colon + 1) === "read" ? "read" : "write";
}

/**
 * Project the registry into the member-safe provider catalog. Powers are the
 * union of every operation's `grants`, deduped by action (an asset spec on any
 * op for that action is kept), each tagged with its derived read/write access.
 * Sorted by provider.
 */
export function buildProviderCatalog(
  registry: Map<string, Connector>,
  settingsByProvider: Readonly<Record<string, Readonly<Record<string, string>>>> = {},
): ProviderCatalogEntry[] {
  const entries: ProviderCatalogEntry[] = [];
  for (const connector of registry.values()) {
    const byAction = new Map<string, CatalogCapability>();
    for (const op of connector.operations) {
      // ADR 0059: a GraphQL op's access derives from its operation type
      // (query → read, mutation/subscription → write); a REST op from its
      // method. A power's level in its name overrides both (`powerAccess`).
      const access: CatalogAccess =
        op.match && isGraphqlMatch(op.match)
          ? op.match.operation === "query"
            ? "read"
            : "write"
          : isTool(op.match)
            ? (op.match.access ?? "write")
            : accessOf(op.match?.method);
      for (const action of op.grants) {
        const existing = byAction.get(action);
        if (existing) {
          if (isTool(op.match) && access === "write") existing.access = "write";
          if (existing.asset === undefined && op.asset) existing.asset = op.asset.kind;
          continue;
        }
        byAction.set(action, {
          action,
          access: isTool(op.match) && access === "write" ? "write" : powerAccess(action, access),
          ...(op.asset ? { asset: op.asset.kind } : {}),
        });
      }
    }
    for (const capability of byAction.values()) {
      if (!connector.mcp) continue;
      const selected = surfaces(connector)
        .map((surface) => ({ surface, ops: operationsFor(connector, capability.action, surface) }))
        .filter(({ ops }) => ops.length);
      capability.surfaces = selected.map((s) => s.surface);
      capability.personalSurfaces = selected
        .filter(({ surface, ops }) => requirements(connector, surface, ops).personal)
        .map((s) => s.surface);
    }
    // An extension serves its own operations: their reach depends on each
    // connection, so the catalog lists the hosts the operations name.
    const extension = connectorExtension(connector.provider);
    entries.push({
      provider: connector.provider,
      display: connector.display,
      credentialSource: connector.credential.source,
      hosts: extension
        ? [
            ...new Set(
              extension.operations.flatMap((operation) => (operation.host ? [operation.host] : [])),
            ),
          ]
        : effectiveHosts(
            connector,
            resolveSettings(connector, settingsByProvider[connector.provider]),
          ),
      capabilities: extension
        ? extension.operations.map((operation) => ({
            action: operation.action,
            access: operation.access,
            label: operation.label,
            ...(operation.host ? { host: operation.host } : {}),
            ...(operation.endpointRule ? { endpointRule: operation.endpointRule } : {}),
            ...(operation.requiresSetting ? { requiresSetting: operation.requiresSetting } : {}),
          }))
        : [...byAction.values()],
      connectionModel: connector.connectionModel ?? "singleton",
      ...(connector.userCredential
        ? {
            userCredential: {
              oauth: connector.userCredential.oauth !== undefined,
              token: connector.userCredential.token !== undefined,
              ...(connector.userCredential.token
                ? { tokenHint: connector.userCredential.token.hint }
                : {}),
            },
          }
        : {}),
    });
  }
  entries.sort((a, b) => a.provider.localeCompare(b.provider));
  return entries;
}
