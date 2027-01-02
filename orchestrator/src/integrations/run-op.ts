/**
 * Server-side, sessionless integration invocation (the "IntegrationOp" seam).
 *
 * Two modes, both resolved coordinator-side from one connector:
 *   - {@link runIntegrationOp}            — Mode A: the coordinator makes the
 *     authenticated call; the credential never leaves it. The caller supplies the
 *     request (method/path/body), so no connector `operation` template is needed.
 *   - {@link resolveIntegrationCredential} — Mode B: the coordinator returns the
 *     resolved credential so an off-the-shelf SDK can run in-process (see
 *     ./clients.ts). The token crosses to the orchestrator tier, never to a guest.
 *
 * The orchestrator owns the connector catalog; it compiles a connector's
 * `credential` block into a wire `CredentialSpec` and the coordinator (the only
 * tier that can unseal/mint) executes — mirroring `IntegrationService.testConnector`.
 *
 * A federated connector is the exception: it stores no secret and the
 * orchestrator holds the signing keys, so both modes run in this process.
 */

import { create } from "@bufbuild/protobuf";

import { config } from "../config.ts";
import {
  effectiveHosts,
  loadRegistry,
  renderInjectHeaders,
  resolveConnectorFederated,
  resolveSettings,
  storedSettingsOf,
  type Connector,
  type FederatedConnector,
} from "../connectors/registry.ts";
import { makeConnectorStore } from "../db/connectors.ts";
import { makeIntegrationConnectionStore } from "../db/integration-connections.ts";
import { getDb } from "../db/client.ts";
import { integrationOp as defaultIntegrationOp } from "../control-plane/client.ts";
import {
  CredentialSpecSchema,
  ResolvedCredentialSchema,
} from "../gen/engram/app/v1/integration_op_pb.ts";
import type { ResolvedCredential } from "../gen/engram/app/v1/integration_op_pb.ts";
import type { MessageInitShape } from "@bufbuild/protobuf";
import { makeFederatedMinter, type FederatedMinter, type FederatedToken } from "./federated-mint.ts";
import { makeGuardedHttps, type HttpsClient } from "./guarded-https.ts";

/** The slice of the coordinator IntegrationOpService this module calls. */
export type IntegrationOpClient = Pick<
  typeof defaultIntegrationOp,
  "runIntegrationOp" | "resolveIntegrationCredential"
>;

export interface RunOpDeps {
  connectors?: { list(): Promise<ReadonlyArray<{ provider: string; config: unknown }>> };
  integrationOp?: IntegrationOpClient;
  /** Resolve the provider's default connection id (the OAuth credential
   * subject, ADR 0106 addendum). Overridable for tests. */
  connectionIdFor?: (provider: string, displayName: string) => Promise<string>;
  /** The provider's stored connector settings (its default connection's
   * `config.settings`), which pick the host. Overridable for tests. */
  settingsFor?: (provider: string) => Promise<Record<string, string>>;
  federated?: FederatedMinter;
  /** The client for a federated connector's request. */
  https?: HttpsClient;
  now?: () => Date;
}

let sharedMinter: FederatedMinter | undefined;
let sharedHttps: HttpsClient | undefined;
/** The server-side token of each connection, with the exchange it came from. */
const federatedTokens = new Map<string, { exchange: string; token: FederatedToken }>();
/** A cached token is not used in its last minute. */
const TOKEN_REUSE_MARGIN_MS = 60_000;

/**
 * The access token of a federated connector for a call with no session. Only
 * the `connection` subject scope has an identity without a session or a
 * profile.
 */
async function federatedToken(
  c: FederatedConnector,
  stored: Readonly<Record<string, string>>,
  deps?: RunOpDeps,
): Promise<FederatedToken> {
  const federated = resolveConnectorFederated(c, stored);
  if (federated.subjectScope !== "connection") {
    throw new Error(
      `connector "${c.provider}" has one identity for each ${federated.subjectScope}; a server-side call has none`,
    );
  }
  const connectionIdFor = deps?.connectionIdFor ?? defaultConnectionIdFor;
  const connectionId = await connectionIdFor(c.provider, `${c.display.name} (default)`);
  const now = (deps?.now ?? (() => new Date()))();
  const exchange = JSON.stringify(federated);
  const cached = federatedTokens.get(connectionId);
  if (
    cached?.exchange === exchange &&
    cached.token.expiresAt.getTime() - now.getTime() > TOKEN_REUSE_MARGIN_MS
  ) {
    return cached.token;
  }
  const minter = deps?.federated ?? (sharedMinter ??= makeFederatedMinter());
  const token = await minter.mint(
    { provider: c.provider, federated },
    {
      sessionId: crypto.randomUUID(),
      organizationId: config.deploymentId,
      connectionId,
      provider: c.provider,
      userId: "automation",
      profileId: null,
      profileSnapshotId: null,
    },
  );
  federatedTokens.set(connectionId, { exchange, token });
  return token;
}

async function defaultConnectionIdFor(provider: string, displayName: string): Promise<string> {
  const row = await makeIntegrationConnectionStore(getDb()).ensureDefault(provider, displayName);
  return row.id;
}

async function defaultSettingsFor(provider: string): Promise<Record<string, string>> {
  const row = await makeIntegrationConnectionStore(getDb()).getDefault(provider);
  return storedSettingsOf(row?.config);
}

export class IntegrationHostChangedError extends Error {
  constructor(provider: string) {
    super(`connector "${provider}" host changed`);
  }
}

/** A request to the connector's configured host. */
export interface IntegrationOpRequest {
  method: string;
  /** Path + optional query, e.g. "/api/chat.postMessage". */
  path: string;
  /** The configured host must match this value before the request can run. */
  expectedHost?: string;
  /** Optional body; strings are UTF-8 encoded. */
  body?: Uint8Array | string;
  /** Defaults to "application/json" when a body is present. */
  contentType?: string;
}

export interface IntegrationOpResult {
  status: number;
  body: Uint8Array;
  contentType: string;
  truncated: boolean;
}

/** Compile a connector's credential block into the wire CredentialSpec. The
 * coordinator is connector-agnostic — it resolves from exactly this. An
 * oauth-facet connector carries its sealed-store connection id (ADR 0106
 * addendum): the coordinator resolves + refreshes the access token and Mode B
 * returns it with a real `expires_at` for the SDK cache. */
async function credentialSpec(
  c: Connector,
  deps?: RunOpDeps,
  host?: string,
): Promise<MessageInitShape<typeof CredentialSpecSchema>> {
  if (c.credential.source === "none" || c.credential.source === "federated") {
    throw new Error(`connector "${c.provider}" has no credential the coordinator can resolve`);
  }
  if (c.credential.source === "mint") {
    // The coordinator resolves the mint engine by PROVIDER id (not the kind).
    return { source: "mint", mintProvider: c.provider, injects: [] };
  }
  const connectionIdFor = deps?.connectionIdFor ?? defaultConnectionIdFor;
  return {
    source: "inject",
    mintProvider: "",
    oauthConnectionId: c.oauth
      ? await connectionIdFor(c.provider, `${c.display.name} (default)`)
      : "",
    injects: c.credential.injects
      .filter((i) => host === undefined || i.hosts === undefined || i.hosts.includes(host))
      .map((i) => ({
        header: i.header,
        template: i.template ?? "{}",
        secretRef: i.secretRef ?? "",
      })),
  };
}

async function resolveConnector(provider: string, deps?: RunOpDeps): Promise<Connector> {
  const source = deps?.connectors ?? makeConnectorStore(getDb());
  const registry = await loadRegistry(source);
  const c = registry.get(provider);
  if (!c) throw new Error(`unknown connector "${provider}"`);
  return c;
}

/**
 * The stored setting values of a connector. Only a connector that declares
 * settings has values to read; the rest need no connection lookup.
 */
async function storedSettings(c: Connector, deps?: RunOpDeps): Promise<Record<string, string>> {
  const settingsFor = deps?.settingsFor ?? defaultSettingsFor;
  return (c.settings ?? []).length > 0 ? settingsFor(c.provider) : {};
}

/** The host from the same connection settings that the egress policy uses. */
function hostOf(c: Connector, stored: Readonly<Record<string, string>>): string {
  const host = effectiveHosts(c, resolveSettings(c, stored))[0];
  if (!host) throw new Error(`connector "${c.provider}" has no host`);
  return host;
}

async function connectorHost(c: Connector, deps?: RunOpDeps): Promise<string> {
  return hostOf(c, await storedSettings(c, deps));
}

export async function resolveIntegrationHost(provider: string, deps?: RunOpDeps): Promise<string> {
  return connectorHost(await resolveConnector(provider, deps), deps);
}

/** Issue one authenticated request to the connector's configured host. */
export async function runIntegrationOp(
  provider: string,
  req: IntegrationOpRequest,
  deps?: RunOpDeps,
): Promise<IntegrationOpResult> {
  const client = deps?.integrationOp ?? defaultIntegrationOp;
  const c = await resolveConnector(provider, deps);
  // One read: the host and the exchange come from the same setting values.
  const stored = await storedSettings(c, deps);
  const host = hostOf(c, stored);
  if (req.expectedHost !== undefined && req.expectedHost !== host) {
    throw new IntegrationHostChangedError(provider);
  }
  if (c.credential.source === "federated") {
    // Without the slash, the path would extend the hostname.
    if (!req.path.startsWith("/")) throw new Error('the request path must start with "/"');
    const { token } = await federatedToken({ ...c, credential: c.credential }, stored, deps);
    const https = deps?.https ?? (sharedHttps ??= makeGuardedHttps());
    const requestBody = typeof req.body === "string" ? req.body : req.body && new TextDecoder().decode(req.body);
    const response = await https({
      url: `https://${host}${req.path}`,
      method: req.method,
      headers: {
        ...renderInjectHeaders(c.credential.injects, host, token),
        ...(requestBody ? { "content-type": req.contentType ?? "application/json" } : {}),
      },
      ...(requestBody ? { body: requestBody } : {}),
    });
    return {
      status: response.status,
      body: new TextEncoder().encode(response.body),
      contentType: response.contentType ?? "",
      // The client fails a response over its size limit; it never cuts one.
      truncated: false,
    };
  }
  const body =
    typeof req.body === "string" ? new TextEncoder().encode(req.body) : (req.body ?? new Uint8Array());
  const resp = await client.runIntegrationOp({
    provider,
    host,
    method: req.method,
    path: req.path,
    body,
    contentType: req.contentType ?? "",
    credential: await credentialSpec(c, deps, host),
  });
  return {
    status: resp.status,
    body: resp.body,
    contentType: resp.contentType,
    truncated: resp.truncated,
  };
}

/**
 * Mode B — resolve a connector's credential to its raw material so an in-process
 * SDK can use it (see {@link getIntegrationClient}). Audit-logged coordinator-side.
 */
export async function resolveIntegrationCredential(
  provider: string,
  deps?: RunOpDeps,
): Promise<ResolvedCredential> {
  const client = deps?.integrationOp ?? defaultIntegrationOp;
  const c = await resolveConnector(provider, deps);
  if (c.credential.source === "federated") {
    const { token, expiresAt } = await federatedToken(
      { ...c, credential: c.credential },
      await storedSettings(c, deps),
      deps,
    );
    return create(ResolvedCredentialSchema, {
      cred: { case: "bearer", value: { token } },
      expiresAt: expiresAt.toISOString(),
    });
  }
  const resp = await client.resolveIntegrationCredential({
    provider,
    credential: await credentialSpec(c, deps),
  });
  if (!resp.credential) throw new Error(`no credential resolved for "${provider}"`);
  return resp.credential;
}
