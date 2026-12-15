import { mcpEnabled } from "../integrations/selection.ts";
/**
 * Native IntegrationService (ADR 0057 C3) — connector catalog CRUD (Plane B).
 *
 * Orchestrator-native (like ProfileService), registered before the passthrough.
 * Connectors live in the orchestrator DB (the `connector` table, C1); the
 * built-ins (`github`/`datadog`) are read-only file seeds surfaced alongside
 * custom ones. Admin-only. `config_json` is the raw connector JSON, validated by
 * `parseConnector` (the admin-trust boundary) on write.
 *
 * Injectable deps (getSession, connectors) for tests.
 */

import { destination } from "../connectors/resolve.ts";
import { authorizationTarget, resolveBinding } from "../integrations/authorization.ts";
import { defaultCatalog, type MountCatalogClient } from "../skills/catalog.ts";
import { nativeAuthorization, surfaces } from "../connectors/mcp.ts";
import type { GetSession } from "../auth/types.ts";
import { ConnectError, Code } from "@connectrpc/connect";
import type { ConnectRouter } from "@connectrpc/connect";

import { IntegrationService } from "../gen/engram/app/v1/integration_pb.ts";
import type { MintKind } from "../gen/engram/app/v1/mint_pb.ts";
import { getSessionFromHeaders } from "../auth/session.ts";
import { requireAdmin, requireUser } from "./require.ts";
import { config } from "../config.ts";
import { errorMessage } from "../log.ts";
import { getDb } from "../db/client.ts";
import { makeConnectorStore, type ConnectorStore } from "../db/connectors.ts";
import { makeConnectorLogoStore, type ConnectorLogoStore } from "../db/connector-logos.ts";
import {
  connectorRegistry,
  parseConnector,
  renderInjectHeaders,
  resolveConnectorFederated,
  type FederatedConnector,
  loadRegistry,
  buildProviderCatalog,
  connectorStatus,
  effectiveHosts,
  resolveSettings,
  storedSettingsOf,
  connectionSettings,
  settingsComplete,
  splitHostsValue,
  validateSettingValue,
  type Connector,
  type OauthCredentialStatus,
} from "../connectors/registry.ts";
import {
  orgSecret as defaultOrgSecret,
  mint as defaultMint,
  integrationOp as defaultIntegrationOp,
  oauthCredential as defaultOauthCredential,
} from "../control-plane/client.ts";
import { OauthSubjectKind } from "../gen/engram/app/v1/oauth_pb.ts";
import {
  makeIntegrationConnectionStore,
  type IntegrationConnectionRow,
  type IntegrationConnectionStore,
} from "../db/integration-connections.ts";
import { makeProfileStore, type ProfileStore } from "../db/profiles.ts";
import { makeIntegrationOidcKeyStore } from "../db/integration-oidc-keys.ts";
import { connectorExtension } from "../connectors/extensions.ts";
import { makeFederatedMinter, type FederatedMinter } from "../integrations/federated-mint.ts";
import { makeGuardedHttps, type HttpsClient } from "../integrations/guarded-https.ts";
import {
  OIDC_JWKS_SUFFIX,
  assertionSubject,
  connectionIssuer,
  issuerProblem,
  oidcIssuer,
  subjectFormat,
} from "../integrations/oidc.ts";

/** Logo upload cap — comfortably fits an SVG (KBs) or a square PNG at icon size. */
const LOGO_MAX_BYTES = 512 * 1024;

/** Same-origin serve path for a provider's uploaded logo (rendered via <img>). */
function logoUrl(provider: string): string {
  return `/api/v1/integrations/${encodeURIComponent(provider)}/logo`;
}

/** Sniff the logo's MIME from its bytes (we accept only SVG or PNG). Null = reject. */
function sniffLogoMediaType(data: Uint8Array): string | null {
  // PNG magic: 89 50 4E 47 0D 0A 1A 0A
  const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (data.length >= 8 && PNG.every((b, i) => data[i] === b)) return "image/png";
  // SVG: XML text whose first element is <svg> (allow a leading <?xml?>/BOM/space).
  const head = new TextDecoder().decode(data.slice(0, 512)).replace(/^﻿/, "").toLowerCase();
  if (head.includes("<svg")) return "image/svg+xml";
  return null;
}

export type { GetSession } from "../auth/types.ts";

/** The slice of the coordinator OrgSecretService this service reads/writes. */
export interface OrgSecretAccess {
  listSecrets(req: Record<string, never>): Promise<{ secrets: Array<{ name: string }> }>;
  putSecret(req: { name: string; value: string }): Promise<unknown>;
}
/** The slice of the coordinator MintService this service reads. */
export interface MintAccess {
  listMintKinds(req: Record<string, never>): Promise<{ mintKinds: MintKind[] }>;
}
/** The slice of OAuthCredentialService the status surface reads: a kind-wide
 * listing of connector credentials (empty subject id). */
export interface OauthCredentialAccess {
  discoverMcpAuthorization?: typeof defaultOauthCredential.discoverMcpAuthorization;
  listCredentials(req: {
    subject: { kind: OauthSubjectKind; id: string };
  }): Promise<{ credentials: Array<{ provider: string; status: string }> }>;
}
/** The slice of IntegrationOpService the connector test rides (its
 * generalization subsumed the retired MintService.RunConnectorTest): one
 * benign authenticated GET; the spec carries draft overrides and, for an
 * oauth-facet connector, the sealed-store connection id. */
export interface IntegrationOpAccess {
  runIntegrationOp(req: {
    provider: string;
    host: string;
    method: string;
    path: string;
    body: Uint8Array;
    contentType: string;
    credential: {
      source: string;
      injects: Array<{ header: string; template: string; secretRef: string; draftSecret: string }>;
      mintProvider: string;
      oauthConnectionId: string;
      mintKind: string;
      mintDraftFields: Record<string, string>;
      probe: boolean;
    };
  }): Promise<{ status: number; body: Uint8Array }>;
}

export interface IntegrationDeps {
  discovery?: Pick<typeof defaultIntegrationOp,"discoverMcpTools">;
  mountCatalog?: MountCatalogClient;
  getSession?: GetSession;
  connectors?: ConnectorStore;
  connectorLogos?: ConnectorLogoStore;
  orgSecret?: OrgSecretAccess;
  mint?: MintAccess;
  integrationOp?: IntegrationOpAccess;
  oauthCredential?: OauthCredentialAccess;
  connections?: IntegrationConnectionStore;
  profiles?: ProfileStore;
  now?: () => Date;
  /** The deployment's public URL. Defaults to the configured one. */
  baseUrl?: string;
  /** Deployment identity emitted as the `engrams_organization` claim. */
  deploymentId?: string;
  federated?: FederatedMinter;
  /** The client for a federated connector's test probe. */
  https?: HttpsClient;
}


/** Built-in seed providers (read-only) — a custom connector may not shadow one. */
function builtinProviders(): Set<string> {
  return new Set(connectorRegistry().keys());
}

/**
 * One-shot fetch of the inputs `connectorStatus` needs: the org-secret name set
 * and, per mint kind, the org-secret names it requires (`<kind>.<field>` for
 * each required field). Degrades to empty (everything "available") if the
 * coordinator is briefly unreachable, mirroring loadRegistry's degrade policy.
 */
async function fetchStatusInputs(
  orgSecret: OrgSecretAccess,
  mint: MintAccess,
  oauthCredential: OauthCredentialAccess,
  issuerReady: boolean,
): Promise<StatusInputs> {
  // Each input degrades INDEPENDENTLY: a failing leg reports only its own
  // connectors as "available" and never wipes the status the other legs
  // resolved fine (mirroring loadRegistry's degrade policy, per leg).
  const settle = async <T>(what: string, fallback: T, run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (e) {
      console.error(`integration: ${what} unavailable, degrading that status input — ${(e as Error).message}`);
      return fallback;
    }
  };
  const [names, requiredByKind, oauthByProvider] = await Promise.all([
    settle("org-secret listing", new Set<string>(), async () => {
      const secrets = await orgSecret.listSecrets({});
      return new Set(secrets.secrets.map((s) => s.name));
    }),
    settle("mint-kind listing", new Map<string, string[]>(), async () => {
      const mintKinds = await mint.listMintKinds({});
      const byKind = new Map<string, string[]>();
      for (const k of mintKinds.mintKinds) {
        byKind.set(
          k.kind,
          k.fields.filter((f) => f.required).map((f) => `${k.kind}.${f.name}`),
        );
      }
      return byKind;
    }),
    settle("OAuth credential listing", new Map<string, OauthCredentialStatus>(), async () => {
      // Kind-wide listing (empty subject id): every connector credential in
      // one call (ADR 0106 addendum).
      const oauthCreds = await oauthCredential.listCredentials({
        subject: { kind: OauthSubjectKind.CONNECTOR, id: "" },
      });
      const byProvider = new Map<string, OauthCredentialStatus>();
      for (const cred of oauthCreds.credentials) {
        byProvider.set(cred.provider, cred.status as OauthCredentialStatus);
      }
      return byProvider;
    }),
  ]);
  return { names, requiredByKind, oauthByProvider, issuerReady };
}

interface StatusInputs {
  names: Set<string>;
  requiredByKind: Map<string, string[]>;
  oauthByProvider: Map<string, OauthCredentialStatus>;
  /** An identity provider can fetch the deployment's issuer documents. */
  issuerReady: boolean;
}

/** Derive a connector's status from the prefetched inputs. */
function statusOf(c: Connector, inputs: StatusInputs, storedSettings?: Record<string, string>): string {
  const required = c.credential.source === "mint" ? (inputs.requiredByKind.get(c.credential.mint.kind) ?? []) : [];
  return connectorStatus(
    c,
    inputs.names,
    required,
    inputs.oauthByProvider.get(c.provider),
    storedSettings,
    inputs.issuerReady,
  );
}

/**
 * Judge a test probe's response. Body-auth providers (Slack) signal failure
 * INSIDE a 200: `{"ok":false,"error":"invalid_auth"}`. So a JSON body with an
 * explicit `ok: false` fails the test, whatever the status.
 */
function probeVerdict(host: string, status: number, body: string): { ok: boolean; message: string } {
  if (status === 401 || status === 403) {
    return { ok: false, message: `${host} rejected the credential (HTTP ${status})` };
  }
  try {
    const parsed: unknown = JSON.parse(body);
    if (typeof parsed === "object" && parsed !== null && (parsed as Record<string, unknown>).ok === false) {
      const err = (parsed as Record<string, unknown>).error;
      return {
        ok: false,
        message: `${host} rejected the credential (${typeof err === "string" ? err : "ok:false"})`,
      };
    }
  } catch {
    // Not JSON — the status verdict stands.
  }
  return { ok: true, message: `Reached ${host} · HTTP ${status} · credential accepted` };
}

/**
 * Check a settings map against the connector's `settings` facet: every key
 * must be a declared setting and every value must validate. Returns the
 * first problem as a sentence, or null.
 */
function settingsProblem(c: Connector, values: Readonly<Record<string, string>>): string | null {
  const declared = new Map((c.settings ?? []).map((setting) => [setting.name, setting]));
  for (const [name, value] of Object.entries(values)) {
    const setting = declared.get(name);
    if (!setting) return `"${name}" is not a setting of connector "${c.provider}"`;
    const problem = validateSettingValue(setting, value);
    if (problem) return `${setting.label} ${problem}`;
  }
  return null;
}

/** The Google Cloud config message, which clients older than `config_json` read and send. */
interface GoogleCloudProtoConfig {
  workloadIdentityProvider: string;
  serviceAccountEmail: string;
  endpoints: string[];
  cloudSqlPostgresInstance: string;
}

/** The provider whose connections the `google_cloud` field describes. */
const GOOGLE_CLOUD_PROVIDER = "gcp";

/** The setting values a create or update request carries. */
function requestSettings(req: { configJson: string; googleCloud?: GoogleCloudProtoConfig }): Record<string, string> {
  if (req.configJson) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(req.configJson);
    } catch (error) {
      throw new ConnectError(`config_json is not valid JSON: ${errorMessage(error)}`, Code.InvalidArgument);
    }
    const settings = (parsed as { settings?: unknown } | null)?.settings;
    if (
      typeof settings !== "object" || settings === null || Array.isArray(settings) ||
      !Object.values(settings).every((value) => typeof value === "string")
    ) {
      throw new ConnectError('config_json must be {"settings": {"<name>": "<value>"}}', Code.InvalidArgument);
    }
    return { ...(settings as Record<string, string>) };
  }
  const google = req.googleCloud;
  const settings = google && connectorExtension(GOOGLE_CLOUD_PROVIDER)?.settingsOf({
    workloadIdentityProvider: google.workloadIdentityProvider,
    serviceAccountEmail: google.serviceAccountEmail,
    // The message accepts any case and repeated hosts.
    endpoints: [...new Set(google.endpoints.map((endpoint) => endpoint.toLowerCase()))],
    cloudSqlPostgresInstance: google.cloudSqlPostgresInstance || undefined,
  });
  if (!settings) throw new ConnectError("the connection config is required", Code.InvalidArgument);
  return settings;
}

/** Validate a request's setting values and give the config to store. */
function configFromRequest(
  connector: Connector,
  req: { configJson: string; googleCloud?: GoogleCloudProtoConfig },
): Record<string, unknown> {
  const settings = Object.fromEntries(
    Object.entries(requestSettings(req)).filter(([, value]) => value !== ""),
  );
  const problem = settingsProblem(connector, settings);
  if (problem) throw new ConnectError(problem, Code.InvalidArgument);
  if (!settingsComplete(connector, settings)) {
    throw new ConnectError("a required setting has no value", Code.InvalidArgument);
  }
  const extension = connectorExtension(connector.provider);
  if (!extension) return { settings };
  try {
    return extension.configOf(settings);
  } catch (error) {
    throw new ConnectError(errorMessage(error), Code.InvalidArgument);
  }
}

function connectionToProto(row: IntegrationConnectionRow) {
  const settings = connectionSettings(row);
  return {
    id: row.id,
    alias: row.alias,
    provider: row.provider,
    displayName: row.displayName,
    isDefault: row.isDefault,
    enabled: row.enabled,
    testedAt: row.testedAt?.toISOString() ?? "",
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    configJson: JSON.stringify({ settings }),
    genericOidcIssuer: row.genericOidcIssuer,
    ...(row.provider === GOOGLE_CLOUD_PROVIDER
      ? {
          googleCloud: {
            workloadIdentityProvider: settings.workload_identity_provider ?? "",
            serviceAccountEmail: settings.service_account_email ?? "",
            endpoints: settings.endpoints ? splitHostsValue(settings.endpoints) : [],
            cloudSqlPostgresInstance: settings.cloud_sql_postgres_instance ?? "",
          },
        }
      : {}),
  };
}

function assertConnectionNames(alias: string, displayName: string): void {
  if (!/^[a-z][a-z0-9-]{1,62}$/.test(alias)) {
    throw new ConnectError("alias must use 2-63 lowercase letters, digits, or hyphens", Code.InvalidArgument);
  }
  if (!displayName.trim()) throw new ConnectError("display_name is required", Code.InvalidArgument);
}


/** A connector whose connections an administrator creates. */
function isNamedConnector(connector: Connector | undefined): connector is Connector {
  return connector?.connectionModel === "named";
}

export function registerIntegration(router: ConnectRouter, deps?: IntegrationDeps): void {
  const getSession: GetSession =
    deps?.getSession ??
    getSessionFromHeaders;
  const connectors: ConnectorStore = deps?.connectors ?? makeConnectorStore(getDb());
  const connectorLogos: ConnectorLogoStore = deps?.connectorLogos ?? makeConnectorLogoStore(getDb());
  const orgSecret: OrgSecretAccess = deps?.orgSecret ?? defaultOrgSecret;
  const mint: MintAccess = deps?.mint ?? defaultMint;
  const integrationOp: IntegrationOpAccess = deps?.integrationOp ?? defaultIntegrationOp;
  const oauthCredential: OauthCredentialAccess = deps?.oauthCredential ?? defaultOauthCredential;
  const connections = deps?.connections ?? makeIntegrationConnectionStore(getDb());
  // The credential subject for an oauth-facet connector (ADR 0106 addendum).
  const connectionIdFor = async (provider: string, displayName: string) =>
    (await connections.ensureDefault(provider, displayName)).id;
  // ONE query for every provider's stored connector settings: the default
  // connection's `config.settings`. Feeds status, the catalog's effective
  // hosts, and the admin connector rows.
  const settingsByProvider = async (): Promise<Record<string, Record<string, string>>> => {
    const out: Record<string, Record<string, string>> = {};
    for (const row of await connections.list()) {
      if (row.isDefault) out[row.provider] = storedSettingsOf(row.config);
    }
    return out;
  };
  const connectorRow = (
    c: Connector,
    statusInputs: StatusInputs,
    stored: Record<string, string> | undefined,
    row?: { createdAt: Date; updatedAt: Date },
  ) => ({
    provider: c.provider,
    configJson: JSON.stringify(c),
    builtin: row === undefined,
    createdAt: row?.createdAt.toISOString() ?? "",
    updatedAt: row?.updatedAt.toISOString() ?? "",
    status: statusOf(c, statusInputs, stored),
    settings: stored ?? {},
  });
  const profiles = deps?.profiles ?? makeProfileStore(getDb());
  const now = deps?.now ?? (() => new Date());
  const baseUrl = deps?.baseUrl ?? config.baseUrl;
  // Deployment readiness depends on the public origin only, which every
  // issuer shares.
  const issuer = oidcIssuer(baseUrl);
  const deploymentId = deps?.deploymentId ?? config.deploymentId;
  /** The named connector a create request names. */
  const requireNamedConnector = async (provider: string): Promise<Connector> => {
    const connector = (await loadRegistry(connectors)).get(provider);
    if (!isNamedConnector(connector)) {
      throw new ConnectError(`unknown connection provider "${provider}"`, Code.InvalidArgument);
    }
    return connector;
  };
  /** A connection of a named connector, with the connector. */
  const requireNamedConnection = async (
    id: string,
  ): Promise<{ row: IntegrationConnectionRow; connector: Connector }> => {
    const row = await connections.get(id);
    const connector = row ? (await loadRegistry(connectors)).get(row.provider) : undefined;
    if (!row || !isNamedConnector(connector)) throw new ConnectError("connection not found", Code.NotFound);
    return { row, connector };
  };
  /** An identity provider must be able to read this deployment's issuer documents. */
  const assertIssuerReady = (): void => {
    const problem = issuerProblem(issuer);
    if (problem) {
      throw new ConnectError(
        `An identity provider cannot trust this deployment: ${problem}`,
        Code.FailedPrecondition,
      );
    }
  };
  const issuerReady = issuerProblem(issuer) === null;
  const federatedMinter = deps?.federated ?? makeFederatedMinter({ baseUrl });
  // Built on first use, so a suite that never probes opens no resolver.
  let probeHttps = deps?.https;

  /** The profile a test mints as: it must exist and grant the connection. */
  const requireGrantingProfile = async (profileId: string, connectionId: string): Promise<string | null> => {
    const profile = await profiles.get(profileId);
    return profile?.integrationGrants.some((grant) => grant.connectionId === connectionId)
      ? null
      : "The profile does not exist or does not grant this integration.";
  };

  /**
   * Test a federated connector: one real token exchange, then the connector's
   * probe when it declares one. The token is discarded.
   */
  const testFederated = async (
    c: FederatedConnector,
    settings: Readonly<Record<string, string>>,
    host: string,
    profileId: string,
  ): Promise<{ ok: boolean; message: string }> => {
    const problem = issuerProblem(issuer);
    if (problem) return { ok: false, message: `An identity provider cannot trust this deployment: ${problem}.` };
    try {
      const federated = resolveConnectorFederated(c, settings);
      if (federated.subjectScope === "profile" && !profileId) {
        return { ok: false, message: "Select a profile: this integration has one identity for each profile." };
      }
      const connection = await connections.ensureDefault(c.provider, `${c.display.name} (default)`);
      if (profileId) {
        const refusal = await requireGrantingProfile(profileId, connection.id);
        if (refusal) return { ok: false, message: refusal };
      }
      const { token } = await federatedMinter.mint(
        { provider: c.provider, genericOidcIssuer: connection.genericOidcIssuer, federated },
        {
          sessionId: crypto.randomUUID(),
          organizationId: deploymentId,
          connectionId: connection.id,
          provider: c.provider,
          userId: "administrator",
          profileId: profileId || null,
          profileSnapshotId: null,
        },
      );
      const tokenHost = new URL(federated.tokenUrl).host;
      if (!c.test) return { ok: true, message: `${tokenHost} accepted the identity token and issued a credential` };
      probeHttps ??= makeGuardedHttps();
      const response = await probeHttps({
        url: `https://${host}${c.test.path}`,
        method: c.test.method ?? "GET",
        headers: {
          ...renderInjectHeaders(c.credential.injects, host, token),
          ...(c.test.body ? { "content-type": "application/json" } : {}),
        },
        ...(c.test.body ? { body: c.test.body } : {}),
      });
      return probeVerdict(host, response.status, response.body);
    } catch (error) {
      return { ok: false, message: errorMessage(error) };
    }
  };

  router.service(IntegrationService, {
    async listConnectors(_req, ctx) {
      await requireAdmin(ctx, getSession);
      const statusInputs = await fetchStatusInputs(orgSecret, mint, oauthCredential, issuerReady);
      // Built-in file seeds (read-only) first; then admin-authored DB rows,
      // dropping any that collide with a seed (writes reject collisions, so this
      // is the defensive belt — built-in always wins).
      const seeds = builtinProviders();
      const stored = await settingsByProvider();
      const builtins = [...connectorRegistry().values()].map((c) => connectorRow(c, statusInputs, stored[c.provider]));
      const custom = (await connectors.list())
        .filter((r) => !seeds.has(r.provider))
        .map((r) => {
          // Stored rows are pre-validated (upsert ran parseConnector); re-parse
          // only to derive status — fall back to "available" if it somehow fails.
          let parsed: Connector | null = null;
          try {
            parsed = parseConnector(r.config, r.provider);
          } catch {
            parsed = null;
          }
          return {
            provider: r.provider,
            configJson: JSON.stringify(r.config),
            builtin: false,
            createdAt: r.createdAt.toISOString(),
            updatedAt: r.updatedAt.toISOString(),
            status: parsed ? statusOf(parsed, statusInputs, stored[r.provider]) : "available",
            settings: stored[r.provider] ?? {},
          };
        });
      return { connectors: [...builtins, ...custom] };
    },

    async upsertConnector(req, ctx) {
      const admin = await requireAdmin(ctx, getSession);
      let raw: unknown;
      try {
        raw = JSON.parse(req.configJson);
      } catch (e) {
        throw new ConnectError(`connector config is not valid JSON: ${(e as Error).message}`, Code.InvalidArgument);
      }
      // Admin-trust validation boundary (C1 hardening).
      let parsed;
      try {
        parsed = parseConnector(raw, "upload");
        if ((parsed.mcp || parsed.credential.source === "none") && !mcpEnabled()) throw new Error("MCP is unavailable");
      } catch (e) {
        throw new ConnectError((e as Error).message, Code.InvalidArgument);
      }
      if (builtinProviders().has(parsed.provider)) {
        throw new ConnectError(
          `"${parsed.provider}" is a built-in connector and cannot be overridden`,
          Code.InvalidArgument,
        );
      }
      if (parsed.mcp?.transport === "stdio" && parsed.mcp.bundle) {
        const catalog = deps?.mountCatalog ?? defaultCatalog();
        const { skill } = await catalog.getSkill({name:parsed.mcp.bundle});
        if (!skill || skill.owner !== admin.id) throw new ConnectError("Select a bundle you uploaded", Code.InvalidArgument);
      }
      let expected: unknown;
      if (req.expectedConfigJson) {
        try {
          expected = JSON.parse(req.expectedConfigJson);
        } catch {
          throw new ConnectError("Invalid original connector", Code.InvalidArgument);
        }
      }
      const row = await connectors.upsert(parsed.provider, raw, expected);
      if (!row && expected === undefined)
        throw new ConnectError("This provider already exists. Choose another name or edit the existing integration.", Code.AlreadyExists);
      if (!row)
        throw new ConnectError("Connector changed. Reload before publishing tools.", Code.Aborted);
      if (parsed.connectionModel !== "named") {
        await connections.ensureDefault(parsed.provider, `${parsed.display.name} (default)`);
      }
      return {
        connector: {
          provider: row.provider,
          configJson: JSON.stringify(row.config),
          builtin: false,
          createdAt: row.createdAt.toISOString(),
          updatedAt: row.updatedAt.toISOString(),
        },
      };
    },

    async deleteConnector(req, ctx) {
      await requireAdmin(ctx, getSession);
      if (builtinProviders().has(req.provider)) {
        throw new ConnectError(
          `"${req.provider}" is a built-in connector and cannot be deleted`,
          Code.InvalidArgument,
        );
      }
      const deleted = await connectors.delete(req.provider);
      // A removed connector keeps no orphaned logo (custom-only path).
      await connectorLogos.delete(req.provider);
      return { deleted };
    },

    // Member-readable: the derived provider catalog (display + powers + hosts).
    // Drives the Launch receipt + in-session provider icons. No secret material.
    // `icon.logo` is overlaid with the serve URL for providers that have an
    // uploaded logo (the orchestrator-owned overlay); "" otherwise → the web
    // falls back to the deterministic monogram.
    async getIntegrationCatalog(_req, ctx) {
      await requireUser(ctx, getSession);
      const registry = await loadRegistry(connectors);
      const withLogo = new Set(await connectorLogos.listProviders());
      const stored = await settingsByProvider();
      const namedAccounts = [...registry.values()].some(
        (c) => c.connectionModel === "named" && nativeAuthorization(c),
      )
        ? await connections.list()
        : [];
      const entries = await Promise.all(buildProviderCatalog(registry, stored).map(async (e) => {
        // A NAMED provider has no singleton credential slot — an administrator
        // creates its connections, and `ListConnections` returns them. Only a
        // singleton provider must have a default.
        const defaultConnection = e.connectionModel === "named"
          ? null
          : await connections.getDefault(e.provider);
        if (!defaultConnection && e.connectionModel !== "named") {
          throw new ConnectError(
            `default integration connection for "${e.provider}" is unavailable`,
            Code.Internal,
          );
        }
        const connector = registry.get(e.provider)!;
        const supported = surfaces(connector);
        return {
          provider: e.provider,
          surfaces: supported,
          requiresMcpTool: connector.mcp?.transport === "http",
          mcpOauth: !!nativeAuthorization(connector),
          mcpAccounts: nativeAuthorization(connector) && isNamedConnector(connector)
            ? Object.fromEntries(namedAccounts.filter(row => row.provider === connector.provider && row.enabled && !row.isDefault).map(row => [row.id, row.displayName]))
            : {},
          display: {
            name: e.display.name,
            category: e.display.category,
            blurb: e.display.blurb,
            featured: e.display.featured === true,
            icon: {
              mono: e.display.icon.mono,
              color: e.display.icon.color,
              logo: withLogo.has(e.provider) ? logoUrl(e.provider) : "",
            },
          },
          credentialSource: e.credentialSource,
          hosts: e.hosts,
          capabilities: e.capabilities.map((c) => ({
            action: c.action,
            access: c.access,
            asset: c.asset ?? "",
            label: c.label ?? "",
            host: c.host ?? "",
            endpointRule: c.endpointRule ?? "",
            requiresSetting: c.requiresSetting ?? "",
            surfaces: c.surfaces ?? supported,
            personalSurfaces: c.personalSurfaces ?? (e.userCredential ? supported : []),
          })),
          defaultConnectionId: defaultConnection?.id ?? "",
          connectionModel: e.connectionModel,
          // ADR 0115: absent when the connector is org-only.
          ...(e.userCredential
            ? {
                userCredential: {
                  oauth: e.userCredential.oauth,
                  token: e.userCredential.token,
                  tokenHint: e.userCredential.tokenHint ?? "",
                },
              }
            : {}),
        };
      }));
      return { providers: entries };
    },

    // Admin-only: seal a mint kind's fields as org secrets `<kind>.<field>` so
    // the coordinator can mint a token per session. Blank values are skipped
    // (the Replace flow re-sends only changed fields). Unknown kinds/fields are
    // rejected so the secret store isn't polluted.
    async setMintCredential(req, ctx) {
      await requireAdmin(ctx, getSession);
      const kinds = (await mint.listMintKinds({})).mintKinds;
      const kind = kinds.find((k) => k.kind === req.kind);
      if (!kind) throw new ConnectError(`unknown mint kind "${req.kind}"`, Code.InvalidArgument);
      if (req.provider && kind.provider !== req.provider) {
        throw new ConnectError(
          `mint kind "${req.kind}" backs provider "${kind.provider}", not "${req.provider}"`,
          Code.InvalidArgument,
        );
      }
      const fieldNames = new Set(kind.fields.map((f) => f.name));
      const written: string[] = [];
      for (const [field, value] of Object.entries(req.values)) {
        if (!fieldNames.has(field)) {
          throw new ConnectError(`unknown field "${field}" for mint kind "${req.kind}"`, Code.InvalidArgument);
        }
        if (!value) continue; // blank = leave the existing secret unchanged
        const name = `${req.kind}.${field}`;
        await orgSecret.putSecret({ name, value });
        written.push(name);
      }
      return { secretNames: written };
    },

    // Admin-only: upload/replace (or, with empty bytes, clear) a connector's
    // logo. Orchestrator-owned overlay; the provider must exist in the merged
    // registry. Bytes are sniffed (SVG or PNG only) and capped at 512 KB.
    async uploadConnectorLogo(req, ctx) {
      await requireAdmin(ctx, getSession);
      const registry = await loadRegistry(connectors);
      if (!registry.has(req.provider)) {
        throw new ConnectError(`unknown connector "${req.provider}"`, Code.InvalidArgument);
      }
      if (req.data.length === 0) {
        await connectorLogos.delete(req.provider);
        return { logoUrl: "" };
      }
      if (req.data.length > LOGO_MAX_BYTES) {
        throw new ConnectError(
          `logo is ${req.data.length} bytes (max ${LOGO_MAX_BYTES}); upload an SVG or a ≤512px square PNG`,
          Code.InvalidArgument,
        );
      }
      const mediaType = sniffLogoMediaType(req.data);
      if (!mediaType) {
        throw new ConnectError("logo must be an SVG or PNG image", Code.InvalidArgument);
      }
      await connectorLogos.put(req.provider, mediaType, Buffer.from(req.data));
      return { logoUrl: logoUrl(req.provider) };
    },

    // Admin-only: test a connector's credential — one benign authenticated GET
    // through RunIntegrationOp (which subsumed MintService.RunConnectorTest).
    // The spec carries draft overrides (the connect sheet's pre-save "Test");
    // an oauth-facet connector tests its sealed-store token. A failed test is
    // `{ ok: false, message }`, not an RPC error.
    async discoverMcpTools(req, ctx) {
      const admin = await requireAdmin(ctx, getSession);
      if (!mcpEnabled())
        throw new ConnectError("MCP is unavailable", Code.FailedPrecondition);
      const registry = await loadRegistry(connectors);
      const saved = registry.get(req.provider);
      const draft = !!req.configJson;
      let c = saved;
      if (draft) {
        try {
          c = parseConnector(JSON.parse(req.configJson), "discovery");
        } catch {
          throw new ConnectError("Check the MCP server configuration", Code.InvalidArgument);
        }
      }
      if (!c || c.provider !== req.provider || c.mcp?.transport !== "http") {
        throw new ConnectError("Select an HTTP MCP connector", Code.InvalidArgument);
      }
      if ((req.connectionId || req.personal) && (draft || !c.mcp.authorization)) {
        throw new ConnectError("Select a saved OAuth server", Code.InvalidArgument);
      }
      if (req.personal && admin.execution.kind !== "interactive")
        throw new ConnectError("Sign in to use a personal account", Code.PermissionDenied);
      const connection = req.connectionId
        ? await connections.get(req.connectionId)
        : await connections.getDefault(c.provider);
      if (connection && connection.provider !== c.provider)
        throw new ConnectError("Unknown connection", Code.NotFound);
      const settings = draft ? req.draftSettings : storedSettingsOf(connection?.config);
      const { remote } = destination(c, settings);
      if (!remote) throw new ConnectError("Select an HTTP server", Code.InvalidArgument);
      const { host } = remote;
      const credential: Parameters<IntegrationOpAccess["runIntegrationOp"]>[0]["credential"] = {
        source: c.credential.source,
        injects: [],
        mintProvider: "",
        oauthConnectionId: "",
        mintKind: "",
        mintDraftFields: {},
        probe: true,
      };
      // An unsaved destination must never receive a saved credential.
      if (
        draft &&
        (c.oauth || (c.credential.source !== "none" && c.credential.source !== "inject"))
      ) {
        throw new ConnectError(
          "Save the connector before using managed credentials",
          Code.InvalidArgument,
        );
      }
      let bindingRevision = "";
      if (c.mcp.authorization) {
        if (draft || !connection?.enabled) {
          throw new ConnectError("Connect the saved MCP account first", Code.FailedPrecondition);
        }
        bindingRevision = (
          await resolveBinding(
            {
              connector: c,
              connectionId: connection.id,
              remote,
              credentialScope: req.personal ? "user" : "org",
            },
            admin.execution,
          )
        ).revision;
        credential.source = "oauth_binding";
      } else if (c.credential.source === "mint") {
        credential.mintProvider = c.provider;
        credential.mintKind = c.credential.mint.kind;
        credential.mintDraftFields = req.draftValues;
      } else if ("injects" in c.credential) {
        let token = "";
        if (c.credential.source === "federated") {
          if (!connection || c.connectionModel === "named")
            throw new ConnectError("Select a configured provider", Code.InvalidArgument);
          const federated = resolveConnectorFederated(
            { ...c, credential: c.credential },
            settings ?? {},
          );
          if (federated.subjectScope === "profile")
            throw new ConnectError("This server needs a profile identity", Code.FailedPrecondition);
          try {
            ({ token } = await federatedMinter.mint(
              { provider: c.provider, genericOidcIssuer: connection.genericOidcIssuer, federated },
              {
                sessionId: crypto.randomUUID(),
                organizationId: deploymentId,
                connectionId: connection.id,
                provider: c.provider,
                userId: "administrator",
                profileId: null,
                profileSnapshotId: null,
              },
            ));
          } catch {
            throw new ConnectError(
              "Could not acquire the server credential",
              Code.FailedPrecondition,
            );
          }
          credential.source = "inject";
        }
        if (c.oauth) {
          if (!connection)
            throw new ConnectError("Connect this integration first", Code.FailedPrecondition);
          credential.oauthConnectionId = connection.id;
        }
        credential.injects = probeHeaders(c.credential.injects, host, req.draftValues, draft, token);
        if (!credential.injects.length)
          throw new ConnectError("No credentials for this host", Code.InvalidArgument);
      }
      try {
        const discovery = deps?.discovery ?? defaultIntegrationOp;
        const { tools } = await discovery.discoverMcpTools(
          { provider: c.provider, host, endpoint: c.mcp.endpoint, credential, bindingRevision },
          { timeoutMs: 22000 },
        );
        return { tools };
      } catch (error) {
        // Only pass fixed guidance to the browser. Upstream errors can contain secrets.
        const hints = new Map([
          [Code.InvalidArgument, "Check the server address and credential settings before retrying."],
          [Code.Unavailable, "Cannot reach the server. Check the HTTPS address and certificate."],
          [Code.PermissionDenied, "The server denied access. Check the credential and its permissions."],
          [Code.FailedPrecondition, "The server rejected the request. Check the Streamable HTTP endpoint."],
          [Code.DataLoss, "The server returned an invalid or oversized MCP response. Check protocol support."],
          [Code.ResourceExhausted, "The server returned too many pages. Narrow the account’s tool access."],
          [Code.DeadlineExceeded, "Discovery timed out. Check the server and try again."],
        ]);
        throw new ConnectError(
          hints.get(ConnectError.from(error).code) ?? "MCP discovery failed. Check the endpoint and credentials.",
          Code.FailedPrecondition,
        );
      }
    },

    async testConnector(req, ctx) {
      await requireAdmin(ctx, getSession);
      const registry = await loadRegistry(connectors);
      const c = registry.get(req.provider);
      if (!c) throw new ConnectError(`unknown connector "${req.provider}"`, Code.InvalidArgument);
      if (c.connectionModel === "named") {
        return { ok: false, message: "Test one of this integration's connections." };
      }
      // The probe reaches the host the settings select: an about-to-be-saved
      // draft first, else the stored value, else the connector's default.
      const draftSettings = req.draftSettings ?? {};
      const settingsIssue = settingsProblem(c, draftSettings);
      if (settingsIssue) return { ok: false, message: settingsIssue };
      const storedSettings = storedSettingsOf((await connections.getDefault(c.provider))?.config);
      if (c.credential.source === "none" && nativeAuthorization(c))
        return testMcpIssuer(oauthCredential, c, { ...storedSettings, ...draftSettings });
      if (c.credential.source === "none") {
        const ok = settingsComplete(c, { ...storedSettings, ...draftSettings });
        return { ok, message: ok ? "Settings are complete. No authentication is required." : "Complete the connection settings." };
      }
      const host = effectiveHosts(c, resolveSettings(c, { ...storedSettings, ...draftSettings }))[0];
      if (!host) throw new ConnectError(`connector "${req.provider}" has no host`, Code.InvalidArgument);
      if (c.credential.source === "federated") {
        return testFederated(
          { ...c, credential: c.credential },
          { ...storedSettings, ...draftSettings },
          host,
          req.profileId,
        );
      }
      const draft = req.draftValues ?? {};
      // ADR 0058: an honest probe path (default `/`). Datadog's `/`
      // 307-redirects to a public page so any credential "passes" — it points
      // `test.path` at an endpoint that 401/403s without every injected header.
      // A GraphQL-only endpoint (Linear) declares a POST probe with a body.
      const testPath = c.test?.path ?? "/";
      const testMethod = c.test?.method ?? "GET";
      const testBody = c.test?.body ?? "";
      const credential =
        c.credential.source === "mint"
          ? {
              source: "mint",
              injects: [],
              mintProvider: c.provider,
              oauthConnectionId: "",
              mintKind: c.credential.mint.kind,
              mintDraftFields: draft,
              probe: true,
            }
          : {
              source: "inject",
              // Probe every header that applies to the test host. A connector
              // can use different spellings on separate first-party surfaces
              // (Datadog REST uses hyphens; its MCP server uses underscores).
              injects: probeHeaders(c.credential.injects, host, draft),
              mintProvider: "",
              oauthConnectionId: c.oauth
                ? await connectionIdFor(c.provider, `${c.display.name} (default)`)
                : "",
              mintKind: "",
              mintDraftFields: {},
              probe: true,
            };
      try {
        const resp = await integrationOp.runIntegrationOp({
          provider: req.provider,
          host,
          method: testMethod,
          path: testPath,
          body: testBody ? new TextEncoder().encode(testBody) : new Uint8Array(),
          contentType: testBody ? "application/json" : "",
          credential,
        });
        return probeVerdict(host, resp.status, new TextDecoder().decode(resp.body));
      } catch (err) {
        const message = err instanceof ConnectError ? err.rawMessage : String(err);
        return { ok: false, message };
      }
    },

    async setConnectorSettings(req, ctx) {
      await requireAdmin(ctx, getSession);
      const registry = await loadRegistry(connectors);
      const c = registry.get(req.provider);
      if (!c) throw new ConnectError(`unknown connector "${req.provider}"`, Code.InvalidArgument);
      if (c.connectionModel === "named") {
        throw new ConnectError(
          `"${req.provider}" has its settings on each connection`,
          Code.InvalidArgument,
        );
      }
      if ((c.settings ?? []).length === 0) {
        throw new ConnectError(`connector "${req.provider}" declares no settings`, Code.InvalidArgument);
      }
      const values = req.settings ?? {};
      const problem = settingsProblem(c, values);
      if (problem) throw new ConnectError(problem, Code.InvalidArgument);
      // The values live on the provider's default connection, beside the other
      // non-secret connection config. An omitted setting is cleared (its
      // default applies again), so the map is the complete state.
      const row = await connections.ensureDefault(c.provider, `${c.display.name} (default)`);
      const updated = await connections.setConfig(row.id, { ...row.config, settings: values });
      if (!updated) throw new ConnectError("default integration connection vanished", Code.Internal);
      const statusInputs = await fetchStatusInputs(orgSecret, mint, oauthCredential, issuerReady);
      const customRow = builtinProviders().has(c.provider) ? undefined : await connectors.get(c.provider);
      return {
        connector: connectorRow(c, statusInputs, storedSettingsOf(updated.config), customRow ?? undefined),
      };
    },

    async listConnections(_req, ctx) {
      await requireAdmin(ctx, getSession);
      return { connections: (await connections.list()).map(connectionToProto) };
    },

    async createConnection(req, ctx) {
      await requireAdmin(ctx, getSession);
      const connector = await requireNamedConnector(req.provider);
      if (connector.credential.source === "federated") assertIssuerReady();
      assertConnectionNames(req.alias, req.displayName);
      const row = await connections.create({
        alias: req.alias,
        provider: connector.provider,
        displayName: req.displayName.trim(),
        config: configFromRequest(connector, req),
      });
      return { connection: connectionToProto(row) };
    },

    async updateConnection(req, ctx) {
      await requireAdmin(ctx, getSession);
      assertConnectionNames(req.alias, req.displayName);
      const { connector } = await requireNamedConnection(req.id);
      if (connector.credential.source === "federated") assertIssuerReady();
      const row = await connections.update(req.id, {
        alias: req.alias,
        displayName: req.displayName.trim(),
        config: configFromRequest(connector, req),
        ...(req.useGenericIssuer ? { genericOidcIssuer: true as const } : {}),
      });
      if (!row) throw new ConnectError("Connection no longer exists", Code.NotFound);
      return { connection: connectionToProto(row) };
    },

    async deleteConnection(req, ctx) {
      await requireAdmin(ctx, getSession);
      const connection = await connections.get(req.id);
      if (connection?.isDefault) {
        throw new ConnectError(
          "a provider's default connection cannot be deleted",
          Code.FailedPrecondition,
        );
      }
      const referenced = (await profiles.list({ includeArchived: true })).some(
        (profile) => profile.integrationGrants.some((grant) => grant.connectionId === req.id),
      );
      if (referenced) {
        throw new ConnectError("connection is still granted to a profile", Code.FailedPrecondition);
      }
      return { deleted: await connections.delete(req.id) };
    },

    async testConnection(req, ctx) {
      await requireAdmin(ctx, getSession);
      const testedAt = now();
      const { row, connector } = await requireNamedConnection(req.id);
      if (connector.credential.source !== "federated") {
        const saved = await connectors.get(row.provider);
        const current = saved ? parseConnector(saved.config, "test") : connector;
        const result = await testMcpIssuer(oauthCredential, current, connectionSettings(row));
        if (!result.ok) return result;
        if (!(await connections.markTested(row.id, testedAt, row.config)))
          throw new ConnectError("Settings changed. Test again.", Code.Aborted);
        return {
          ok: true,
          message: "Verified the MCP issuer. Enable the connection to authorize an account.",
        };
      }
      assertIssuerReady();
      try {
        const federated = resolveConnectorFederated({ ...connector, credential:connector.credential }, connectionSettings(row));
        if (federated.subjectScope === "profile" && !req.profileId) {
          return { ok: false, message: "Select a profile: this integration has one identity for each profile." };
        }
        if (req.profileId) {
          const refusal = await requireGrantingProfile(req.profileId, row.id);
          if (refusal) return { ok: false, message: refusal };
        }
        // A real mint, discarded. A lesser check leaves a broken trust policy
        // to show when a session starts.
        await federatedMinter.mint(
          { provider: row.provider, genericOidcIssuer: row.genericOidcIssuer, federated, config: row.config },
          {
            sessionId: crypto.randomUUID(),
            organizationId: deploymentId,
            connectionId: row.id,
            provider: row.provider,
            userId: "administrator",
            profileId: req.profileId || null,
            profileSnapshotId: null,
          },
        );
        if (!(await connections.markTested(row.id, testedAt, row.config)))
          throw new ConnectError("Settings changed. Test again.", Code.Aborted);
        return {
          ok: true,
          message: "the identity provider accepted the identity token and issued a credential",
        };
      } catch (error) {
        return { ok: false, message: errorMessage(error) };
      }
    },

    async setConnectionEnabled(req, ctx) {
      await requireAdmin(ctx, getSession);
      const current = await connections.get(req.id);
      if (!current) throw new ConnectError("connection not found", Code.NotFound);
      if (req.enabled && !nativeAuthorization((await loadRegistry(connectors)).get(current.provider))) assertIssuerReady();
      if (req.enabled && current.testedAt == null) {
        throw new ConnectError(
          "the connection must pass its test before it can be enabled",
          Code.FailedPrecondition,
        );
      }
      const row = await connections.setEnabled(req.id, req.enabled);
      if (!row) throw new ConnectError("Settings changed. Test again.", Code.Aborted);
      return { connection: connectionToProto(row) };
    },

    async getGoogleCloudSetup(req, ctx) {
      await requireAdmin(ctx, getSession);
      const { row } = await requireNamedConnection(req.id);
      const extension = row.provider === GOOGLE_CLOUD_PROVIDER ? connectorExtension(row.provider) : undefined;
      if (!extension) throw new ConnectError("connection not found", Code.NotFound);
      assertIssuerReady();
      const connectionIss = connectionIssuer(row, baseUrl);
      const setup = extension.setupDoc(row, { issuer: connectionIss, deploymentId });
      return {
        issuer: connectionIss,
        audience: connectionSettings(row).workload_identity_provider ?? "",
        subjectAttribute: "google.subject=assertion.sub",
        connectionAttribute: "attribute.engrams_connection=assertion.engrams_connection",
        gcloudScript: setup.script,
        terraform: setup.terraform,
      };
    },

    async getConnectionSetup(req, ctx) {
      await requireAdmin(ctx, getSession);
      const row = await connections.get(req.id);
      if (!row) throw new ConnectError("connection not found", Code.NotFound);
      const c = (await loadRegistry(connectors)).get(row.provider);
      if (c?.credential.source !== "federated") {
        throw new ConnectError("the connection does not use a federated credential", Code.FailedPrecondition);
      }
      const spec = c.credential.federated;
      if (req.profileId && !(await profiles.get(req.profileId))) {
        throw new ConnectError("profile not found", Code.NotFound);
      }
      // The audience is known when it is literal, or when the settings it
      // refers to have values.
      let audience = spec.audience.includes("{") ? "" : spec.audience;
      try {
        audience = resolveConnectorFederated(c, connectionSettings(row))?.audience ?? audience;
      } catch {
        // A setting has no value yet.
      }
      const exact =
        spec.subjectScope === "connection" || (spec.subjectScope === "profile" && req.profileId !== "");
      const connectionIss = connectionIssuer(row, baseUrl);
      // The provider-side script exists once the stored config is complete.
      let setup: { script: string; terraform: string } | undefined;
      try {
        setup = connectorExtension(row.provider)?.setupDoc(row, { issuer: connectionIss, deploymentId });
      } catch {
        setup = undefined;
      }
      return {
        script: setup?.script ?? "",
        terraform: setup?.terraform ?? "",
        issuer: connectionIss,
        currentIssuer: oidcIssuer(baseUrl),
        jwksUri: `${connectionIss}${OIDC_JWKS_SUFFIX}`,
        audience,
        subjectScope: spec.subjectScope,
        subject: exact
          ? assertionSubject(spec.subjectScope, {
              sessionId: "",
              organizationId: deploymentId,
              connectionId: row.id,
              provider: row.provider,
              userId: "",
              profileId: req.profileId || null,
              profileSnapshotId: null,
            })
          : "",
        subjectFormat: subjectFormat(spec.subjectScope, row.id),
      };
    },
  });
}

function probeHeaders(
  rules: readonly {hosts?: readonly string[]; header: string; template?: string; secretRef?: string}[],
  host: string,
  values: Record<string,string>,
  draftOnly = false,
  token = "",
) {
  return rules.filter(rule => !rule.hosts || rule.hosts.includes(host)).map(rule => {
    const draftSecret = token || (rule.secretRef ? values[rule.secretRef] : "") || "";
    if (draftOnly && !draftSecret)
      throw new ConnectError("Enter a draft value for each header", Code.InvalidArgument);
    return { header: rule.header, template: rule.template ?? "{}", secretRef: draftOnly ? "" : (rule.secretRef ?? ""), draftSecret };
  });
}

async function testMcpIssuer(client: OauthCredentialAccess, connector: Connector, settings: Record<string, string>) {
  const { endpoint, auth } = authorizationTarget(connector, settings);
  try {
    if (!client.discoverMcpAuthorization) throw new Error("MCP metadata unavailable");
    const metadata = await client.discoverMcpAuthorization({
      endpoint,
      approvedIssuer: auth.issuer,
    });
    if (metadata.issuer === auth.issuer && metadata.resource)
      return {
        ok: true,
        message: "Verified the MCP issuer and resource. Connect an account separately.",
      };
  } catch {
    /* Metadata failures must not include upstream response bodies. */
  }
  return { ok: false, message: "Check the MCP endpoint and OAuth issuer." };
}
