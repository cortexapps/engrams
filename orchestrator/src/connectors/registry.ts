/**
 * ADR 0056 (option B′): orchestrator-owned connector config + the compile step.
 *
 * A *connector* describes one provider as static JSON (`./<provider>.json`): its
 * protocol, where its credential comes from (mint, inject, or federated), which egress hosts
 * it opens, and which operations a capability's `action` unlocks (the `grants`
 * tag). It is the single declarative source for *what a capability unlocks*.
 *
 * The orchestrator is the only tier that parses connectors. It:
 *   1. validates each capability's `provider:action` against the connectors at
 *      profile-save (`grantsCapability`), so the editor offers only granted ops;
 *   2. compiles a profile's bound capabilities → a per-session `IntegrationPolicy`
 *      (`compileIntegrationPolicy`) it ships on `CreateSession`.
 * The coordinator/host never see a connector — they enforce the *compiled* policy
 * (resolving each `secret_ref` host-side). Secret *refs* cross the wire here;
 * secret *values* never leave the coordinator/host.
 *
 * Validation is a hand-written typed loader (matching the codebase's other
 * `assert*Valid` guards) rather than a JSON-Schema dependency: connectors are
 * trusted first-party files, so this is a developer-error guard, not a security
 * boundary. The `protocol` is `http`; GraphQL operations ride `http` too —
 * the *match shape* (`{operation, field}`) selects body-parsed GraphQL gating
 * (ADR 0059), so one connector mixes REST + GraphQL ops sharing powers. `grpc`
 * remains a designed-in shape (ADR 0056 §3) a later phase adds as a proxy parser.
 */

import { readdirSync, readFileSync } from "node:fs";

import { ConnectError, Code } from "@connectrpc/connect";

import type { FederatedSpec } from "../integrations/federated-exchange.ts";
import { connectorExtension, type ExtensionGrant } from "./extensions.ts";
import {
  checkFederatedTemplates,
  parseFederatedSpec,
  resolveFederatedSpec,
  tokenHostSetting,
} from "./federated.ts";
import { facetSchema, toolSchema, isTool, checkFacet, operationsFor, remoteHost, resolveSurfaces, surfaces, type Surface, type McpFacet, type McpToolMatch } from "./mcp.ts";
import { hostPatternsOverlap, matchersOverlap } from "./matchers.ts";
import { BUILTIN_ACTION_IDS } from "./builtin-actions-allowlist.ts";
import { join } from "node:path";

// ---------------------------------------------------------------------------
// Connector types (the static JSON shape)
// ---------------------------------------------------------------------------

/** One injected auth header. `{}` in `template` is replaced by the resolved
 * secret value host-side (e.g. `"Bearer {}"`, default `"{}"`). `secretRef` names
 * the org secret for a static connector; on an oauth-facet connector it is
 * ABSENT — the value is the connector's OAuth access token, resolved and
 * refreshed from the coordinator's sealed credential store (ADR 0106 addendum). */
export interface InjectHeader {
  header: string;
  secretRef?: string;
  template?: string;
  /** Optional subset of the connector hosts that receive this header. This is
   * needed when one provider uses different auth header spellings on separate
   * first-party surfaces (Datadog REST versus Datadog MCP). */
  hosts?: string[];
}
/** ADR 0058: a connector may inject ONE OR MORE headers. Most need one (e.g.
 * Datadog's `DD-API-KEY`); some need several (Datadog `pup` needs `DD-API-KEY`
 * AND `DD-APPLICATION-KEY`). Each header resolves its own org secret host-side. */
export interface InjectCredential {
  source: "inject";
  injects: InjectHeader[];
}
export interface MintCredential {
  source: "mint";
  mint: { kind: string };
}
/**
 * The value is an access token that the orchestrator gets in exchange for a
 * deployment-signed OIDC assertion. The connector stores no secret, so no
 * inject carries a `secretRef`.
 */
export interface FederatedCredential {
  source: "federated";
  federated: FederatedSpec;
  injects: InjectHeader[];
}
export type Credential = { source: "none" } | InjectCredential | MintCredential | FederatedCredential;

/** HTTP request match — the protocol-shaped field for a REST operation (ADR §3). */
export interface HttpMatch {
  method?: string;
  path?: string;
}

/**
 * GraphQL request match — the protocol-shaped field for a GraphQL operation
 * (ADR 0059). A connector stays `protocol: "http"` (GraphQL is HTTP transport);
 * the *match shape* selects body-parsed GraphQL gating, so one connector can mix
 * REST + GraphQL operations sharing the same powers. The egress proxy parses the
 * request body and gates by `(operation, field)` against the connector's
 * {@link Connector.graphqlEndpoint}.
 */
export interface GraphqlMatch {
  operation: "query" | "mutation" | "subscription";
  /** Top-level selection field (aliases resolve to it), e.g. `mergePullRequest`. */
  field: string;
}

/** Discriminate a GraphQL match from an HTTP match (a GraphQL match has `operation`). */
export function isGraphqlMatch(m: HttpMatch | GraphqlMatch | McpToolMatch): m is GraphqlMatch {
  return (m as GraphqlMatch).operation !== undefined;
}

/**
 * URL-derived fallback for asset fields (GraphQL parity). A GraphQL response
 * echoes only the client's selection set (`gh pr create` selects just
 * `id`+`url`), so fields a REST response would carry can be absent from the
 * body while still encoded in the returned URL. `pattern` is matched against
 * the whole extracted fetchable URL — `{name}` captures one run of characters
 * excluding `/`/`?`/`#`, `{name:int}` additionally requires an integer (and
 * emits a JSON number) — and `fields` renders data fields from the captures,
 * filling ONLY fields the response extractors missed (never overwriting).
 */
export interface AssetUrlFallback {
  pattern: string;
  fields: Record<string, string>;
}

/** Response→asset map (consumed in Phase 4; validated + carried now). A `data`
 * value may be a single extractor path or a FALLBACK CHAIN (`string[]`, tried
 * in order — the proxy takes the first path that resolves). Chains compile to
 * repeated `[field, path]` wire pairs, keeping the wire shape unchanged. */
export interface AssetSpec {
  kind: string;
  surface: "action" | "asset";
  success?: Record<string, unknown>;
  data?: Record<string, string | string[]>;
  fetchable?: Record<string, string>;
  urlFallback?: AssetUrlFallback;
}

export interface Operation {
  /** Capability `action`s that activate this operation. */
  grants: string[];
  /** A REST request, GraphQL field, or MCP tool. */
  match?: HttpMatch | GraphqlMatch | McpToolMatch;
  asset?: AssetSpec;
}

/**
 * Per-connector visual identity (the marketplace / profile / session-event icon).
 * `mono` + `color` are always present after {@link parseConnector} (defaulted from
 * the provider), so a connector is never iconless. An uploaded logo is NOT part of
 * the connector config — it's a separate orchestrator overlay (the `connector_logo`
 * store), surfaced as `icon.logo` on the wire by the catalog/listing layer.
 */
export interface ConnectorIcon {
  /** 1–2 char uppercase monogram. */
  mono: string;
  /** Brand tint as a `#RGB` / `#RRGGBB` hex. */
  color: string;
}

/** Display metadata for the marketplace + everywhere a provider renders. Always
 * fully populated after {@link parseConnector} (missing fields default off the
 * provider id). Authored in connector JSON; the slug stays canonical. */
export interface ConnectorDisplay {
  name: string;
  category: string;
  blurb: string;
  icon: ConnectorIcon;
  /** Marketplace pin: featured connectors list first. Built-in seeds only;
   * present only when true, so an unfeatured display block is unchanged. */
  featured?: true;
}

/**
 * ADR 0058 §2: how the real credential reaches the upstream request. An **open
 * strategy**, deliberately not a boolean — P1 wires only `inject`, but the type
 * admits the rest so a future request-signing (SigV4) arm slots in without
 * reworking call sites. Orthogonal to {@link Credential} `source`: `inject` leans
 * on the existing host-side header injection whether the value is a static org
 * secret (inject source) or a per-session minted token (mint source).
 *
 *   - `inject`          — host-side header overwrite (P1). The CLI carries a
 *                         harmless dummy; the proxy supplies the real header.
 *   - `substitute`      — broker placeholder swap (already shipped; body/query).
 *   - `in-guest-token`  — mint a short-lived token, materialize it in-guest (P2),
 *                         for CLIs that refuse a dummy.
 *   - `request-signing` — re-sign host-side or deliver a signing key in-guest
 *                         (future; AWS SigV4 et al.). The door §2 keeps open.
 */
export type CredentialDelivery = "inject" | "substitute" | "in-guest-token" | "request-signing";

/** Delivery strategies actually wired in P1. The others are valid types but a
 * connector declaring them is rejected at parse until their phase lands (so we
 * never ship a silently-unauthenticated CLI). */
export const IMPLEMENTED_DELIVERIES: ReadonlySet<CredentialDelivery> = new Set<CredentialDelivery>([
  "inject",
  "substitute",
]);

/** A stub config file agentd writes into the guest so a CLI's local auth gate is
 * satisfied. NEVER a real secret — the real credential is supplied host-side by
 * the egress proxy. */
export interface CliDummyFile {
  /** Guest path; `~`-relative or absolute under the home tree (no `..`). */
  path: string;
  /** Verbatim contents (a harmless placeholder). */
  contents: string;
}

/**
 * ADR 0058 §3: the CLI facet — makes a connector's provider drivable through a
 * native CLI in the shared integrations bundle. Present on built-in *and* custom
 * connectors (validated by {@link parseConnector}).
 */
export interface CliFacet {
  usesMcp?: boolean;
  /** PATH command names this connector contributes (basenames of bundle bins). */
  bins: string[];
  /**
   * Where the binary comes from: `bundled` (in the admin-baked integrations
   * bundle), `uploaded` (a novel binary an admin uploaded to the mount_catalog —
   * ADR 0058 uploaded-binary arm; names its catalog bundle in {@link bundle}), or
   * `npx` (runtime-fetched through the egress proxy — a later arm, still rejected).
   */
  binSource: "bundled" | "uploaded" | "npx";
  /** ADR 0058 uploaded-binary arm: for `binSource:"uploaded"`, the mount_catalog
   * bundle name carrying this connector's binary (the upload's registered name);
   * `compileCliIntegrations` unions it into the session's `selected_skills`.
   * Required when `uploaded`, unused otherwise (a bundled CLI's binary lives in the
   * shared integrations bundle). */
  bundle?: string;
  /** Fixed harmless env values agentd sets so the CLI stops gating on local auth
   * state (e.g. `{ "GH_TOKEN": "x-engrams-managed" }`). NEVER a real secret. */
  dummyEnv?: Record<string, string>;
  /** Stub config files agentd writes for the same purpose. */
  dummyFiles?: CliDummyFile[];
  /** How the real credential reaches upstream. Defaults to `inject`. */
  credentialDelivery: CredentialDelivery;
  /** How-to text folded into the per-session discovery skill. */
  doc: string;
}

/** ADR 0058: the "Test connection" probe target. The coordinator GETs
 * `https://{hosts[0]}{path}` with the resolved credential; absent → `/`. A
 * connector whose root doesn't exercise auth (Datadog's `/` 307-redirects to a
 * public page, so any value "passes") points this at an endpoint that 401/403s
 * without a valid credential AND requires every injected header — so a partial or
 * wrong credential fails the test honestly. */
export interface ConnectorTest {
  /** Probe path, must start with `/` (e.g. `/api/v1/dashboard`). */
  path: string;
  /** Probe method; default GET. POST for GraphQL-only endpoints (Linear). */
  method?: "GET" | "POST";
  /** Probe request body (JSON), for POST probes. Bounded. */
  body?: string;
}

/**
 * OAuth 2.0 authorization-code acquisition (the "Add to Slack" button, "Connect
 * Linear"). ADR 0106 addendum: an oauth-facet connector is **OAuth-only** — the
 * obtained tokens (access AND rotating refresh) live in the coordinator's sealed
 * credential store keyed by the connection, never as an org secret, and the
 * platform refreshes them proactively. The app's own credentials (`clientIdRef` /
 * `clientSecretRef`) remain admin-entered org secrets (BYO app). The coordinator
 * (the only tier that can read org secrets) builds the authorize URL + runs the
 * code→token exchange; the orchestrator owns the browser redirect, with the
 * durable coordinator flow row as the CSRF state.
 *
 * `tokenUrl`'s host must be within the connector's `hosts` (the egress-trust
 * boundary — it receives the client secret). `authorizeUrl` may instead sit on
 * `acquisitionHosts`: hosts used only by the admin's browser redirect (e.g.
 * Linear authorizes on `linear.app` while the API lives on `api.linear.app`),
 * NEVER compiled into the session egress policy.
 */
export interface OauthFacet {
  /** The grant family. `authorization_code` sends an admin through the
   * provider's consent screen; `client_credentials` posts the client id and
   * secret to the token URL with no browser round trip (Vanta), and the
   * platform runs the grant again before the token expires;
   * `service_account` signs a JWT with a sealed service-account key and
   * exchanges it (RFC 7523, Google), acting as one principal named at
   * connect time. A service-account connector always declares the user
   * flow too: `authorizeUrl` and the client refs serve the
   * personal consent, never the org grant. */
  grant: "authorization_code" | "client_credentials" | "service_account";
  /** Org secret holding the service-account JSON key; required for (and only
   * for) `service_account`. */
  serviceAccountKeyRef?: string;
  /** The consent screen; required for (and only for) `authorization_code`. */
  authorizeUrl?: string;
  /** Authorize-only hosts (browser redirect surface). Never opened to sessions. */
  acquisitionHosts?: string[];
  tokenUrl: string;
  /** How a `client_credentials` grant is sent: the RFC form (default) or a
   * JSON object body (Vanta). */
  tokenRequestBody?: "form" | "json";
  scopes: string[];
  /** Scope-join delimiter; defaults to `,` (Slack, Linear). */
  scopeDelimiter?: "," | " ";
  /** Bounded provider extras appended to the authorize URL (e.g. Linear
   * `actor: "app"`). Standard OAuth parameter names are rejected. */
  extraAuthorizeParams?: Record<string, string>;
  /** PKCE (S256). Off by default; confidential clients don't need it. */
  pkce?: boolean;
  /** Org secret holding the OAuth app's client id (public, but admin-managed). */
  clientIdRef: string;
  /** Org secret holding the OAuth app's client secret. */
  clientSecretRef: string;
  /** Org secret holding the app's request-signing secret, when the provider verifies
   * inbound webhooks with one (ADR 0060 Slack triggers). Admin-entered like the client
   * creds; absent for providers without an inbound webhook surface. */
  signingSecretRef?: string;
  /** Where the admin finds the signing secret, shown under the connect sheet's
   * field. Provider copy lives with the provider, not in the web component. */
  signingSecretHint?: string;
  /** Declarative account-metadata extraction — no per-provider server code. */
  metadata?: OauthMetadataSpec;
}

/** Recognized metadata fields; `accountId` feeds account-switch rejection. */
export type OauthMetadataField = "accountId" | "displayName" | "workspaceId" | "workspaceName";

export interface OauthMetadataSpec {
  /** Field → bounded dot-path into the token response JSON (Slack: `team.id`). */
  fromTokenResponse?: Partial<Record<OauthMetadataField, string>>;
  /** One bounded "who am I" request against a connector host, authenticated with
   * the fresh access token (Linear: GraphQL `viewer`). */
  probe?: OauthMetadataProbe;
}

export interface OauthMetadataProbe {
  method?: "GET" | "POST";
  /** Must be one of the connector's `hosts`; defaults to `hosts[0]`. */
  host?: string;
  path: string;
  body?: string;
  map: Partial<Record<OauthMetadataField, string>>;
}

/**
 * ADR 0115: optional user-scoped credential support. A connector keeps its
 * required org-scoped credential (secretRef inject, connector-subject OAuth,
 * or mint); this facet additionally lets profiles opt individual integrations
 * into the launching user's PERSONAL credential for human sessions.
 *
 * - `oauth: true` reuses the top-level {@link OauthFacet} (same BYO app, same
 *   scopes) with a user subject in the sealed store.
 * - `token` accepts a pasted personal access token; `hint` is the setup line
 *   shown in Settings → Credentials.
 * - `inject` is required for MINT connectors only (the mint engine renders
 *   the org header, so user mode needs its own header spec); forbidden for
 *   inject connectors (the single existing header renders the user value).
 */
/**
 * ADR 0115 amendment: how a USER-subject OAuth flow differs from the org
 * connection's. The org facet's `extraAuthorizeParams` are NEVER inherited —
 * they often pin the ORG identity (Linear's `actor: "app"` makes tokens post
 * as the application); a personal flow must default to acting as the
 * authorizing user. Slack additionally needs `scopesParam: "user_scope"`
 * (else the provider mints a bot token) and `grantPath: "authed_user"` (the
 * user token lives in a nested object of the exchange response).
 */
export interface UserOauthOverrides {
  /** Scopes for the user flow; defaults to the facet's. */
  scopes?: string[];
  /** Authorize query param carrying the joined scopes; default `scope`. */
  scopesParam?: string;
  /** Dot-path to the grant object in the token response; default the root. */
  grantPath?: string;
  /** Authorize extras for the USER flow. Defaults to NONE (org extras are
   * never inherited). Same bounds/reserved-name rules as the facet's. */
  authorizeParams?: Record<string, string>;
  /** Metadata mapping override (`fromTokenResponse` only); defaults to the
   * facet's metadata. */
  metadata?: Pick<OauthMetadataSpec, "fromTokenResponse">;
}

export interface UserCredentialFacet {
  /** `true` reuses the facet as-is (minus its authorize extras); an object
   * overrides the user flow's shape. */
  oauth?: true | UserOauthOverrides;
  token?: UserTokenFacet;
  inject?: { header: string; template: string };
}

export interface UserTokenFacet {
  /** The setup line shown in Settings → Credentials. */
  hint: string;
  /** Asks the provider who owns a pasted token when the user saves it. The
   * answer names the credential's account (GitHub: the login), and a token
   * the provider rejects is not saved. */
  identity?: OauthMetadataProbe;
}

/**
 * The `settings` facet: administrator-set, NON-SECRET connector parameters.
 *
 * A `host` value is a bare hostname the provider's API is reached on, picked
 * from preset `options` (regional clouds) or typed freely when `custom` is
 * declared (a self-hosted instance). A `hosts` value is one or more exact
 * hostnames joined by commas. Both join the connector's *effective hosts* —
 * the egress allow-list, the credential-inject targets, the test probe. A
 * `string` value is free text (a tenant id, a client id) that a federated
 * exchange refers to as `{settings.<name>}`. When `env` names a variable, the
 * value reaches the guest CLI as plain env. Values live on the provider's
 * default connection (`config.settings`), never in the connector JSON, so one
 * seed serves every deployment. A required setting must have a value before
 * the connector reads as connected.
 */
export interface ConnectorSettingOption {
  value: string;
  label: string;
}
export interface ConnectorSetting {
  /** Identifier (`[a-z][a-z0-9_]*`); the key in the stored values map. */
  name: string;
  label: string;
  kind: "host" | "hosts" | "string";
  /** `host` only: preset choices. May be empty when `custom` is declared. */
  options: ConnectorSettingOption[];
  /** `host` only: when present, a free-text hostname is accepted. */
  custom?: { label: string; hint?: string };
  /** `string` only: a regular expression the value must match. */
  pattern?: string;
  /** Defaults to true for a setting with no `default`. */
  required?: boolean;
  /** Applies when the administrator has not set a value. */
  default?: string;
  /** Guest env var the resolved value is exported as (for the CLI facet). */
  env?: string;
  hint?: string;
}

export type WebhookVerificationScheme =
  | "github_hmac_sha256"
  | "slack_v0"
  | "generic_hmac_sha256";

/** Bounded JSON-Schema subset for typed event fields and action inputs
 * (ADR 0119 D5). Deliberately tiny: enough to type a field picker and
 * validate action params, nothing more. */
export type FieldSchema =
  | { type: "object"; properties: Record<string, FieldSchema>; required?: string[] }
  | { type: "array"; items?: FieldSchema }
  | { type: "string"; enum?: string[]; format?: "date-time" | "uri" }
  | { type: "number" }
  | { type: "integer" }
  | { type: "boolean" };

/** ADR 0120 instances: one part of a handle template. A template renders by
 * concatenating its parts; a `path` part reads the event payload (events) or
 * the `input.`/`output.` scope (actions), and a template whose path resolves
 * to nothing produces NO candidate (a top-level Slack message has no
 * thread_ts — it simply yields no thread handle). */
export type HandleTemplatePart = { lit: string } | { path: string };

/** An ordered parts list. The first part must be a literal namespace prefix
 * ("slack:", "github:") so handles never collide across providers, and at
 * least one part must be a path (a pure-literal handle would be one shared
 * identifier for every event). */
export interface HandleTemplateSpec {
  parts: HandleTemplatePart[];
}

export interface WebhookEventSpec {
  key: string;
  /** Human picker label (was `displayName`; renamed with the catalog growth). */
  label: string;
  /** One-line picker description. */
  description?: string;
  /** Typed picker-useful fields; curated partial shape, never a full vendored
   * provider schema. */
  schema?: FieldSchema;
  /** Delivered to the event ledger but hidden from trigger pickers (e.g.
   * `installation.*` lifecycle noise). */
  hidden?: true;
  /** ADR 0120 instances: candidate-handle templates over the event payload —
   * admission renders each and looks the results up in the instance handle
   * ledger to route the event to its owning workstream. */
  handleCandidates?: HandleTemplateSpec[];
}

/** Provider-owned ingress (ADR 0119 D5): how the integration event route
 * verifies deliveries and which sealed org secret signs them. */
export interface WebhookIngressSpec {
  scheme: "github_hmac_sha256" | "slack_v0" | "linear_hmac_sha256" | "svix_hmac_sha256";
  secretRef: string;
}

/** Provider-specific coarse scope: one payload path whose value a trigger can
 * pin (GitHub repositories, Slack channels, Linear teams). */
export interface WebhookScopeSpec {
  key: string;
  label: string;
  path: string;
}

/** Declarative payload-path to curated-event-alias mapping. Custom connectors
 * can only provide data in this shape; no module/function reference is loaded
 * from connector JSON. */
export interface WebhookAliasSpec {
  path: string;
  alias: string;
}

export interface WebhookFacet {
  /** Custom webhook-REGISTRATION scheme hint (ADR 0102). Still read by the
   * `/api/v1/hooks/:id` path; retires with the provider schemes in the HMAC
   * retirement stack item. New code reads `ingress`. */
  verificationScheme: WebhookVerificationScheme;
  events: WebhookEventSpec[];
  aliases: WebhookAliasSpec[];
  /** ADR 0119 D5: the provider-owned integration event route. */
  ingress?: WebhookIngressSpec;
  scope?: WebhookScopeSpec;
}

// ---------------------------------------------------------------------------
// Actions facet (ADR 0119 D5): outbound operations the integration_action
// block may execute with the connection's org credential.
// ---------------------------------------------------------------------------

export type ActionExecution =
  | {
      kind: "http";
      method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
      /** Path with `{input.X}` placeholders over top-level inputSchema
       * properties; rendered values are URI-encoded segment-wise. */
      pathTemplate: string;
      /** JSON body template; string leaves may be `{input.X}` placeholders. */
      bodyTemplate?: Record<string, unknown>;
    }
  | { kind: "graphql"; document: string }
  | { kind: "builtin"; id: string };

export type ActionIdempotency =
  | { kind: "natural" }
  | { kind: "marker_comment"; markerTemplate?: string }
  | { kind: "client_id" }
  | { kind: "none" };

export interface ActionSpec {
  id: string;
  label: string;
  description?: string;
  /** Object-root FieldSchema; `required[]` enforced before execute. */
  inputSchema: Extract<FieldSchema, { type: "object" }>;
  execute: ActionExecution;
  /** Output field → dot-path into the parsed JSON response. */
  output?: Record<string, string>;
  idempotency: ActionIdempotency;
  /** HTTP statuses treated as success (default 200/201/204). */
  successStatus?: number[];
  /** ADR 0120 instances: handle templates an instance-bound run writes to
   * the ledger after a successful execution. Paths are `input.<field>` /
   * `output.<field>` over the rendered call; every template whose paths all
   * resolve is written (redundant handles per side effect — the Message-ID
   * precedent). */
  handles?: HandleTemplateSpec[];
}

export interface Connector {
  mcp?: McpFacet;
  provider: string;
  /** Only `"http"` is implemented; other values are rejected at load. GraphQL
   * operations ride `http` too (ADR 0059) — the match shape, not this field,
   * selects body-parsed GraphQL gating. */
  protocol: "http";
  credential: Credential;
  hosts: string[];
  /** ADR 0059: the single path GraphQL operations POST to (e.g. `/graphql`).
   * Defaulted to `/graphql` when any operation has a GraphQL match; absent for a
   * pure-REST connector. */
  graphqlEndpoint?: string;
  operations: Operation[];
  /** Always defaulted from `provider` when absent (see {@link parseConnector}). */
  display: ConnectorDisplay;
  /** ADR 0058: optional CLI facet — the provider is drivable through a CLI. */
  cli?: CliFacet;
  /** ADR 0058: optional probe path for "Test connection" (default `/`). */
  test?: ConnectorTest;
  /** Optional OAuth authorization-code acquisition (e.g. Slack "Add to Slack"). */
  oauth?: OauthFacet;
  /** ADR 0115: optional user-scoped credential support (PAT and/or OAuth). */
  userCredential?: UserCredentialFacet;
  /** Administrator-set non-secret parameters (e.g. the API host). A connector
   * with a `host` setting may declare `hosts: []`; see {@link effectiveHosts}. */
  settings?: ConnectorSetting[];
  /** Optional inbound-webhook taxonomy + declarative curated alias mapping. */
  webhook?: WebhookFacet;
  /** ADR 0119 D5: outbound action catalog (built-in seed connectors only). */
  actions?: ActionSpec[];
  /**
   * `named`: an administrator configures connections, and each one has its own
   * setting values and identity. Absent: one connection, the provider's
   * default. Only a `federated` connector can be named.
   */
  connectionModel?: "named";
}

/** A connector whose credential source is `federated`. */
export type FederatedConnector = Connector & { credential: FederatedCredential };

// ---------------------------------------------------------------------------
// Compiled policy (the wire artifact — mirrors engram_core::types::IntegrationPolicy)
// ---------------------------------------------------------------------------

/** One Plane-B injection, snake_case to match the Rust serde shape. */
/** Externally-tagged to match the Rust serde shape — the enum also crosses
 * the coord ↔ host bincode wire, which cannot decode a `kind`-tagged form. */
/** The brokered-source union, snake_case + externally tagged to match the Rust
 * serde shape (`CredentialMintSource`, wire v24). */
export type CredentialMintSourceJson =
  | {
      connection: {
        connection_id: string;
        provider: string;
      };
    }
  | {
      /** ADR 0106 addendum: a connector OAuth token resolved from the sealed
       * credential store (subject = the connection id), refreshed there. */
      oauth_connector: {
        connection_id: string;
        provider: string;
      };
    }
  | {
      /** ADR 0115: a USER-scoped connector credential (OAuth or static token)
       * resolved from the sealed store; the launching user's id is stamped at
       * compile time and the coordinator stays principal-agnostic (wire v28).
       * `connection_id` rides for future per-connection user credentials. */
      oauth_user: {
        user_id: string;
        connection_id: string;
        provider: string;
      };
    }
  | {
      /** A token the orchestrator's connection broker gets in exchange for a
       * signed assertion (wire v39). The entry keeps its header template. */
      federated: {
        connection_id: string;
        provider: string;
      };
    };

export interface IntegrationInjectJson {
  mcp_tool?: string;
  hosts: string[];
  header_name: string;
  header_template: string;
  /** Static-secret source (inject connectors). Empty for a mint entry. */
  secret_ref: string;
  /** Host-side mint authority. `null` means a static `secret_ref` inject. */
  mint_source: CredentialMintSourceJson | null;
  methods: string[];
  path_globs: string[];
  /** ADR 0059: GraphQL operation type for body-parsed gating ("query" |
   * "mutation" | "subscription"); empty = a REST inject. Paired with `graphql_field`. */
  graphql_operation: string;
  /** ADR 0059: GraphQL top-level field this inject authorizes; empty = REST. */
  graphql_field: string;
}
/** One response-observation spec, snake_case to match the Rust serde shape. */
export interface IntegrationObserveJson {
  mcp_tool?: string;
  success_no_mcp_error?: boolean;
  hosts: string[];
  methods: string[];
  path_globs: string[];
  provider: string;
  asset_kind: string;
  surface: string;
  success_status_class: string | null;
  /** ADR 0059: GraphQL success rule — emit only when the response has no
   * top-level `errors` (plus HTTP 2xx). Takes precedence over `success_status_class`. */
  success_no_graphql_errors: boolean;
  /** ADR 0059: GraphQL operation type for body-parsed firing; empty = a REST observe. */
  graphql_operation: string;
  /** ADR 0059: GraphQL top-level field this observe fires on; empty = REST. */
  graphql_field: string;
  /** `[field, extractorPath]` pairs (serde `Vec<(String, String)>`). Paths may
   * read the response (`$.resp.*`) or the GraphQL request variables (`$.vars.*`). */
  data: [string, string][];
  fetchable: string | null;
  /** URL-derived fallback fields (serde `Option<ObserveUrlFallback>`) — see
   * {@link AssetUrlFallback}. */
  url_fallback: { pattern: string; fields: [string, string][] } | null;
}
/** ADR 0057: the profile's egress network allow-list (snake_case wire shape). */
export interface IntegrationNetworkJson {
  default: "deny" | "allow";
  allow_hosts: string[];
  allow_host_patterns: string[];
}
/** ADR 0057: one profile-defined secret (snake_case wire shape). Value-free. */
export interface IntegrationSecretJson {
  secret_ref: string;
  env_var: string;
  mode: "literal" | "broker";
  allow_hosts: string[];
  allow_host_patterns: string[];
}
export type IntegrationGateJson = Pick<IntegrationInjectJson, "hosts" | "methods" | "path_globs" | "graphql_operation" | "graphql_field" | "mcp_tool">;
export interface IntegrationPolicyJson {
  gates?: IntegrationGateJson[];
  mcp_injects?: IntegrationInjectJson[];
  injects: IntegrationInjectJson[];
  observes: IntegrationObserveJson[];
  // ADR 0057: the policy is now the full session policy — it also carries the
  // profile's network + secrets (the coordinator sources the egress policy from
  // these). Mirrors engram_core::types::IntegrationPolicy.
  network: IntegrationNetworkJson;
  secrets: IntegrationSecretJson[];
  /** Compatibility services mounted on the session-scoped guest gateway. */
  guest_services: GuestService[];
  /** Host-side byte-stream tunnels. These can contain authority, never tokens. */
  tunnels: SessionTunnelJson[];
}

export interface SessionTunnelJson {
  /** Stable session-local policy name, not a destination. */
  id: string;
  /** Registered host connector kind. */
  connector: string;
  /** Connector-owned JSON that the host validates strictly. */
  config_json: string;
  /** Optional broker authority for connectors that need a short-lived credential. */
  mint_source: CredentialMintSourceJson | null;
}

/** Registered host compatibility-service kind. */
export type GuestService = string;

/** Profile-side inputs compiled into the policy's network + secrets (ADR 0057). */
export interface SessionPolicyInputs {
  network?: { default?: string; allowHosts?: string[]; allowHostPatterns?: string[] };
  secrets?: ReadonlyArray<{
    ref: string;
    envVar: string;
    mode?: string;
    allowHosts?: string[];
    allowHostPatterns?: string[];
  }>;
  /** ADR 0115: the launching user's id, supplied ONLY for human principals.
   * A user-scoped grant compiles an `oauth_user` mint source stamped with it;
   * absent (programmatic sessions), user-scoped grants compile the org
   * credential exactly like unscoped ones. */
  userSubjectId?: string;
  /**
   * Skip the check that two integrations do not select different credentials
   * for the same requests. For a compile whose integration policy the caller
   * replaces with one that passed the check.
   */
  skipCredentialConflictCheck?: boolean;
}

/** Connection-aware authority consumed by policy compilation. Keeping this
 * tuple intact prevents two identities for one provider from being merged. */
export interface IntegrationGrantSelection {
  surface?: Surface;
  connectionId: string;
  provider: string;
  operation: string;
  resourceConstraints: readonly string[];
  /** ADR 0115: the profile opted this integration into the launching user's
   * personal credential. Only honored when the compile also supplies a
   * `userSubjectId` (human principals); programmatic sessions compile the
   * org credential regardless. */
  userScoped?: boolean;
  /** The connection's setting values ({@link connectionSettings}), which
   * decide the connector's effective hosts for this grant. */
  settings?: Readonly<Record<string, string>>;
  /** The connection row. A connector with an extension compiles from it. */
  connection?: ExtensionGrant["connection"];
}

/** Whether a compiled policy carries anything worth shipping on CreateSession. */
export function policyHasContent(p: IntegrationPolicyJson): boolean {
  return (
    !!p.mcp_injects?.length || !!p.gates?.length || p.injects.length > 0 ||
    p.observes.length > 0 ||
    p.secrets.length > 0 ||
    p.network.allow_hosts.length > 0 ||
    p.network.allow_host_patterns.length > 0 ||
    p.network.default === "allow" ||
    p.guest_services.length > 0 ||
    p.tunnels.length > 0
  );
}

// ---------------------------------------------------------------------------
// Capability parsing (mirrors engram_core::types::Capability::parse)
// ---------------------------------------------------------------------------

export interface ParsedCapability {
  provider: string;
  /** Everything after the first `:` (may itself contain `:`, e.g. `contents:write`). */
  action: string;
  resource: string | null;
}

/** Parse `provider:action[@resource]`; returns null if malformed. */
export function parseCapability(s: string): ParsedCapability | null {
  const at = s.indexOf("@");
  const head = at === -1 ? s : s.slice(0, at);
  const resource = at === -1 ? null : s.slice(at + 1);
  const colon = head.indexOf(":");
  if (colon === -1) return null;
  const provider = head.slice(0, colon);
  const action = head.slice(colon + 1);
  if (!provider || !action || (at !== -1 && !resource)) return null;
  return { provider, action, resource };
}

// ---------------------------------------------------------------------------
// Validation (hand-written typed loader)
// ---------------------------------------------------------------------------

function fail(where: string, msg: string): never {
  throw new Error(`connector ${where}: ${msg}`);
}

function asStringArray(where: string, field: string, v: unknown): string[] {
  if (!Array.isArray(v) || v.length === 0 || !v.every((x) => typeof x === "string" && x.length > 0)) {
    fail(where, `"${field}" must be a non-empty array of non-empty strings`);
  }
  return v as string[];
}

// --- Admin-trust hardening (ADR 0057 C1) -----------------------------------
// parseConnector is no longer a dev-error guard for first-party files: an
// admin-uploaded connector opens egress + injects org secrets, so it is
// validated like a security boundary (same trust level as env_vars / skills
// upload). These bounds + shape checks reject the obviously dangerous or
// malformed before a connector can ever widen a session's reachability.
const MAX_HOSTS = 50;
const MAX_OPERATIONS = 200;
const MAX_GRANTS = 50;
const MAX_INJECTS = 10;
/** RFC 7230 header field-name token (no spaces, colons, or CR/LF). */
const HEADER_NAME_RE = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;
/** Provider id: a lowercase identifier (matches the built-ins). */
const PROVIDER_RE = /^[a-z0-9][a-z0-9_-]*$/;

// --- CLI facet bounds (ADR 0058) -------------------------------------------
const MAX_CLI_BINS = 50;
const MAX_CLI_ENV = 50;
const MAX_CLI_FILES = 20;
const MAX_CLI_FILE_BYTES = 64 * 1024;
const MAX_CLI_DOC_BYTES = 8 * 1024;
/** A PATH command name: a bare basename, no slash/whitespace/control chars. */
const CLI_BIN_RE = /^[A-Za-z0-9._-]+$/;
/** POSIX-ish env var name. */
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** ADR 0059: a GraphQL field / operation name (matches the egress proxy's parser). */
const GRAPHQL_FIELD_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Reject a host that isn't a bare hostname — optionally a single leading-label
 * wildcard (`*.example.com`). No scheme/port/path/whitespace, no bare-TLD or
 * naked `*` wildcard (which would open egress far wider than intended).
 */
function assertHost(where: string, h: string): void {
  if (h.length === 0 || /\s/.test(h)) fail(where, `host "${h}" must be a non-empty hostname with no whitespace`);
  if (/[/:?#@]/.test(h)) fail(where, `host "${h}" must be a bare hostname (no scheme, port, or path)`);
  const wild = h.startsWith("*.");
  const bare = wild ? h.slice(2) : h;
  if (bare.includes("*")) fail(where, `host "${h}" may only wildcard a leading label ("*.example.com")`);
  const labels = bare.split(".");
  if (labels.length < 2) fail(where, `host "${h}" is too broad — need at least "domain.tld"`);
  for (const l of labels) {
    if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(l)) fail(where, `host "${h}" has an invalid label "${l}"`);
  }
}

/** An exact hostname: {@link assertHost} minus the leading-label wildcard. A
 * setting's value names ONE host the credential is injected onto. */
function assertExactHost(where: string, h: string): void {
  assertHost(where, h);
  if (h.includes("*")) fail(where, `host "${h}" must be an exact hostname (no wildcard)`);
}

// --- Settings facet (administrator-set, non-secret parameters) --------------
const MAX_SETTINGS = 8;
const MAX_SETTING_OPTIONS = 20;
const MAX_SETTING_LABEL = 80;
const MAX_SETTING_HINT = 300;
const MAX_SETTING_PATTERN = 200;
const MAX_SETTING_VALUE = 512;
const SETTING_NAME_RE = /^[a-z][a-z0-9_]*$/;

function parseSettings(where: string, raw: unknown): ConnectorSetting[] {
  if (!Array.isArray(raw)) fail(where, '"settings" must be an array');
  if (raw.length === 0) fail(where, '"settings" must not be empty when present');
  if (raw.length > MAX_SETTINGS) fail(where, `"settings" has ${raw.length} entries (max ${MAX_SETTINGS})`);
  const seen = new Set<string>();
  return raw.map((rawSetting, i): ConnectorSetting => {
    const sw = `${where} settings[${i}]`;
    if (typeof rawSetting !== "object" || rawSetting === null || Array.isArray(rawSetting)) {
      fail(sw, "must be an object");
    }
    const o = rawSetting as Record<string, unknown>;
    if (typeof o.name !== "string" || !SETTING_NAME_RE.test(o.name)) {
      fail(sw, '"name" must be an identifier ([a-z][a-z0-9_]*)');
    }
    if (seen.has(o.name)) fail(sw, `duplicate setting name "${o.name}"`);
    seen.add(o.name);
    if (typeof o.label !== "string" || o.label.trim().length === 0 || o.label.length > MAX_SETTING_LABEL) {
      fail(sw, `"label" must be 1..${MAX_SETTING_LABEL} characters`);
    }
    if (o.kind !== "host" && o.kind !== "hosts" && o.kind !== "string") {
      fail(sw, `"kind" must be "host", "hosts", or "string" (got ${JSON.stringify(o.kind)})`);
    }
    const kind = o.kind;
    if (kind !== "host" && (o.options !== undefined || o.custom !== undefined)) {
      fail(sw, '"options" and "custom" apply to a "host" setting only');
    }
    let pattern: string | undefined;
    if (o.pattern !== undefined) {
      if (kind !== "string") fail(sw, '"pattern" applies to a "string" setting only');
      if (typeof o.pattern !== "string" || o.pattern.length === 0 || o.pattern.length > MAX_SETTING_PATTERN) {
        fail(sw, `"pattern" must be a string of 1..${MAX_SETTING_PATTERN} characters`);
      }
      try {
        new RegExp(o.pattern);
      } catch {
        fail(sw, '"pattern" is not a valid regular expression');
      }
      pattern = o.pattern;
    }
    if (o.required !== undefined && typeof o.required !== "boolean") {
      fail(sw, '"required" must be a boolean');
    }
    const options: ConnectorSettingOption[] = [];
    if (o.options !== undefined) {
      if (!Array.isArray(o.options)) fail(sw, '"options" must be an array');
      if (o.options.length > MAX_SETTING_OPTIONS) {
        fail(sw, `"options" has ${o.options.length} entries (max ${MAX_SETTING_OPTIONS})`);
      }
      for (const [j, rawOpt] of o.options.entries()) {
        const ow = `${sw} options[${j}]`;
        if (typeof rawOpt !== "object" || rawOpt === null) fail(ow, "must be an object");
        const opt = rawOpt as Record<string, unknown>;
        if (typeof opt.value !== "string") fail(ow, '"value" must be a string');
        assertExactHost(ow, opt.value);
        if (typeof opt.label !== "string" || opt.label.trim().length === 0 || opt.label.length > MAX_SETTING_LABEL) {
          fail(ow, `"label" must be 1..${MAX_SETTING_LABEL} characters`);
        }
        if (options.some((existing) => existing.value === opt.value)) {
          fail(ow, `duplicate option value "${opt.value}"`);
        }
        options.push({ value: opt.value, label: opt.label.trim() });
      }
    }
    let custom: ConnectorSetting["custom"];
    if (o.custom !== undefined) {
      if (typeof o.custom !== "object" || o.custom === null) fail(sw, '"custom" must be an object');
      const c = o.custom as Record<string, unknown>;
      if (typeof c.label !== "string" || c.label.trim().length === 0 || c.label.length > MAX_SETTING_LABEL) {
        fail(sw, `"custom.label" must be 1..${MAX_SETTING_LABEL} characters`);
      }
      if (c.hint !== undefined && (typeof c.hint !== "string" || c.hint.length > MAX_SETTING_HINT)) {
        fail(sw, `"custom.hint" must be a string of at most ${MAX_SETTING_HINT} characters`);
      }
      custom = { label: c.label.trim(), ...(typeof c.hint === "string" ? { hint: c.hint } : {}) };
    }
    if (kind === "host" && options.length === 0 && custom === undefined) {
      fail(sw, 'a "host" setting needs "options", "custom", or both');
    }
    const setting: ConnectorSetting = {
      name: o.name,
      label: o.label.trim(),
      kind,
      options,
      ...(custom ? { custom } : {}),
      ...(pattern !== undefined ? { pattern } : {}),
      ...(typeof o.required === "boolean" ? { required: o.required } : {}),
    };
    if (o.default !== undefined) {
      if (typeof o.default !== "string") fail(sw, '"default" must be a string');
      const problem = validateSettingValue(setting, o.default);
      if (problem) fail(sw, `"default" ${problem}`);
      setting.default = o.default;
    }
    if (o.env !== undefined) {
      if (typeof o.env !== "string" || !ENV_NAME_RE.test(o.env)) fail(sw, '"env" is not a valid env var name');
      setting.env = o.env;
    }
    if (o.hint !== undefined) {
      if (typeof o.hint !== "string" || o.hint.length > MAX_SETTING_HINT) {
        fail(sw, `"hint" must be a string of at most ${MAX_SETTING_HINT} characters`);
      }
      setting.hint = o.hint;
    }
    return setting;
  });
}

function exactHostProblem(host: string): string | null {
  try {
    assertExactHost("setting", host);
  } catch (e) {
    return (e as Error).message.replace(/^connector setting: /, "");
  }
  return null;
}

/** The hostnames of a stored `hosts` value. Stored settings are a string map,
 * so the value is the hostnames joined by commas. */
export function splitHostsValue(value: string): string[] {
  return value.split(",");
}

/**
 * Validate one stored/draft value against its setting. Returns the problem
 * (a clause, e.g. `must be an exact hostname`) or `null` when acceptable. A
 * `host` value must be an exact hostname; without `custom` it must also be
 * one of the options.
 */
export function validateSettingValue(setting: ConnectorSetting, value: string): string | null {
  if (value.length === 0) return "must not be empty";
  switch (setting.kind) {
    case "host":
      if (setting.custom === undefined && !setting.options.some((o) => o.value === value)) {
        return `must be one of ${setting.options.map((o) => o.value).join(", ")}`;
      }
      return exactHostProblem(value);
    case "hosts": {
      const hosts = splitHostsValue(value);
      if (hosts.length > MAX_HOSTS) return `must name at most ${MAX_HOSTS} hosts`;
      if (new Set(hosts).size !== hosts.length) return "must not repeat a host";
      for (const host of hosts) {
        const problem = exactHostProblem(host);
        if (problem) return problem;
      }
      return null;
    }
    case "string":
      if (value.length > MAX_SETTING_VALUE) return `must be at most ${MAX_SETTING_VALUE} characters`;
      if (/[\u0000-\u001f\u007f]/.test(value)) return "must not contain control characters";
      if (setting.pattern !== undefined && !new RegExp(setting.pattern).test(value)) {
        return "does not have the expected form";
      }
      return null;
  }
}

/**
 * The connector's settings as they apply: a stored value that still
 * validates wins, else the setting's default, else the setting is absent
 * (unset — the connector is not connected until it is). Stored values are
 * re-validated here because they were written against the connector as it
 * was then; a later seed edit must not smuggle a stale host into the policy.
 */
export function resolveSettings(
  connector: Connector,
  stored: Readonly<Record<string, string>> | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const setting of connector.settings ?? []) {
    const value = stored?.[setting.name];
    if (typeof value === "string" && validateSettingValue(setting, value) === null) {
      out[setting.name] = value;
    } else if (setting.default !== undefined) {
      out[setting.name] = setting.default;
    }
  }
  return out;
}

/** True when every required setting has a value (stored or default). */
export function settingsComplete(connector: Connector, stored: Readonly<Record<string, string>> | undefined): boolean {
  const resolved = resolveSettings(connector, stored);
  return (connector.settings ?? []).every(
    (setting) => setting.required === false || resolved[setting.name] !== undefined,
  );
}

/**
 * The hosts a connector reaches once its settings apply: the static `hosts`
 * plus every resolved `host` and `hosts` setting value (deduped, static
 * first), except a setting that is the host of a federated token URL. This is
 * the ONE derivation the egress allow-list, the inject targets, the test
 * probe, and the catalog all read — a connector's reach is never
 * `connector.hosts` alone once it declares a host setting.
 */
export function effectiveHosts(
  connector: Connector,
  settings: Readonly<Record<string, string>> = resolveSettings(connector, undefined),
): string[] {
  const hosts = [...connector.hosts];
  const tokenHost =
    connector.credential.source === "federated" ? tokenHostSetting(connector.credential.federated) : undefined;
  for (const setting of connector.settings ?? []) {
    const value = settings[setting.name];
    if (value === undefined || setting.kind === "string" || setting.name === tokenHost) continue;
    for (const host of setting.kind === "hosts" ? splitHostsValue(value) : [value]) {
      if (!hosts.includes(host)) hosts.push(host);
    }
  }
  return hosts;
}

/**
 * A federated connector's exchange with the connection's settings applied, or
 * null for another credential source. Throws when a setting it refers to has
 * no value or the token URL is not one the exchange may call.
 */
export function resolveConnectorFederated(
  connector: FederatedConnector,
  stored: Readonly<Record<string, string>> | undefined,
): FederatedSpec;
export function resolveConnectorFederated(
  connector: Connector,
  stored: Readonly<Record<string, string>> | undefined,
): FederatedSpec | null;
export function resolveConnectorFederated(
  connector: Connector,
  stored: Readonly<Record<string, string>> | undefined,
): FederatedSpec | null {
  if (connector.credential.source !== "federated") return null;
  const values = resolveSettings(connector, stored);
  return resolveFederatedSpec(connector.credential.federated, values, effectiveHosts(connector, values));
}

/**
 * The setting values of a connection: `config.settings`, or the values an
 * extension reads from its own stored shape.
 */
export function connectionSettings(connection: {
  provider: string;
  config: Readonly<Record<string, unknown>>;
}): Record<string, string> {
  return connectorExtension(connection.provider)?.settingsOf(connection.config) ?? storedSettingsOf(connection.config);
}

/** The stored settings on a connection row (`config.settings`), or none. */
export function storedSettingsOf(config: Readonly<Record<string, unknown>> | undefined): Record<string, string> {
  const raw = config?.settings;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

// --- Display identity (validated + defaulted from the provider id) ---------
const MAX_DISPLAY_NAME = 120;
const MAX_DISPLAY_CATEGORY = 60;
const MAX_DISPLAY_BLURB = 280;
const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
/** Default tint palette — a stable, contrasty brand-ish color picked by hash so
 * an un-themed connector still gets a distinct, deterministic monogram tile. */
const DEFAULT_ICON_PALETTE = [
  "#1f2328", "#632ca6", "#362d59", "#06ac38",
  "#4a154b", "#0052cc", "#5e6ad2", "#4c4a73",
  "#b8324f", "#c4622d", "#2a6f6f", "#3a5a40",
];

/** FNV-1a 32-bit — a small stable hash for deterministic default tints. */
function hashString(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}
/** Deterministic default tint for a provider (kept in sync with the web mirror). */
export function defaultIconColor(provider: string): string {
  return DEFAULT_ICON_PALETTE[hashString(provider) % DEFAULT_ICON_PALETTE.length]!;
}
/** Default monogram: the first two alphanumerics of the provider, uppercased. */
export function defaultIconMono(provider: string): string {
  const alnum = provider.replace(/[^a-z0-9]/gi, "");
  return (alnum.slice(0, 2) || "?").toUpperCase();
}
/** Default display name: title-cased provider (`pager_duty` → `Pager Duty`). */
export function defaultDisplayName(provider: string): string {
  const words = provider.split(/[-_]+/).filter(Boolean);
  return words.length === 0 ? provider : words.map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
}

/** The fully-defaulted identity for a provider with no authored `display`. */
function defaultDisplay(provider: string): ConnectorDisplay {
  return {
    name: defaultDisplayName(provider),
    category: "Other",
    blurb: "",
    icon: { mono: defaultIconMono(provider), color: defaultIconColor(provider) },
  };
}

/** Validate the optional `display` block, filling any missing field from the
 * provider id so the parsed connector always carries a complete identity. */
function parseDisplay(where: string, raw: unknown, provider: string, builtin: boolean): ConnectorDisplay {
  const base = defaultDisplay(provider);
  if (raw === undefined) return base;
  if (typeof raw !== "object" || raw === null) fail(where, '"display" must be an object');
  const d = raw as Record<string, unknown>;

  let name = base.name;
  if (d.name !== undefined) {
    if (typeof d.name !== "string") fail(where, '"display.name" must be a string');
    const t = d.name.trim();
    if (t.length === 0 || t.length > MAX_DISPLAY_NAME) fail(where, `"display.name" must be 1..${MAX_DISPLAY_NAME} characters`);
    name = t;
  }
  let category = base.category;
  if (d.category !== undefined) {
    if (typeof d.category !== "string") fail(where, '"display.category" must be a string');
    const t = d.category.trim();
    if (t.length === 0 || t.length > MAX_DISPLAY_CATEGORY) fail(where, `"display.category" must be 1..${MAX_DISPLAY_CATEGORY} characters`);
    category = t;
  }
  let blurb = base.blurb;
  if (d.blurb !== undefined) {
    if (typeof d.blurb !== "string") fail(where, '"display.blurb" must be a string');
    if (d.blurb.length > MAX_DISPLAY_BLURB) fail(where, `"display.blurb" must be at most ${MAX_DISPLAY_BLURB} characters`);
    blurb = d.blurb;
  }
  let icon: ConnectorIcon = base.icon;
  if (d.icon !== undefined) {
    if (typeof d.icon !== "object" || d.icon === null) fail(where, '"display.icon" must be an object');
    const ic = d.icon as Record<string, unknown>;
    const next: ConnectorIcon = { mono: base.icon.mono, color: base.icon.color };
    if (ic.mono !== undefined) {
      if (typeof ic.mono !== "string") fail(where, '"display.icon.mono" must be a string');
      const m = ic.mono.trim().toUpperCase();
      if (m.length < 1 || m.length > 2 || /\s/.test(m)) fail(where, '"display.icon.mono" must be a 1–2 character monogram');
      next.mono = m;
    }
    if (ic.color !== undefined) {
      if (typeof ic.color !== "string" || !HEX_COLOR_RE.test(ic.color)) fail(where, '"display.icon.color" must be a #RGB or #RRGGBB hex color');
      next.color = ic.color;
    }
    icon = next;
  }
  let featured = false;
  if (d.featured !== undefined) {
    if (typeof d.featured !== "boolean") fail(where, '"display.featured" must be a boolean');
    // A custom connector cannot pin itself above the seeds: the pin is an
    // editorial decision the deployment ships, not one an upload can make.
    if (d.featured && !builtin) fail(where, '"display.featured" is reserved for built-in connectors');
    featured = d.featured;
  }
  return { name, category, blurb, icon, ...(featured ? { featured: true as const } : {}) };
}

/**
 * Validate the optional `cli` facet (ADR 0058). Admin-trust boundary: a CLI facet
 * adds PATH binaries + env + stub files to a session, so it is bounds- and
 * shape-checked like `hosts`/`operations`. `dummyEnv`/`dummyFiles` are placeholders
 * the egress proxy makes real host-side — they must never carry a real secret, but
 * that is a soundness property of the author, not something we can detect here; we
 * only enforce shape + safety (no `..` traversal, no CRLF, size caps).
 */
function parseCli(where: string, raw: unknown): CliFacet {
  if (typeof raw !== "object" || raw === null) fail(where, '"cli" must be an object');
  const o = raw as Record<string, unknown>;

  const bins = asStringArray(where, "cli.bins", o.bins);
  if (bins.length > MAX_CLI_BINS) fail(where, `"cli.bins" has ${bins.length} entries (max ${MAX_CLI_BINS})`);
  for (const b of bins) {
    if (!CLI_BIN_RE.test(b)) fail(where, `"cli.bins" entry "${b}" must be a bare command name ([A-Za-z0-9._-]+)`);
  }

  let binSource: CliFacet["binSource"] = "bundled";
  if (o.binSource !== undefined) {
    if (o.binSource !== "bundled" && o.binSource !== "uploaded" && o.binSource !== "npx") {
      fail(where, `"cli.binSource" must be "bundled" | "uploaded" | "npx" (got ${JSON.stringify(o.binSource)})`);
    }
    binSource = o.binSource;
    // `uploaded` rides the ADR 0055 P2 catalog (UB1: an admin-uploaded binary
    // bundle); `npx` (runtime fetch) is designed-for but still not wired.
    if (binSource === "npx") {
      fail(where, `"cli.binSource" "npx" is not yet implemented`);
    }
  }

  let bundle: string | undefined;
  if (o.bundle !== undefined) {
    if (typeof o.bundle !== "string" || !/^[a-z0-9_-]{1,64}$/.test(o.bundle)) {
      fail(where, '"cli.bundle" must be a mount_catalog bundle name (lowercase alphanumerics, dash, underscore; 1–64 chars)');
    }
    bundle = o.bundle;
  }
  if (binSource === "uploaded" && !bundle) {
    fail(where, '"cli.bundle" is required when "cli.binSource" is "uploaded" (the mount_catalog bundle carrying the binary)');
  }
  if (binSource !== "uploaded" && bundle !== undefined) {
    fail(where, '"cli.bundle" is only valid when "cli.binSource" is "uploaded"');
  }

  let dummyEnv: Record<string, string> | undefined;
  if (o.dummyEnv !== undefined) {
    if (typeof o.dummyEnv !== "object" || o.dummyEnv === null || Array.isArray(o.dummyEnv)) {
      fail(where, '"cli.dummyEnv" must be an object of string→string');
    }
    const ents = Object.entries(o.dummyEnv as Record<string, unknown>);
    if (ents.length > MAX_CLI_ENV) fail(where, `"cli.dummyEnv" has ${ents.length} keys (max ${MAX_CLI_ENV})`);
    const out: Record<string, string> = {};
    for (const [k, v] of ents) {
      if (!ENV_NAME_RE.test(k)) fail(where, `"cli.dummyEnv" key "${k}" is not a valid env var name`);
      if (typeof v !== "string") fail(where, `"cli.dummyEnv.${k}" must be a string`);
      if (/[\r\n\0]/.test(v)) fail(where, `"cli.dummyEnv.${k}" must not contain newlines or NUL`);
      out[k] = v;
    }
    dummyEnv = out;
  }

  let dummyFiles: CliDummyFile[] | undefined;
  if (o.dummyFiles !== undefined) {
    if (!Array.isArray(o.dummyFiles)) fail(where, '"cli.dummyFiles" must be an array');
    if (o.dummyFiles.length > MAX_CLI_FILES) fail(where, `"cli.dummyFiles" has ${o.dummyFiles.length} entries (max ${MAX_CLI_FILES})`);
    dummyFiles = o.dummyFiles.map((rawF, i): CliDummyFile => {
      const fWhere = `${where} cli.dummyFiles[${i}]`;
      if (typeof rawF !== "object" || rawF === null) fail(fWhere, "must be an object");
      const f = rawF as Record<string, unknown>;
      if (typeof f.path !== "string" || !f.path) fail(fWhere, '"path" must be a non-empty string');
      if (f.path.includes("..") || /[\r\n\0]/.test(f.path)) fail(fWhere, '"path" must not contain ".." or control chars');
      if (!f.path.startsWith("~/") && !f.path.startsWith("/")) fail(fWhere, '"path" must be absolute or "~/"-relative');
      if (typeof f.contents !== "string") fail(fWhere, '"contents" must be a string');
      if (Buffer.byteLength(f.contents, "utf8") > MAX_CLI_FILE_BYTES) fail(fWhere, `"contents" exceeds ${MAX_CLI_FILE_BYTES} bytes`);
      return { path: f.path, contents: f.contents };
    });
  }

  let credentialDelivery: CredentialDelivery = "inject";
  if (o.credentialDelivery !== undefined) {
    const d = o.credentialDelivery;
    if (d !== "inject" && d !== "substitute" && d !== "in-guest-token" && d !== "request-signing") {
      fail(where, `"cli.credentialDelivery" must be one of inject|substitute|in-guest-token|request-signing (got ${JSON.stringify(d)})`);
    }
    if (!IMPLEMENTED_DELIVERIES.has(d)) {
      fail(where, `"cli.credentialDelivery" "${d}" is a designed-for strategy not yet wired (only "inject" is implemented); using it would ship an unauthenticated CLI`);
    }
    credentialDelivery = d;
  }

  if (typeof o.doc !== "string" || !o.doc.trim()) fail(where, '"cli.doc" must be a non-empty string');
  if (Buffer.byteLength(o.doc, "utf8") > MAX_CLI_DOC_BYTES) fail(where, `"cli.doc" exceeds ${MAX_CLI_DOC_BYTES} bytes`);

  if (o.usesMcp !== undefined && typeof o.usesMcp !== "boolean") fail(where, "cli.usesMcp must be boolean");
  return {
    ...(o.usesMcp ? {usesMcp:true} : {}),
    bins,
    binSource,
    ...(bundle ? { bundle } : {}),
    ...(dummyEnv ? { dummyEnv } : {}),
    ...(dummyFiles ? { dummyFiles } : {}),
    credentialDelivery,
    doc: o.doc,
  };
}

const MAX_OAUTH_SCOPES = 50;
const MAX_OAUTH_EXTRA_PARAMS = 16;
const MAX_OAUTH_PARAM_LENGTH = 200;
const MAX_OAUTH_PROBE_BODY = 4096;
const MAX_OAUTH_ACQUISITION_HOSTS = 4;
const MAX_OAUTH_METADATA_PATH_SEGMENTS = 8;
/** An org-secret ref: non-empty, no whitespace (matches the inject secretRef rule). */
const SECRET_REF_RE = /^\S+$/;
/** Parameters the flow machinery owns; a facet may not override them. */
const RESERVED_OAUTH_PARAMS = new Set([
  "client_id",
  "client_secret",
  "redirect_uri",
  "state",
  "scope",
  "response_type",
  "grant_type",
  "code",
  "code_challenge",
  "code_challenge_method",
  "code_verifier",
]);
const OAUTH_METADATA_FIELDS: ReadonlySet<string> = new Set([
  "accountId",
  "displayName",
  "workspaceId",
  "workspaceName",
]);
const OAUTH_METADATA_SEGMENT_RE = /^[A-Za-z0-9_]{1,64}$/;

/** Metadata field → bounded dot-path, as the coordinator's driver accepts it.
 * `label` is the JSON path of the map, for error text. */
function parseMetadataMap(
  where: string,
  label: string,
  v: unknown,
): Partial<Record<OauthMetadataField, string>> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) {
    fail(where, `"${label}" must be an object of field → dot-path`);
  }
  const out: Partial<Record<OauthMetadataField, string>> = {};
  for (const [k, path] of Object.entries(v as Record<string, unknown>)) {
    if (!OAUTH_METADATA_FIELDS.has(k)) {
      fail(where, `"${label}" key "${k}" is not a metadata field (${[...OAUTH_METADATA_FIELDS].join(", ")})`);
    }
    if (typeof path !== "string" || !path) fail(where, `"${label}.${k}" must be a non-empty dot-path`);
    const segments = path.split(".");
    if (segments.length > MAX_OAUTH_METADATA_PATH_SEGMENTS) {
      fail(where, `"${label}.${k}" has too many path segments (max ${MAX_OAUTH_METADATA_PATH_SEGMENTS})`);
    }
    for (const seg of segments) {
      if (!OAUTH_METADATA_SEGMENT_RE.test(seg) || UNSAFE_OBJECT_PATH_SEGMENTS.has(seg)) {
        fail(where, `"${label}.${k}" segment "${seg}" is not allowed`);
      }
    }
    out[k as OauthMetadataField] = path;
  }
  return out;
}

/** One "who am I" request against one of the connector's hosts. Shared by
 * the OAuth facet's metadata and a personal token's identity probe. */
function parseMetadataProbe(
  where: string,
  label: string,
  raw: unknown,
  hosts: string[],
): OauthMetadataProbe {
  if (typeof raw !== "object" || raw === null) fail(where, `"${label}" must be an object`);
  const p = raw as Record<string, unknown>;
  if (p.method !== undefined && p.method !== "GET" && p.method !== "POST") {
    fail(where, `"${label}.method" must be "GET" or "POST"`);
  }
  if (p.host !== undefined) {
    if (typeof p.host !== "string" || !hosts.includes(p.host)) {
      fail(where, `"${label}.host" must be one of the connector's hosts (${hosts.join(", ")})`);
    }
  }
  if (typeof p.path !== "string" || !p.path.startsWith("/") || p.path.length > MAX_OAUTH_PARAM_LENGTH) {
    fail(where, `"${label}.path" must be a short absolute path`);
  }
  if (p.body !== undefined && (typeof p.body !== "string" || p.body.length > MAX_OAUTH_PROBE_BODY)) {
    fail(where, `"${label}.body" must be a bounded string`);
  }
  const map = parseMetadataMap(where, `${label}.map`, p.map);
  if (Object.keys(map).length === 0) fail(where, `"${label}.map" must map at least one field`);
  return {
    ...(p.method !== undefined ? { method: p.method as "GET" | "POST" } : {}),
    ...(p.host !== undefined ? { host: p.host as string } : {}),
    path: p.path,
    ...(p.body !== undefined ? { body: p.body as string } : {}),
    map,
  };
}

/** Validate the OAuth acquisition facet (admin-trust boundary). `tokenUrl` must
 * resolve to one of the connector's `hosts` (it receives the client secret, so an
 * admin-authored connector can't ship it elsewhere); `authorizeUrl` may instead
 * sit on the facet's own `acquisitionHosts` — a browser-redirect surface that is
 * never compiled into the session egress policy. */
function parseOauth(where: string, raw: unknown, hosts: string[]): OauthFacet {
  if (typeof raw !== "object" || raw === null) fail(where, '"oauth" must be an object');
  const o0 = raw as Record<string, unknown>;
  let grant: OauthFacet["grant"] = "authorization_code";
  if (o0.grant !== undefined) {
    if (
      o0.grant !== "authorization_code" &&
      o0.grant !== "client_credentials" &&
      o0.grant !== "service_account"
    ) {
      fail(
        where,
        '"oauth.grant" must be "authorization_code", "client_credentials", or "service_account"',
      );
    }
    grant = o0.grant;
  }
  const clientCredentials = grant === "client_credentials";
  const serviceAccount = grant === "service_account";
  if (clientCredentials) {
    for (const field of ["authorizeUrl", "acquisitionHosts", "extraAuthorizeParams", "pkce"]) {
      if (o0[field] !== undefined) {
        fail(where, `"oauth.${field}" does not apply to a client_credentials grant`);
      }
    }
  } else if (o0.tokenRequestBody !== undefined) {
    fail(where, '"oauth.tokenRequestBody" applies to a client_credentials grant only');
  }
  if (serviceAccount) {
    // The org grant has no browser leg; `authorizeUrl` and `acquisitionHosts`
    // stay because the user flow needs them.
    for (const field of ["extraAuthorizeParams", "pkce"]) {
      if (o0[field] !== undefined) {
        fail(where, `"oauth.${field}" does not apply to a service_account grant`);
      }
    }
    if (o0.serviceAccountKeyRef === undefined) {
      fail(where, '"oauth.serviceAccountKeyRef" is required for a service_account grant');
    }
  } else if (o0.serviceAccountKeyRef !== undefined) {
    fail(where, '"oauth.serviceAccountKeyRef" applies to a service_account grant only');
  }
  let tokenRequestBody: "form" | "json" | undefined;
  if (o0.tokenRequestBody !== undefined) {
    if (o0.tokenRequestBody !== "form" && o0.tokenRequestBody !== "json") {
      fail(where, '"oauth.tokenRequestBody" must be "form" or "json"');
    }
    tokenRequestBody = o0.tokenRequestBody;
  }
  const o = raw as Record<string, unknown>;

  let acquisitionHosts: string[] | undefined;
  if (o.acquisitionHosts !== undefined) {
    acquisitionHosts = asStringArray(`${where} oauth`, "acquisitionHosts", o.acquisitionHosts);
    if (acquisitionHosts.length > MAX_OAUTH_ACQUISITION_HOSTS) {
      fail(where, `"oauth.acquisitionHosts" has ${acquisitionHosts.length} entries (max ${MAX_OAUTH_ACQUISITION_HOSTS})`);
    }
    for (const h of acquisitionHosts) assertHost(where, h);
  }

  const httpsUrlOn = (field: string, v: unknown, allowed: string[]): string => {
    if (typeof v !== "string" || !v) fail(where, `"oauth.${field}" must be a non-empty string`);
    if (/[\s\r\n]/.test(v as string)) fail(where, `"oauth.${field}" must not contain whitespace`);
    let url: URL;
    try {
      url = new URL(v as string);
    } catch {
      return fail(where, `"oauth.${field}" must be a valid URL`);
    }
    if (url.protocol !== "https:") fail(where, `"oauth.${field}" must be an https URL`);
    if (!allowed.includes(url.host)) {
      fail(where, `"oauth.${field}" host "${url.host}" must be one of (${allowed.join(", ")})`);
    }
    return v as string;
  };

  const authorizeUrl = clientCredentials
    ? undefined
    : httpsUrlOn("authorizeUrl", o.authorizeUrl, [...hosts, ...(acquisitionHosts ?? [])]);
  // Strict: the token exchange carries the client secret.
  const tokenUrl = httpsUrlOn("tokenUrl", o.tokenUrl, hosts);

  const scopes = asStringArray(`${where} oauth`, "scopes", o.scopes);
  if (scopes.length > MAX_OAUTH_SCOPES) fail(where, `"oauth.scopes" has ${scopes.length} entries (max ${MAX_OAUTH_SCOPES})`);
  for (const s of scopes) {
    if (/[\s\r\n]/.test(s)) fail(where, `"oauth.scopes" entry "${s}" must not contain whitespace`);
  }

  let scopeDelimiter: "," | " " | undefined;
  if (o.scopeDelimiter !== undefined) {
    if (o.scopeDelimiter !== "," && o.scopeDelimiter !== " ") {
      fail(where, '"oauth.scopeDelimiter" must be "," or " "');
    }
    scopeDelimiter = o.scopeDelimiter;
  }

  let extraAuthorizeParams: Record<string, string> | undefined;
  if (o.extraAuthorizeParams !== undefined) {
    if (
      typeof o.extraAuthorizeParams !== "object" ||
      o.extraAuthorizeParams === null ||
      Array.isArray(o.extraAuthorizeParams)
    ) {
      fail(where, '"oauth.extraAuthorizeParams" must be an object of param → value');
    }
    const entries = Object.entries(o.extraAuthorizeParams as Record<string, unknown>);
    if (entries.length > MAX_OAUTH_EXTRA_PARAMS) {
      fail(where, `"oauth.extraAuthorizeParams" has ${entries.length} entries (max ${MAX_OAUTH_EXTRA_PARAMS})`);
    }
    extraAuthorizeParams = {};
    for (const [k, v] of entries) {
      if (RESERVED_OAUTH_PARAMS.has(k)) fail(where, `"oauth.extraAuthorizeParams" key "${k}" is reserved`);
      if (
        !k ||
        k.length > MAX_OAUTH_PARAM_LENGTH ||
        typeof v !== "string" ||
        v.length > MAX_OAUTH_PARAM_LENGTH ||
        /[\x00-\x1f\x7f]/.test(k) ||
        /[\x00-\x1f\x7f]/.test(v)
      ) {
        fail(where, '"oauth.extraAuthorizeParams" entries must be short, control-free strings');
      }
      extraAuthorizeParams[k] = v;
    }
  }

  if (o.pkce !== undefined && typeof o.pkce !== "boolean") fail(where, '"oauth.pkce" must be a boolean');

  const secretRef = (field: string, v: unknown): string => {
    if (typeof v !== "string" || !SECRET_REF_RE.test(v)) {
      fail(where, `"oauth.${field}" must be a non-empty string with no whitespace`);
    }
    return v as string;
  };
  if (o.tokenSecretRef !== undefined || o.tokenResponsePath !== undefined) {
    fail(
      where,
      '"oauth.tokenSecretRef"/"oauth.tokenResponsePath" are retired: obtained tokens live in the sealed credential store, not org secrets',
    );
  }

  let metadata: OauthMetadataSpec | undefined;
  if (o.metadata !== undefined) {
    if (typeof o.metadata !== "object" || o.metadata === null) fail(where, '"oauth.metadata" must be an object');
    const m = o.metadata as Record<string, unknown>;
    metadata = {};
    if (m.fromTokenResponse !== undefined) {
      metadata.fromTokenResponse = parseMetadataMap(where, "oauth.metadata.fromTokenResponse", m.fromTokenResponse);
    }
    if (m.probe !== undefined) {
      metadata.probe = parseMetadataProbe(where, "oauth.metadata.probe", m.probe, hosts);
    }
    if (metadata.fromTokenResponse === undefined && metadata.probe === undefined) {
      fail(where, '"oauth.metadata" must declare fromTokenResponse and/or probe');
    }
  }

  let signingSecretHint: string | undefined;
  if (o.signingSecretHint !== undefined) {
    if (o.signingSecretRef === undefined) {
      fail(where, '"oauth.signingSecretHint" needs "oauth.signingSecretRef"');
    }
    if (
      typeof o.signingSecretHint !== "string" ||
      !o.signingSecretHint.trim() ||
      o.signingSecretHint.length > MAX_DISPLAY_BLURB ||
      /[\x00-\x1f\x7f]/.test(o.signingSecretHint)
    ) {
      fail(where, `"oauth.signingSecretHint" must be a control-free string of at most ${MAX_DISPLAY_BLURB} characters`);
    }
    signingSecretHint = o.signingSecretHint;
  }

  return {
    grant,
    ...(authorizeUrl !== undefined ? { authorizeUrl } : {}),
    ...(acquisitionHosts !== undefined ? { acquisitionHosts } : {}),
    tokenUrl,
    ...(tokenRequestBody !== undefined ? { tokenRequestBody } : {}),
    scopes,
    ...(scopeDelimiter !== undefined ? { scopeDelimiter } : {}),
    ...(extraAuthorizeParams !== undefined ? { extraAuthorizeParams } : {}),
    ...(o.pkce !== undefined ? { pkce: o.pkce as boolean } : {}),
    clientIdRef: secretRef("clientIdRef", o.clientIdRef),
    clientSecretRef: secretRef("clientSecretRef", o.clientSecretRef),
    ...(o.signingSecretRef !== undefined
      ? { signingSecretRef: secretRef("signingSecretRef", o.signingSecretRef) }
      : {}),
    ...(signingSecretHint !== undefined ? { signingSecretHint } : {}),
    ...(serviceAccount
      ? { serviceAccountKeyRef: secretRef("serviceAccountKeyRef", o.serviceAccountKeyRef) }
      : {}),
    ...(metadata !== undefined ? { metadata } : {}),
  };
}

const MAX_WEBHOOK_EVENTS = 200;
const MAX_WEBHOOK_ALIASES = 200;
const MAX_WEBHOOK_EVENT_KEY_LENGTH = 160;
const MAX_WEBHOOK_PATH_LENGTH = 512;
const MAX_WEBHOOK_ALIAS_LENGTH = 160;
const WEBHOOK_EVENT_KEY_RE = /^[a-z0-9_-]+(?:\.[a-z0-9_-]+)*$/;
const WEBHOOK_ALIAS_RE = /^[a-z_][a-z0-9_]*(?:\.[a-z_][a-z0-9_]*)*$/;
const WEBHOOK_PATH_RE = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/;
const UNSAFE_OBJECT_PATH_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);
const WEBHOOK_SCHEMES: ReadonlySet<WebhookVerificationScheme> = new Set([
  "github_hmac_sha256",
  "slack_v0",
  "generic_hmac_sha256",
]);
const INGRESS_SCHEMES: ReadonlySet<WebhookIngressSpec["scheme"]> = new Set([
  "github_hmac_sha256",
  "slack_v0",
  "linear_hmac_sha256",
  "svix_hmac_sha256",
]);
const MAX_EVENT_DESCRIPTION_LENGTH = 300;
const FIELD_SCHEMA_MAX_DEPTH = 8;
const FIELD_SCHEMA_MAX_PROPERTIES = 250;
const FIELD_SCHEMA_ENUM_MAX = 40;
const FIELD_SCHEMA_SEGMENT_RE = /^[A-Za-z0-9_-]+$/;
const MAX_ACTIONS = 40;
const ACTION_ID_RE = /^[a-z][a-z0-9_]*$/;
const ACTION_PLACEHOLDER_RE = /\{input\.([A-Za-z0-9_-]+)\}/g;

/** Parse one bounded FieldSchema node. `budget` counts object properties
 * across the whole tree so one event/action cannot smuggle a huge schema. */
export function parseFieldSchema(
  where: string,
  raw: unknown,
  depth = 1,
  budget = { properties: 0 },
): FieldSchema {
  if (depth > FIELD_SCHEMA_MAX_DEPTH) fail(where, `schema deeper than ${FIELD_SCHEMA_MAX_DEPTH}`);
  if (typeof raw !== "object" || raw === null) fail(where, "schema node must be an object");
  const o = raw as Record<string, unknown>;
  switch (o.type) {
    case "object": {
      if (typeof o.properties !== "object" || o.properties === null || Array.isArray(o.properties)) {
        fail(where, '"properties" must be an object');
      }
      const properties: Record<string, FieldSchema> = {};
      for (const [name, child] of Object.entries(o.properties as Record<string, unknown>)) {
        if (!FIELD_SCHEMA_SEGMENT_RE.test(name) || UNSAFE_OBJECT_PATH_SEGMENTS.has(name)) {
          fail(where, `invalid property name ${JSON.stringify(name)}`);
        }
        budget.properties += 1;
        if (budget.properties > FIELD_SCHEMA_MAX_PROPERTIES) {
          fail(where, `schema has more than ${FIELD_SCHEMA_MAX_PROPERTIES} properties`);
        }
        properties[name] = parseFieldSchema(`${where}.${name}`, child, depth + 1, budget);
      }
      let required: string[] | undefined;
      if (o.required !== undefined) {
        if (
          !Array.isArray(o.required) ||
          o.required.some((r) => typeof r !== "string" || !(r in properties))
        ) {
          fail(where, '"required" must list declared property names');
        }
        required = o.required as string[];
      }
      return { type: "object", properties, ...(required ? { required } : {}) };
    }
    case "array": {
      const items =
        o.items !== undefined
          ? parseFieldSchema(`${where}[]`, o.items, depth + 1, budget)
          : undefined;
      return { type: "array", ...(items ? { items } : {}) };
    }
    case "string": {
      let values: string[] | undefined;
      if (o.enum !== undefined) {
        if (
          !Array.isArray(o.enum) ||
          o.enum.length === 0 ||
          o.enum.length > FIELD_SCHEMA_ENUM_MAX ||
          o.enum.some((v) => typeof v !== "string")
        ) {
          fail(where, `"enum" must be 1..${FIELD_SCHEMA_ENUM_MAX} strings`);
        }
        values = o.enum as string[];
      }
      if (o.format !== undefined && o.format !== "date-time" && o.format !== "uri") {
        fail(where, '"format" must be "date-time" or "uri"');
      }
      return {
        type: "string",
        ...(values ? { enum: values } : {}),
        ...(o.format !== undefined ? { format: o.format as "date-time" | "uri" } : {}),
      };
    }
    case "number":
    case "integer":
    case "boolean":
      return { type: o.type };
    default:
      fail(where, `unknown schema type ${JSON.stringify(o.type)}`);
  }
}

/** Parse the optional connector webhook facet at the same allowlist boundary as
 * every other connector field. The result is bounded and declarative only. */
export const MAX_HANDLE_TEMPLATES = 4;
export const MAX_HANDLE_PARTS = 8;
const HANDLE_LIT_MAX = 64;

/** Shared parser for `handleCandidates` (events) and `handles` (actions).
 * `checkPath` returns an error message or null; events check payload-path
 * shape, actions additionally pin the `input.`/`output.` scope. */
export function parseHandleTemplates(
  where: string,
  raw: unknown,
  checkPath: (path: string) => string | null,
): HandleTemplateSpec[] {
  if (!Array.isArray(raw)) fail(where, "must be an array");
  if (raw.length === 0) fail(where, "must not be empty when present");
  if (raw.length > MAX_HANDLE_TEMPLATES) {
    fail(where, `has ${raw.length} templates (max ${MAX_HANDLE_TEMPLATES})`);
  }
  return raw.map((rawTemplate, i): HandleTemplateSpec => {
    const templateWhere = `${where}[${i}]`;
    if (typeof rawTemplate !== "object" || rawTemplate === null) {
      fail(templateWhere, "must be an object");
    }
    const t = rawTemplate as Record<string, unknown>;
    if (!Array.isArray(t.parts)) fail(templateWhere, '"parts" must be an array');
    if (t.parts.length < 2 || t.parts.length > MAX_HANDLE_PARTS) {
      fail(templateWhere, `"parts" must have 2..${MAX_HANDLE_PARTS} entries`);
    }
    let paths = 0;
    const parts = t.parts.map((rawPart, j): HandleTemplatePart => {
      const partWhere = `${templateWhere}.parts[${j}]`;
      if (typeof rawPart !== "object" || rawPart === null) fail(partWhere, "must be an object");
      const part = rawPart as Record<string, unknown>;
      const keys = Object.keys(part);
      if (keys.length !== 1 || (keys[0] !== "lit" && keys[0] !== "path")) {
        fail(partWhere, 'must be exactly {"lit": …} or {"path": …}');
      }
      if (keys[0] === "lit") {
        if (typeof part.lit !== "string" || part.lit.length === 0 || part.lit.length > HANDLE_LIT_MAX) {
          fail(partWhere, `"lit" must be a non-empty string of at most ${HANDLE_LIT_MAX} characters`);
        }
        return { lit: part.lit };
      }
      if (typeof part.path !== "string") fail(partWhere, '"path" must be a string');
      const pathError = checkPath(part.path);
      if (pathError) fail(partWhere, pathError);
      paths += 1;
      return { path: part.path };
    });
    if (!("lit" in parts[0]!)) {
      fail(templateWhere, "the first part must be a literal namespace prefix");
    }
    if (paths === 0) {
      fail(templateWhere, "at least one part must be a path (a pure-literal handle is one shared identifier for every event)");
    }
    return { parts };
  });
}

function checkPayloadPath(path: string): string | null {
  if (
    path.length > MAX_WEBHOOK_PATH_LENGTH ||
    !WEBHOOK_PATH_RE.test(path) ||
    path.split(".").some((segment) => UNSAFE_OBJECT_PATH_SEGMENTS.has(segment))
  ) {
    return '"path" must be a dot-delimited payload path';
  }
  return null;
}

export function parseWebhookFacet(where: string, raw: unknown): WebhookFacet {
  if (typeof raw !== "object" || raw === null) fail(where, '"webhook" must be an object');
  const o = raw as Record<string, unknown>;
  if (
    typeof o.verificationScheme !== "string" ||
    !WEBHOOK_SCHEMES.has(o.verificationScheme as WebhookVerificationScheme)
  ) {
    fail(
      where,
      '"webhook.verificationScheme" must be "github_hmac_sha256", "slack_v0", or "generic_hmac_sha256"',
    );
  }

  if (!Array.isArray(o.events)) fail(where, '"webhook.events" must be an array');
  if (o.events.length > MAX_WEBHOOK_EVENTS) {
    fail(where, `"webhook.events" has ${o.events.length} entries (max ${MAX_WEBHOOK_EVENTS})`);
  }
  const eventKeys = new Set<string>();
  const events = o.events.map((rawEvent, i): WebhookEventSpec => {
    const eventWhere = `${where} webhook.events[${i}]`;
    if (typeof rawEvent !== "object" || rawEvent === null) fail(eventWhere, "must be an object");
    const event = rawEvent as Record<string, unknown>;
    if (
      typeof event.key !== "string" ||
      event.key.length > MAX_WEBHOOK_EVENT_KEY_LENGTH ||
      !WEBHOOK_EVENT_KEY_RE.test(event.key)
    ) {
      fail(eventWhere, '"key" must be a lowercase dot-delimited identifier');
    }
    if (eventKeys.has(event.key)) fail(eventWhere, `duplicate event key "${event.key}"`);
    eventKeys.add(event.key);
    if (typeof event.label !== "string" || !event.label.trim() || event.label.length > 120) {
      fail(eventWhere, '"label" must be a non-empty string of at most 120 characters');
    }
    if (
      event.description !== undefined &&
      (typeof event.description !== "string" ||
        event.description.length > MAX_EVENT_DESCRIPTION_LENGTH)
    ) {
      fail(eventWhere, `"description" must be a string of at most ${MAX_EVENT_DESCRIPTION_LENGTH} characters`);
    }
    if (event.hidden !== undefined && event.hidden !== true) {
      fail(eventWhere, '"hidden" must be true when present');
    }
    const schema =
      event.schema !== undefined ? parseFieldSchema(`${eventWhere}.schema`, event.schema) : undefined;
    const handleCandidates =
      event.handleCandidates !== undefined
        ? parseHandleTemplates(`${eventWhere}.handleCandidates`, event.handleCandidates, checkPayloadPath)
        : undefined;
    return {
      key: event.key,
      label: event.label,
      ...(event.description !== undefined ? { description: event.description } : {}),
      ...(schema !== undefined ? { schema } : {}),
      ...(event.hidden === true ? { hidden: true as const } : {}),
      ...(handleCandidates !== undefined ? { handleCandidates } : {}),
    };
  });

  if (!Array.isArray(o.aliases)) fail(where, '"webhook.aliases" must be an array');
  if (o.aliases.length > MAX_WEBHOOK_ALIASES) {
    fail(where, `"webhook.aliases" has ${o.aliases.length} entries (max ${MAX_WEBHOOK_ALIASES})`);
  }
  const aliasNames = new Set<string>();
  const aliases = o.aliases.map((rawAlias, i): WebhookAliasSpec => {
    const aliasWhere = `${where} webhook.aliases[${i}]`;
    if (typeof rawAlias !== "object" || rawAlias === null) fail(aliasWhere, "must be an object");
    const alias = rawAlias as Record<string, unknown>;
    if (
      typeof alias.path !== "string" ||
      alias.path.length > MAX_WEBHOOK_PATH_LENGTH ||
      !WEBHOOK_PATH_RE.test(alias.path) ||
      alias.path.split(".").some((segment) => UNSAFE_OBJECT_PATH_SEGMENTS.has(segment))
    ) {
      fail(aliasWhere, '"path" must be a dot-delimited payload path');
    }
    if (
      typeof alias.alias !== "string" ||
      alias.alias.length > MAX_WEBHOOK_ALIAS_LENGTH ||
      !WEBHOOK_ALIAS_RE.test(alias.alias) ||
      alias.alias === "raw" ||
      alias.alias.startsWith("raw.") ||
      alias.alias.split(".").some((segment) => UNSAFE_OBJECT_PATH_SEGMENTS.has(segment))
    ) {
      fail(aliasWhere, '"alias" must be a lowercase dot-delimited name outside event.raw');
    }
    if (aliasNames.has(alias.alias)) fail(aliasWhere, `duplicate alias "${alias.alias}"`);
    for (const existing of aliasNames) {
      if (existing.startsWith(`${alias.alias}.`) || alias.alias.startsWith(`${existing}.`)) {
        fail(aliasWhere, `alias "${alias.alias}" conflicts with "${existing}"`);
      }
    }
    aliasNames.add(alias.alias);
    return { path: alias.path, alias: alias.alias };
  });

  let ingress: WebhookIngressSpec | undefined;
  if (o.ingress !== undefined) {
    if (typeof o.ingress !== "object" || o.ingress === null) {
      fail(where, '"webhook.ingress" must be an object');
    }
    const i = o.ingress as Record<string, unknown>;
    if (
      typeof i.scheme !== "string" ||
      !INGRESS_SCHEMES.has(i.scheme as WebhookIngressSpec["scheme"])
    ) {
      fail(
        where,
        '"webhook.ingress.scheme" must be "github_hmac_sha256", "slack_v0", "linear_hmac_sha256", or "svix_hmac_sha256"',
      );
    }
    if (typeof i.secretRef !== "string" || !/^\S+$/.test(i.secretRef)) {
      fail(where, '"webhook.ingress.secretRef" must be a non-empty org-secret name');
    }
    ingress = { scheme: i.scheme as WebhookIngressSpec["scheme"], secretRef: i.secretRef };
  }

  let scope: WebhookScopeSpec | undefined;
  if (o.scope !== undefined) {
    if (typeof o.scope !== "object" || o.scope === null) fail(where, '"webhook.scope" must be an object');
    const s = o.scope as Record<string, unknown>;
    if (typeof s.key !== "string" || !/^[a-z][a-z0-9_]*$/.test(s.key) || s.key.length > 40) {
      fail(where, '"webhook.scope.key" must be a short lowercase identifier');
    }
    if (typeof s.label !== "string" || !s.label.trim() || s.label.length > 120) {
      fail(where, '"webhook.scope.label" must be a non-empty string of at most 120 characters');
    }
    if (
      typeof s.path !== "string" ||
      s.path.length > MAX_WEBHOOK_PATH_LENGTH ||
      !WEBHOOK_PATH_RE.test(s.path) ||
      s.path.split(".").some((segment) => UNSAFE_OBJECT_PATH_SEGMENTS.has(segment))
    ) {
      fail(where, '"webhook.scope.path" must be a dot-delimited payload path');
    }
    scope = { key: s.key, label: s.label, path: s.path };
  }

  return {
    verificationScheme: o.verificationScheme as WebhookVerificationScheme,
    events,
    aliases,
    ...(ingress !== undefined ? { ingress } : {}),
    ...(scope !== undefined ? { scope } : {}),
  };
}

/** Parse the optional connector actions facet (ADR 0119 D5). Only built-in
 * seed connectors may declare actions: the executor runs with the org
 * credential, so a DB-authored connector must never smuggle one in. */
export function parseActionsFacet(
  where: string,
  raw: unknown,
  context: { graphqlEndpoint?: string; builtin: boolean },
): ActionSpec[] {
  if (!context.builtin) fail(where, '"actions" is not allowed on custom connectors');
  if (!Array.isArray(raw)) fail(where, '"actions" must be an array');
  if (raw.length > MAX_ACTIONS) fail(where, `"actions" has ${raw.length} entries (max ${MAX_ACTIONS})`);
  const ids = new Set<string>();
  return raw.map((rawAction, i): ActionSpec => {
    const actionWhere = `${where} actions[${i}]`;
    if (typeof rawAction !== "object" || rawAction === null) fail(actionWhere, "must be an object");
    const a = rawAction as Record<string, unknown>;
    if (typeof a.id !== "string" || !ACTION_ID_RE.test(a.id) || a.id.length > 64) {
      fail(actionWhere, '"id" must be a lowercase identifier');
    }
    if (ids.has(a.id)) fail(actionWhere, `duplicate action id "${a.id}"`);
    ids.add(a.id);
    if (typeof a.label !== "string" || !a.label.trim() || a.label.length > 120) {
      fail(actionWhere, '"label" must be a non-empty string of at most 120 characters');
    }
    if (
      a.description !== undefined &&
      (typeof a.description !== "string" || a.description.length > MAX_EVENT_DESCRIPTION_LENGTH)
    ) {
      fail(actionWhere, '"description" too long');
    }
    const inputSchema = parseFieldSchema(`${actionWhere}.inputSchema`, a.inputSchema);
    if (inputSchema.type !== "object") fail(actionWhere, '"inputSchema" must have an object root');

    const execute = parseActionExecution(actionWhere, a.execute, inputSchema, context);

    let output: Record<string, string> | undefined;
    if (a.output !== undefined) {
      if (typeof a.output !== "object" || a.output === null || Array.isArray(a.output)) {
        fail(actionWhere, '"output" must be an object');
      }
      output = {};
      for (const [field, path] of Object.entries(a.output as Record<string, unknown>)) {
        if (!FIELD_SCHEMA_SEGMENT_RE.test(field)) fail(actionWhere, `invalid output field "${field}"`);
        if (
          typeof path !== "string" ||
          !WEBHOOK_PATH_RE.test(path) ||
          path.split(".").some((segment) => UNSAFE_OBJECT_PATH_SEGMENTS.has(segment))
        ) {
          fail(actionWhere, `"output.${field}" must be a dot-delimited response path`);
        }
        output[field] = path;
      }
    }

    const idempotency = parseActionIdempotency(actionWhere, a.idempotency);

    let successStatus: number[] | undefined;
    if (a.successStatus !== undefined) {
      if (
        !Array.isArray(a.successStatus) ||
        a.successStatus.length === 0 ||
        a.successStatus.some((s) => typeof s !== "number" || !Number.isInteger(s) || s < 200 || s > 299)
      ) {
        fail(actionWhere, '"successStatus" must list 2xx integers');
      }
      successStatus = a.successStatus as number[];
    }

    let handles: HandleTemplateSpec[] | undefined;
    if (a.handles !== undefined) {
      const inputFields = new Set(Object.keys(inputSchema.properties));
      const outputFields = new Set(Object.keys(output ?? {}));
      handles = parseHandleTemplates(`${actionWhere}.handles`, a.handles, (path) => {
        const [scope, field, ...rest] = path.split(".");
        if (rest.length > 0 || field === undefined) {
          return '"path" must be "input.<field>" or "output.<field>"';
        }
        if (scope === "input") {
          return inputFields.has(field) ? null : `"input.${field}" is not an inputSchema property`;
        }
        if (scope === "output") {
          return outputFields.has(field) ? null : `"output.${field}" is not a declared output field`;
        }
        return '"path" must be "input.<field>" or "output.<field>"';
      });
    }

    return {
      id: a.id,
      label: a.label,
      ...(a.description !== undefined ? { description: a.description as string } : {}),
      inputSchema,
      execute,
      ...(output !== undefined ? { output } : {}),
      idempotency,
      ...(successStatus !== undefined ? { successStatus } : {}),
      ...(handles !== undefined ? { handles } : {}),
    };
  });
}

function parseActionExecution(
  where: string,
  raw: unknown,
  inputSchema: Extract<FieldSchema, { type: "object" }>,
  context: { graphqlEndpoint?: string },
): ActionExecution {
  if (typeof raw !== "object" || raw === null) fail(where, '"execute" must be an object');
  const e = raw as Record<string, unknown>;
  switch (e.kind) {
    case "http": {
      if (
        e.method !== "GET" && e.method !== "POST" && e.method !== "PATCH" &&
        e.method !== "PUT" && e.method !== "DELETE"
      ) {
        fail(where, '"execute.method" must be GET/POST/PATCH/PUT/DELETE');
      }
      if (typeof e.pathTemplate !== "string" || !e.pathTemplate.startsWith("/")) {
        fail(where, '"execute.pathTemplate" must start with "/"');
      }
      if (
        e.pathTemplate.includes("..") ||
        /\s/.test(e.pathTemplate) ||
        [...e.pathTemplate].some((ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f)
      ) {
        fail(where, '"execute.pathTemplate" must not contain "..", whitespace, or control characters');
      }
      const assertPlaceholders = (text: string, field: string): void => {
        for (const match of text.matchAll(ACTION_PLACEHOLDER_RE)) {
          const property = inputSchema.properties[match[1]!];
          if (!property) fail(where, `"${field}" references undeclared input "${match[1]}"`);
          if (field.startsWith("execute.pathTemplate") &&
              property.type !== "string" && property.type !== "number" && property.type !== "integer") {
            fail(where, `"${field}" placeholder "${match[1]}" must be string/number/integer`);
          }
        }
      };
      assertPlaceholders(e.pathTemplate, "execute.pathTemplate");
      let bodyTemplate: Record<string, unknown> | undefined;
      if (e.bodyTemplate !== undefined) {
        if (typeof e.bodyTemplate !== "object" || e.bodyTemplate === null || Array.isArray(e.bodyTemplate)) {
          fail(where, '"execute.bodyTemplate" must be an object');
        }
        const walk = (node: unknown): void => {
          if (typeof node === "string") assertPlaceholders(node, "execute.bodyTemplate");
          else if (Array.isArray(node)) node.forEach(walk);
          else if (typeof node === "object" && node !== null) Object.values(node).forEach(walk);
        };
        walk(e.bodyTemplate);
        bodyTemplate = e.bodyTemplate as Record<string, unknown>;
      }
      return {
        kind: "http",
        method: e.method,
        pathTemplate: e.pathTemplate,
        ...(bodyTemplate !== undefined ? { bodyTemplate } : {}),
      };
    }
    case "graphql": {
      if (context.graphqlEndpoint === undefined) {
        fail(where, 'graphql actions require the connector to declare "graphqlEndpoint"');
      }
      if (typeof e.document !== "string" || !e.document.trim() || e.document.length > 4096) {
        fail(where, '"execute.document" must be a non-empty GraphQL document (max 4096 chars)');
      }
      return { kind: "graphql", document: e.document };
    }
    case "builtin": {
      if (typeof e.id !== "string" || !BUILTIN_ACTION_IDS.has(e.id)) {
        fail(where, `"execute.id" must be one of the registered builtin actions`);
      }
      return { kind: "builtin", id: e.id };
    }
    default:
      fail(where, '"execute.kind" must be "http", "graphql", or "builtin"');
  }
}

function parseActionIdempotency(where: string, raw: unknown): ActionIdempotency {
  if (typeof raw !== "object" || raw === null) fail(where, '"idempotency" must be an object');
  const i = raw as Record<string, unknown>;
  switch (i.kind) {
    case "natural":
    case "client_id":
    case "none":
      return { kind: i.kind };
    case "marker_comment": {
      if (
        i.markerTemplate !== undefined &&
        (typeof i.markerTemplate !== "string" || i.markerTemplate.length > 200)
      ) {
        fail(where, '"idempotency.markerTemplate" must be a short string');
      }
      return {
        kind: "marker_comment",
        ...(i.markerTemplate !== undefined ? { markerTemplate: i.markerTemplate as string } : {}),
      };
    }
    default:
      fail(where, '"idempotency.kind" must be natural/marker_comment/client_id/none');
  }
}

/** Parse `credential.injects`. The caller checks the `secretRef` rule of its
 * credential source. */
/** {@link tokenHostSetting}, or undefined for a token URL that the template check rejects later. */
function safeTokenHostSetting(spec: FederatedSpec): string | undefined {
  try {
    return tokenHostSetting(spec);
  } catch {
    return undefined;
  }
}

/** The request headers a connector's inject entries give `token` on `host`. */
export function renderInjectHeaders(
  injects: readonly InjectHeader[],
  host: string,
  token: string,
): Record<string, string> {
  return Object.fromEntries(
    injects
      .filter((inj) => inj.hosts === undefined || inj.hosts.includes(host))
      // The proxy replaces every placeholder. A callback keeps `$` in a token literal.
      .map((inj) => [inj.header, (inj.template ?? "{}").replaceAll("{}", () => token)]),
  );
}

function parseInjectHeaders(where: string, rawInjects: unknown): InjectHeader[] {
  if (!Array.isArray(rawInjects) || rawInjects.length === 0) {
    fail(where, '"credential.injects" must be a non-empty array of {header, secretRef, template?}');
  }
  if (rawInjects.length > MAX_INJECTS) fail(where, `"credential.injects" has ${rawInjects.length} entries (max ${MAX_INJECTS})`);
  return rawInjects.map((raw, i): InjectHeader => {
    const iw = `${where} credential.injects[${i}]`;
    if (typeof raw !== "object" || raw === null) fail(iw, "must be an object");
    const inj = raw as Record<string, unknown>;
    if (typeof inj.header !== "string" || !inj.header) fail(iw, '"header" must be a non-empty string');
    if (!HEADER_NAME_RE.test(inj.header)) fail(iw, `"header" "${inj.header}" is not a valid HTTP header name`);
    // Optional here; the oauth/static cross-check runs after the oauth
    // facet parses (an oauth-facet connector must NOT carry one).
    if (inj.secretRef !== undefined) {
      if (typeof inj.secretRef !== "string" || !inj.secretRef) fail(iw, '"secretRef" must be a non-empty string');
      if (/\s/.test(inj.secretRef)) fail(iw, '"secretRef" must not contain whitespace');
    }
    if (inj.template !== undefined) {
      if (typeof inj.template !== "string") fail(iw, '"template" must be a string');
      if (/[\r\n]/.test(inj.template)) fail(iw, '"template" must not contain newlines');
      if (!inj.template.includes("{}")) fail(iw, '"template" must contain the "{}" value placeholder');
    }
    let injectHosts: string[] | undefined;
    if (inj.hosts !== undefined) {
      injectHosts = asStringArray(iw, "hosts", inj.hosts);
      if (injectHosts.length === 0) fail(iw, '"hosts" must not be empty when present');
      for (const host of injectHosts) {
        assertHost(iw, host);
      }
    }
    return {
      header: inj.header,
      ...(typeof inj.secretRef === "string" ? { secretRef: inj.secretRef } : {}),
      ...(typeof inj.template === "string" ? { template: inj.template } : {}),
      ...(injectHosts ? { hosts: injectHosts } : {}),
    };
  });
}

/** Validate + narrow one raw connector object. Throws Error on any malformation. */
export function parseConnector(
  raw: unknown,
  where: string,
  opts: { builtin?: boolean } = {},
): Connector {
  if (typeof raw !== "object" || raw === null) fail(where, "must be a JSON object");
  const o = raw as Record<string, unknown>;

  if (typeof o.provider !== "string" || !o.provider) fail(where, '"provider" must be a non-empty string');
  if (!PROVIDER_RE.test(o.provider)) fail(where, `"provider" "${o.provider}" must be a lowercase identifier ([a-z0-9][a-z0-9_-]*)`);
  if (o.protocol !== "http") fail(where, `"protocol" must be "http" (got ${JSON.stringify(o.protocol)}); GraphQL rides http via a "{operation, field}" match; grpc is not yet implemented`);

  const cred = o.credential as Record<string, unknown> | undefined;
  if (typeof cred !== "object" || cred === null) fail(where, '"credential" must be an object');
  let credential: Credential;
  const mcp = facetSchema.optional().parse(o.mcp);
  if (cred.source === "none") {
    if (Object.keys(cred).length !== 1 || o.oauth !== undefined || o.userCredential !== undefined || o.secrets !== undefined) fail(where, "No-auth connectors cannot specify credentials");
    credential = {source:"none"};
  } else if (cred.source === "inject") {
    credential = { source: "inject", injects: parseInjectHeaders(where, cred.injects) };
  } else if (cred.source === "federated") {
    const injects = parseInjectHeaders(where, cred.injects);
    for (const [i, inj] of injects.entries()) {
      if (inj.secretRef !== undefined) {
        fail(`${where} credential.injects[${i}]`, 'a "federated" connector stores no secret: remove "secretRef"');
      }
    }
    let federated: FederatedSpec;
    try {
      federated = parseFederatedSpec(cred.federated);
    } catch (e) {
      fail(where, `"credential.federated" ${(e as Error).message}`);
    }
    credential = { source: "federated", federated, injects };
  } else if (cred.source === "mint") {
    const mint = cred.mint as Record<string, unknown> | undefined;
    if (typeof mint !== "object" || mint === null) fail(where, '"credential.mint" must be an object');
    if (typeof mint.kind !== "string" || !mint.kind) fail(where, '"credential.mint.kind" must be a non-empty string');
    if (/\s/.test(mint.kind)) fail(where, '"credential.mint.kind" must not contain whitespace');
    credential = { source: "mint", mint: { kind: mint.kind } };
  } else {
    fail(where, `"credential.source" must be "inject", "mint", "none", or "federated" (got ${JSON.stringify(cred.source)})`);
  }

  const settings = o.settings !== undefined ? parseSettings(where, o.settings) : undefined;
  // A connector reached on administrator-chosen hosts (a `host` or `hosts`
  // setting) may declare no static hosts — its reach comes from
  // {@link effectiveHosts}. Every other connector needs at least one.
  const tokenHost = credential.source === "federated" ? safeTokenHostSetting(credential.federated) : undefined;
  const hostSetting =
    settings?.some((setting) => setting.kind !== "string" && setting.name !== tokenHost) === true;
  const hosts =
    (hostSetting || (credential.source === "none" && mcp?.transport === "stdio")) && Array.isArray(o.hosts) && o.hosts.length === 0
      ? []
      : asStringArray(where, "hosts", o.hosts);
  if (hosts.length > MAX_HOSTS) fail(where, `"hosts" has ${hosts.length} entries (max ${MAX_HOSTS})`);
  for (const h of hosts) assertHost(where, h);
  if ("injects" in credential) {
    for (const [index, inj] of credential.injects.entries()) {
      for (const host of inj.hosts ?? []) {
        if (!hosts.includes(host)) {
          fail(
            `${where} credential.injects[${index}]`,
            `"hosts" entry "${host}" must also appear in the connector's top-level hosts`,
          );
        }
      }
    }
  }
  if (credential.source === "federated") {
    try {
      checkFederatedTemplates(credential.federated, settings ?? [], hosts);
    } catch (e) {
      fail(where, `"credential.federated" ${(e as Error).message}`);
    }
  }

  if (!Array.isArray(o.operations)) fail(where, '"operations" must be an array');
  if (o.operations.length > MAX_OPERATIONS) fail(where, `"operations" has ${o.operations.length} entries (max ${MAX_OPERATIONS})`);
  const operations: Operation[] = o.operations.map((rawOp, i): Operation => {
    const opWhere = `${where} operations[${i}]`;
    if (typeof rawOp !== "object" || rawOp === null) fail(opWhere, "must be an object");
    const op = rawOp as Record<string, unknown>;
    const grants = asStringArray(opWhere, "grants", op.grants);
    if (grants.length > MAX_GRANTS) fail(opWhere, `"grants" has ${grants.length} entries (max ${MAX_GRANTS})`);
    let match: HttpMatch | GraphqlMatch | McpToolMatch | undefined;
    if (op.match !== undefined) {
      if (typeof op.match !== "object" || op.match === null) fail(opWhere, '"match" must be an object');
      const m = op.match as Record<string, unknown>;
      // ADR 0059: a match is EITHER an HTTP match (method/path) OR a GraphQL match
      // (operation/field). Discriminate by which keys are present; reject a mix.
      const isGraphql = m.operation !== undefined || m.field !== undefined;
      const isHttp = m.method !== undefined || m.path !== undefined;
      if (isGraphql && isHttp) {
        fail(opWhere, '"match" must be an HTTP match (method/path) OR a GraphQL match (operation/field), not both');
      }
      if ("mcpTool" in m || "access" in m) {
        match = toolSchema.parse(m);
      } else if (isGraphql) {
        if (m.operation !== "query" && m.operation !== "mutation" && m.operation !== "subscription") {
          fail(opWhere, '"match.operation" must be "query", "mutation", or "subscription"');
        }
        if (typeof m.field !== "string" || !GRAPHQL_FIELD_RE.test(m.field)) {
          fail(opWhere, '"match.field" must be a GraphQL field name ([A-Za-z_][A-Za-z0-9_]*)');
        }
        match = { operation: m.operation, field: m.field };
      } else {
        if (m.method !== undefined && typeof m.method !== "string") fail(opWhere, '"match.method" must be a string');
        if (m.path !== undefined && typeof m.path !== "string") fail(opWhere, '"match.path" must be a string');
        match = { ...(typeof m.method === "string" ? { method: m.method } : {}), ...(typeof m.path === "string" ? { path: m.path } : {}) };
      }
    }
    let asset: AssetSpec | undefined;
    if (op.asset !== undefined) {
      if (typeof op.asset !== "object" || op.asset === null) fail(opWhere, '"asset" must be an object');
      const a = op.asset as Record<string, unknown>;
      if (typeof a.kind !== "string" || !a.kind) fail(opWhere, '"asset.kind" must be a non-empty string');
      if (a.surface !== "action" && a.surface !== "asset") fail(opWhere, '"asset.surface" must be "action" or "asset"');
      let urlFallback: AssetUrlFallback | undefined;
      if (a.urlFallback !== undefined) {
        if (typeof a.urlFallback !== "object" || a.urlFallback === null) {
          fail(opWhere, '"asset.urlFallback" must be an object');
        }
        const u = a.urlFallback as Record<string, unknown>;
        if (typeof u.pattern !== "string" || !u.pattern) {
          fail(opWhere, '"asset.urlFallback.pattern" must be a non-empty string');
        }
        if (typeof u.fields !== "object" || u.fields === null || Array.isArray(u.fields)) {
          fail(opWhere, '"asset.urlFallback.fields" must be an object of field → template');
        }
        // Developer-error guard: a field template may reference only captures the
        // pattern declares (a typo here would silently derive nothing at runtime —
        // the proxy's URL fallback is deliberately fail-soft).
        const captureNames = (t: string) =>
          [...t.matchAll(/\{([A-Za-z0-9_]+)(?::int)?\}/g)].map((m) => m[1] ?? "");
        const declared = new Set(captureNames(u.pattern));
        for (const [field, template] of Object.entries(u.fields as Record<string, unknown>)) {
          if (typeof template !== "string" || !template) {
            fail(opWhere, `"asset.urlFallback.fields.${field}" must be a non-empty string`);
          }
          for (const name of captureNames(template)) {
            if (!declared.has(name)) {
              fail(opWhere, `"asset.urlFallback.fields.${field}" references {${name}}, which the pattern does not capture`);
            }
          }
        }
        urlFallback = { pattern: u.pattern, fields: u.fields as Record<string, string> };
      }
      if (a.data !== undefined) {
        if (typeof a.data !== "object" || a.data === null || Array.isArray(a.data)) {
          fail(opWhere, '"asset.data" must be an object of field → extractor path(s)');
        }
        for (const [field, v] of Object.entries(a.data as Record<string, unknown>)) {
          const chain = Array.isArray(v) ? v : [v];
          if (chain.length === 0 || !chain.every((p) => typeof p === "string" && p)) {
            fail(opWhere, `"asset.data.${field}" must be a non-empty extractor path or a non-empty array of them`);
          }
        }
      }
      asset = {
        kind: a.kind,
        surface: a.surface,
        ...(a.success !== undefined ? { success: a.success as Record<string, unknown> } : {}),
        ...(a.data !== undefined ? { data: a.data as Record<string, string | string[]> } : {}),
        ...(a.fetchable !== undefined ? { fetchable: a.fetchable as Record<string, string> } : {}),
        ...(urlFallback ? { urlFallback } : {}),
      };
    }
    return { grants, ...(match ? { match } : {}), ...(asset ? { asset } : {}) };
  });

  const display = parseDisplay(where, o.display, o.provider, opts.builtin === true);
  const cli = o.cli !== undefined ? parseCli(where, o.cli) : undefined;

  let test: ConnectorTest | undefined;
  if (o.test !== undefined) {
    if (typeof o.test !== "object" || o.test === null) fail(where, '"test" must be an object');
    const t = o.test as Record<string, unknown>;
    if (typeof t.path !== "string" || !t.path.startsWith("/")) {
      fail(where, '"test.path" must be a string starting with "/"');
    }
    if (t.method !== undefined && t.method !== "GET" && t.method !== "POST") {
      fail(where, '"test.method" must be "GET" or "POST"');
    }
    if (t.body !== undefined && (typeof t.body !== "string" || t.body.length > 4096)) {
      fail(where, '"test.body" must be a bounded string');
    }
    test = {
      path: t.path,
      ...(t.method !== undefined ? { method: t.method as "GET" | "POST" } : {}),
      ...(t.body !== undefined ? { body: t.body as string } : {}),
    };
  }

  const oauth = o.oauth !== undefined ? parseOauth(where, o.oauth, hosts) : undefined;
  // ADR 0106 addendum: oauth-facet connectors are OAuth-only. Exactly one
  // inject header, carrying NO secretRef (the value is the store-resolved
  // access token); static connectors require a secretRef on every header.
  if (oauth !== undefined) {
    if (credential.source !== "inject") {
      fail(where, 'an "oauth" connector must use "credential.source": "inject"');
    }
    if (credential.injects.length !== 1) {
      fail(where, 'an "oauth" connector must declare exactly one credential.injects entry');
    }
    if (credential.injects[0]!.secretRef !== undefined) {
      fail(where, 'an "oauth" connector\'s inject must not carry a "secretRef" (the token lives in the credential store)');
    }
  } else if (credential.source === "inject") {
    for (const [i, inj] of credential.injects.entries()) {
      if (inj.secretRef === undefined) {
        fail(where, `credential.injects[${i}] "secretRef" is required for a connector without an "oauth" facet`);
      }
    }
  }

  // ADR 0115: optional user-scoped credential support. Purely additive — the
  // org credential above is untouched. Invariants:
  //  - at least one mode (oauth / token);
  //  - inject connectors need exactly ONE header (the user value renders
  //    through it) and must NOT carry a `userCredential.inject`;
  //  - mint connectors are token-only and MUST carry `userCredential.inject`
  //    (the mint engine renders the org header, so user mode needs its own);
  //  - `oauth: true` requires the top-level oauth facet.
  let userCredential: UserCredentialFacet | undefined;
  if (o.userCredential !== undefined) {
    const uw = `${where} userCredential`;
    if (typeof o.userCredential !== "object" || o.userCredential === null) {
      fail(uw, "must be an object");
    }
    if (credential.source === "federated") {
      fail(uw, 'a "federated" connector mints for the deployment and has no user-scoped credential');
    }
    const uc = o.userCredential as Record<string, unknown>;
    let userOauth: true | UserOauthOverrides | undefined;
    if (uc.oauth !== undefined) {
      if (uc.oauth === true) {
        userOauth = true;
      } else if (typeof uc.oauth === "object" && uc.oauth !== null && !Array.isArray(uc.oauth)) {
        const raw = uc.oauth as Record<string, unknown>;
        const overrides: UserOauthOverrides = {};
        if (raw.scopes !== undefined) {
          const scopes = asStringArray(uw, "oauth.scopes", raw.scopes);
          if (scopes.length > 50) fail(uw, '"oauth.scopes" has too many entries (max 50)');
          if (scopes.some((s) => !s || /\s/.test(s))) {
            fail(uw, '"oauth.scopes" entries must be non-empty and whitespace-free');
          }
          overrides.scopes = scopes;
        }
        if (raw.scopesParam !== undefined) {
          if (typeof raw.scopesParam !== "string" || !/^[a-z_]{1,32}$/.test(raw.scopesParam)) {
            fail(uw, '"oauth.scopesParam" must be a short lowercase identifier');
          }
          overrides.scopesParam = raw.scopesParam;
        }
        if (raw.grantPath !== undefined) {
          if (
            typeof raw.grantPath !== "string" ||
            raw.grantPath.length === 0 ||
            raw.grantPath.length > 64 ||
            raw.grantPath
              .split(".")
              .some(
                (seg) =>
                  !OAUTH_METADATA_SEGMENT_RE.test(seg) || UNSAFE_OBJECT_PATH_SEGMENTS.has(seg),
              ) ||
            raw.grantPath.split(".").length > MAX_OAUTH_METADATA_PATH_SEGMENTS
          ) {
            fail(uw, '"oauth.grantPath" must be a short dot-path');
          }
          overrides.grantPath = raw.grantPath;
        }
        if (raw.authorizeParams !== undefined) {
          if (
            typeof raw.authorizeParams !== "object" ||
            raw.authorizeParams === null ||
            Array.isArray(raw.authorizeParams)
          ) {
            fail(uw, '"oauth.authorizeParams" must be an object of param → value');
          }
          const entries = Object.entries(raw.authorizeParams as Record<string, unknown>);
          if (entries.length > MAX_OAUTH_EXTRA_PARAMS) {
            fail(uw, `"oauth.authorizeParams" has ${entries.length} entries (max ${MAX_OAUTH_EXTRA_PARAMS})`);
          }
          const params: Record<string, string> = {};
          for (const [k, v] of entries) {
            if (RESERVED_OAUTH_PARAMS.has(k)) fail(uw, `"oauth.authorizeParams" key "${k}" is reserved`);
            if (
              !k ||
              k.length > MAX_OAUTH_PARAM_LENGTH ||
              typeof v !== "string" ||
              v.length > MAX_OAUTH_PARAM_LENGTH ||
              /[\r\n\0]/.test(k) ||
              /[\r\n\0]/.test(v)
            ) {
              fail(uw, '"oauth.authorizeParams" entries must be short, control-free strings');
            }
            params[k] = v;
          }
          overrides.authorizeParams = params;
        }
        if (raw.metadata !== undefined) {
          if (typeof raw.metadata !== "object" || raw.metadata === null) {
            fail(uw, '"oauth.metadata" must be an object');
          }
          const m = raw.metadata as Record<string, unknown>;
          if (m.probe !== undefined) {
            fail(uw, '"oauth.metadata.probe" is not supported on the user override (facet-only)');
          }
          if (m.fromTokenResponse === undefined) {
            fail(uw, '"oauth.metadata" must carry "fromTokenResponse"');
          }
          if (
            typeof m.fromTokenResponse !== "object" ||
            m.fromTokenResponse === null ||
            Array.isArray(m.fromTokenResponse)
          ) {
            fail(uw, '"oauth.metadata.fromTokenResponse" must be an object of field → dot-path');
          }
          const map: Partial<Record<OauthMetadataField, string>> = {};
          for (const [k, path] of Object.entries(m.fromTokenResponse as Record<string, unknown>)) {
            if (!OAUTH_METADATA_FIELDS.has(k)) {
              fail(uw, `"oauth.metadata.fromTokenResponse" key "${k}" is not a metadata field`);
            }
            if (typeof path !== "string" || !path) {
              fail(uw, `"oauth.metadata.fromTokenResponse.${k}" must be a non-empty dot-path`);
            }
            const segments = path.split(".");
            if (segments.length > MAX_OAUTH_METADATA_PATH_SEGMENTS) {
              fail(uw, `"oauth.metadata.fromTokenResponse.${k}" has too many path segments`);
            }
            for (const seg of segments) {
              if (!OAUTH_METADATA_SEGMENT_RE.test(seg) || UNSAFE_OBJECT_PATH_SEGMENTS.has(seg)) {
                fail(uw, `"oauth.metadata.fromTokenResponse.${k}" segment "${seg}" is not allowed`);
              }
            }
            map[k as OauthMetadataField] = path;
          }
          overrides.metadata = { fromTokenResponse: map };
        }
        userOauth = overrides;
      } else {
        fail(uw, '"oauth" must be true or an overrides object');
      }
    }
    let token: UserTokenFacet | undefined;
    if (uc.token !== undefined) {
      if (typeof uc.token !== "object" || uc.token === null) fail(uw, '"token" must be an object');
      const t = uc.token as Record<string, unknown>;
      if (typeof t.hint !== "string" || !t.hint.trim() || t.hint.length > MAX_DISPLAY_BLURB) {
        fail(uw, `"token.hint" must be a non-empty string (max ${MAX_DISPLAY_BLURB} chars)`);
      }
      const identity =
        t.identity !== undefined
          ? parseMetadataProbe(uw, "token.identity", t.identity, hosts)
          : undefined;
      // A pasted token records no account id: a stored id would block a later
      // OAuth connect to a different account, and a paste is a deliberate
      // replacement.
      if (identity?.map.accountId !== undefined) {
        fail(uw, '"token.identity.map" must not map "accountId"');
      }
      token = { hint: t.hint, ...(identity ? { identity } : {}) };
    }
    if (userOauth === undefined && token === undefined) {
      fail(uw, 'must declare at least one mode ("oauth" and/or "token")');
    }
    if (userOauth !== undefined && credential.source === "inject" && oauth === undefined) {
      fail(uw, '"oauth" requires the connector\'s top-level "oauth" facet');
    }
    if (userOauth !== undefined && oauth?.grant === "client_credentials") {
      fail(uw, '"oauth" has no consent screen to reuse on a client_credentials connector');
    }
    let userInject: { header: string; template: string } | undefined;
    if (uc.inject !== undefined) {
      if (typeof uc.inject !== "object" || uc.inject === null) fail(uw, '"inject" must be an object');
      const inj = uc.inject as Record<string, unknown>;
      if (typeof inj.header !== "string" || !HEADER_NAME_RE.test(inj.header)) {
        fail(uw, '"inject.header" must be a valid HTTP header name');
      }
      if (typeof inj.template !== "string" || !inj.template.includes("{}") || /[\r\n]/.test(inj.template)) {
        fail(uw, '"inject.template" must be a string containing the "{}" placeholder and no newlines');
      }
      userInject = { header: inj.header, template: inj.template };
    }
    if (credential.source === "inject") {
      if (credential.injects.length !== 1) {
        fail(uw, "requires exactly one credential.injects entry (one personal value renders through one header); multi-header connectors cannot declare user support");
      }
      if (userInject !== undefined) {
        fail(uw, '"inject" is only for mint connectors (inject connectors render the user value through their existing header)');
      }
    } else {
      if (userOauth !== undefined) {
        fail(uw, 'mint connectors support "token" mode only (user-to-server OAuth is not implemented)');
      }
      if (userInject === undefined) {
        fail(uw, '"inject" is required on a mint connector (the mint engine renders the org header, so user mode needs its own header spec)');
      }
    }
    userCredential = {
      ...(userOauth !== undefined ? { oauth: userOauth } : {}),
      ...(token ? { token } : {}),
      ...(userInject ? { inject: userInject } : {}),
    };
  }

  const webhook = o.webhook !== undefined ? parseWebhookFacet(where, o.webhook) : undefined;

  // ADR 0059: the GraphQL endpoint (the single path GraphQL ops POST to). Required
  // when any operation has a GraphQL match; defaults to `/graphql`. Validated like
  // a path (absolute, no `..` / control chars) since it widens what the proxy will
  // body-parse + gate.
  let graphqlEndpoint: string | undefined;
  const hasGraphqlOp = operations.some((op) => op.match !== undefined && isGraphqlMatch(op.match));
  if (o.graphqlEndpoint !== undefined) {
    if (
      typeof o.graphqlEndpoint !== "string" ||
      !o.graphqlEndpoint.startsWith("/") ||
      o.graphqlEndpoint.includes("..") ||
      /[\s\r\n\0]/.test(o.graphqlEndpoint)
    ) {
      fail(where, '"graphqlEndpoint" must be an absolute path ("/…") with no "..", whitespace, or control chars');
    }
    graphqlEndpoint = o.graphqlEndpoint;
  } else if (hasGraphqlOp) {
    graphqlEndpoint = "/graphql";
  }

  const actions =
    o.actions !== undefined
      ? parseActionsFacet(where, o.actions, {
          ...(graphqlEndpoint !== undefined ? { graphqlEndpoint } : {}),
          builtin: opts.builtin === true,
        })
      : undefined;

  if (o.connectionModel !== undefined && o.connectionModel !== "singleton" && o.connectionModel !== "named") {
    fail(where, '"connectionModel" must be "singleton" or "named"');
  }
  const named = o.connectionModel === "named";
  if (named && credential.source !== "federated") {
    fail(where, 'a "named" connector must use "credential.source": "federated": another source has one credential for the provider');
  }

  if (oauth?.grant === "service_account" && userCredential?.oauth === undefined) {
    fail(
      where,
      'a service_account grant requires "userCredential.oauth": the authorize URL and client refs serve the personal flow',
    );
  }

  const connector: Connector = {
    ...(mcp ? {mcp} : {}),
    provider: o.provider,
    protocol: "http",
    credential,
    hosts,
    ...(graphqlEndpoint ? { graphqlEndpoint } : {}),
    operations,
    display,
    ...(cli ? { cli } : {}),
    ...(test ? { test } : {}),
    ...(oauth ? { oauth } : {}),
    ...(userCredential ? { userCredential } : {}),
    ...(settings ? { settings } : {}),
    ...(webhook ? { webhook } : {}),
    ...(actions ? { actions } : {}),
    ...(named ? { connectionModel: "named" as const } : {}),
  };
  checkFacet(connector);
  return connector;
}

/** Build the provider→connector map; throws on a duplicate provider. */
export function buildRegistry(connectors: Connector[]): Map<string, Connector> {
  const map = new Map<string, Connector>();
  for (const c of connectors) {
    if (map.has(c.provider)) throw new Error(`duplicate connector provider "${c.provider}"`);
    map.set(c.provider, c);
  }
  return map;
}

// ---------------------------------------------------------------------------
// On-disk registry (lazy; the connector JSON files are siblings of this module)
// ---------------------------------------------------------------------------

let cachedRegistry: Map<string, Connector> | null = null;

function loadFromDisk(): Map<string, Connector> {
  const dir = import.meta.dir;
  const files = readdirSync(dir).filter((f) => f.endsWith(".json"));
  const connectors = files.map((f) => {
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(join(dir, f), "utf8"));
    } catch (e) {
      throw new Error(`connector ${f}: invalid JSON — ${(e as Error).message}`);
    }
    return parseConnector(raw, f, { builtin: true });
  });
  return buildRegistry(connectors);
}

/** The built-in connector seeds (parsed + validated once, then cached). The
 * sync, file-only registry — the default for the pure fns + the test fixtures.
 * Production callers use {@link loadRegistry} so they also see admin-authored
 * connectors. */
export function connectorRegistry(): Map<string, Connector> {
  if (cachedRegistry === null) cachedRegistry = loadFromDisk();
  return cachedRegistry;
}

// ---------------------------------------------------------------------------
// Full registry = built-in seeds ∪ admin-authored (DB) connectors (ADR 0057 C1)
// ---------------------------------------------------------------------------

/** Source of custom (DB-backed) connectors. `ConnectorStore` satisfies this;
 * tests pass a fake. Kept structural so this module stays DB-agnostic. */
export interface CustomConnectorSource {
  list(): Promise<ReadonlyArray<{ provider: string; config: unknown }>>;
}

let mergedRegistry: Map<string, Connector> | null = null;

/**
 * The full connector registry: built-in file seeds ∪ admin-authored DB
 * connectors, validated + cached until {@link invalidateRegistry}.
 *
 * Built-ins take precedence — a custom row whose provider collides with a seed
 * is ignored (the write path rejects collisions up front; this is the defensive
 * belt). A custom row that fails `parseConnector`, or whose `config.provider`
 * mismatches its row key, is skipped + logged — never fatal, so one bad row
 * can't break session-create fleet-wide. A DB-fetch failure degrades to
 * seeds-only rather than failing the request.
 */
export async function loadRegistry(source: CustomConnectorSource): Promise<Map<string, Connector>> {
  if (mergedRegistry !== null) return mergedRegistry;
  // Copy the seed map so we never mutate the cached built-in registry.
  const map = new Map(connectorRegistry());
  let custom: ReadonlyArray<{ provider: string; config: unknown }>;
  try {
    custom = await source.list();
  } catch (e) {
    console.error(`loadRegistry: custom-connector fetch failed, using built-in seeds only — ${(e as Error).message}`);
    mergedRegistry = map;
    return map;
  }
  for (const row of custom) {
    if (map.has(row.provider)) {
      console.error(`loadRegistry: custom connector "${row.provider}" shadows a built-in seed; ignored`);
      continue;
    }
    let parsed: Connector;
    try {
      parsed = parseConnector(row.config, `db:${row.provider}`);
    } catch (e) {
      console.error(`loadRegistry: skipping invalid custom connector "${row.provider}" — ${(e as Error).message}`);
      continue;
    }
    if (parsed.provider !== row.provider) {
      console.error(`loadRegistry: custom connector row "${row.provider}" has config.provider "${parsed.provider}"; ignored`);
      continue;
    }
    map.set(parsed.provider, parsed);
  }
  mergedRegistry = map;
  return mergedRegistry;
}

/** Drop the cached merged registry. Call after any connector write (C3) so the
 * next {@link loadRegistry} re-reads the DB. The seed cache is untouched. */
export function invalidateRegistry(): void {
  mergedRegistry = null;
}

// ---------------------------------------------------------------------------
// The two consumers: validation + compile
// ---------------------------------------------------------------------------

/** Is `provider:action` granted by some operation of the provider's connector? */
export function grantsCapability(
  provider: string,
  action: string,
  registry: Map<string, Connector> = connectorRegistry(),
): boolean {
  const c = registry.get(provider);
  if (!c) return false;
  return (
    c.operations.some((op) => op.grants.includes(action)) ||
    connectorExtension(provider)?.operations.some((operation) => operation.action === action) === true
  );
}

/**
 * Compile structured connection grants → the per-session IntegrationPolicy.
 *
 * For each capability, activate the operations whose `grants` include its
 * `action`, and for each activated operation emit:
 *   - an **inject** (Plane B) for each header the credential declares
 *     (host-gated + method/path-gated from the op's `match`); and
 *   - an **observe** if the operation declares an `asset` spec — *regardless of
 *     credential source*, since observation is orthogonal to auth (a mint
 *     provider like GitHub still surfaces assets from its responses).
 *
 * Unknown providers/actions are skipped (profile-save validation already
 * rejected them; a clamp-drop here is the defensive belt). Exact-duplicate
 * entries are deduped.
 */
export function compileIntegrationPolicy(
  grants: readonly IntegrationGrantSelection[],
  registry: Map<string, Connector> = connectorRegistry(),
  inputs?: SessionPolicyInputs,
): IntegrationPolicyJson {
  const selectedSurfaces = resolveSurfaces(grants,registry);
  const gates: IntegrationGateJson[] = [];
  const injects: IntegrationInjectJson[] = [];
  const observes: IntegrationObserveJson[] = [];
  // The connection and the provider each inject belongs to, parallel to `injects`.
  const injectOwners: string[] = [];
  const injectProviders: string[] = [];
  const seenInject = new Set<string>();
  const seenObserve = new Set<string>();
  const pushInject = (entry: IntegrationInjectJson, connectionId: string, provider: string): void => {
    const key = JSON.stringify(entry);
    if (seenInject.has(key)) return;
    seenInject.add(key);
    injects.push(entry);
    injectOwners.push(connectionId);
    injectProviders.push(provider);
  };
  const tunnels: SessionTunnelJson[] = [];
  // Grants of a connector that compiles its own entries, by provider.
  const extensionGrants = new Map<string, ExtensionGrant[]>();
  // ADR 0057: hosts opened by a granted power (folded into the egress allow-list
  // below — you must be able to REACH a host you inject a credential onto).
  const grantedHosts = new Set<string>();
  for (const grant of grants) {
    const connector = registry.get(grant.provider);
    if (!connector) continue;
    if (connectorExtension(connector.provider)) {
      if (!grant.connection) {
        throw new Error(`a grant on "${connector.provider}" needs its connection to compile`);
      }
      const selected: ExtensionGrant = {
        operation: grant.operation,
        resourceConstraints: grant.resourceConstraints,
        connection: grant.connection,
      };
      const bucket = extensionGrants.get(connector.provider);
      if (bucket) bucket.push(selected);
      else extensionGrants.set(connector.provider, [selected]);
      continue;
    }
    // The connection's stored settings (e.g. the API host) decide the reach:
    // a regional or self-hosted host is opened + injected onto, never a
    // hard-coded default the deployment does not use.
    const available = effectiveHosts(connector, resolveSettings(connector, grant.settings));
    const remote = connector.mcp?.transport === "http" ? connector.mcp : undefined;
    const target = remote ? remoteHost(remote,available) : undefined;
    const federated = connector.credential.source === "federated";
    // A connection whose exchange cannot be resolved gets no entry, so its
    // hosts stay unreachable.
    let federatedReady = false;
    if (federated) {
      try {
        federatedReady = resolveConnectorFederated(connector, grant.settings) !== null;
      } catch {
        federatedReady = false;
      }
    }
    for (const op of operationsFor(connector,grant.operation,selectedSurfaces.get(grant.connectionId)!)) {
      const tool = isTool(op.match) ? op.match.mcpTool : undefined;
      if (tool && !remote) continue;
      if (connector.mcp?.transport === "stdio" && !op.match) continue;
      const hosts = tool && target ? [target] : available.filter(h => available.length === 1 || h !== target);
      const rule = tool ? {mcp_tool:tool} : {};
      if (tool && federated && !federatedReady) throw new Error("MCP credential is unavailable");
      // A federated connector's hosts are reachable through its inject entries
      // only. A failed mint then leaves the host unreachable, where an
      // allow-list entry would let the request through with no credential.
      if (!federated && !tool && connector.credential.source !== "none") for (const h of hosts) grantedHosts.add(h);
      // ADR 0059: a GraphQL op gates `POST <graphqlEndpoint>` and is body-matched
      // by (operation, field); a REST op gates by (method, path glob). The path
      // glob is emitted whole (the proxy globs `*` over the full request path —
      // previously truncated at the first `*`, which over-matched siblings, e.g.
      // `/repos/*/pulls` collapsing to `/repos/` and firing on `/repos/o/r/git/refs`).
      let methods: string[];
      let path_globs: string[];
      let graphql_operation = "";
      let graphql_field = "";
      if (isTool(op.match)) {
        if (!remote) throw new Error("Missing MCP endpoint");
        methods = ["POST"];
        path_globs = [remote.endpoint];
      } else if (op.match && isGraphqlMatch(op.match)) {
        methods = ["POST"];
        path_globs = [connector.graphqlEndpoint ?? "/graphql"];
        graphql_operation = op.match.operation;
        graphql_field = op.match.field;
      } else {
        methods = op.match?.method ? [op.match.method.toUpperCase()] : [];
        path_globs = op.match?.path ? [op.match.path] : [];
      }

      if (connector.credential.source === "none") {
        if (hosts.length) gates.push({hosts,methods,path_globs,graphql_operation,graphql_field,...rule});
      } else if (tool && "injects" in connector.credential && !connector.credential.injects.some(inj=> !inj.hosts || inj.hosts.some(h=>hosts.includes(h)))) {
        throw new Error("Missing credentials for the MCP host");
      }
      // ADR 0115: a user-scoped grant on a human compile (userSubjectId set)
      // swaps the VALUE SOURCE to the launching user's sealed credential; the
      // gating and the header shape are unchanged. Programmatic sessions never
      // supply a subject, so they compile the org credential below.
      const userScoped =
        grant.userScoped === true &&
        inputs?.userSubjectId !== undefined &&
        connector.userCredential !== undefined;
      const userMintSource = (): CredentialMintSourceJson => ({
        oauth_user: {
          user_id: inputs?.userSubjectId ?? "",
          connection_id: grant.connectionId,
          provider: connector.provider,
        },
      });

      if (connector.credential.source === "inject") {
        // One egress inject per declared header (most connectors have one; e.g.
        // Datadog `pup` injects DD-API-KEY AND DD-APPLICATION-KEY). An
        // oauth-facet connector's single header has no secretRef: the value is
        // the store-resolved OAuth token, carried as a brokered source so the
        // proxy's refresh rail keeps it fresh (ADR 0106 addendum).
        for (const inj of connector.credential.injects) {
          const scoped = inj.hosts ? hosts.filter(h => inj.hosts?.includes(h)) : hosts;
          if (!scoped.length) continue;
          const entry: IntegrationInjectJson = {
            hosts: scoped,
            header_name: inj.header,
            header_template: inj.template ?? "{}",
            secret_ref: userScoped ? "" : (inj.secretRef ?? ""),
            mint_source: userScoped
              ? userMintSource()
              : connector.oauth
                ? {
                    oauth_connector: {
                      connection_id: grant.connectionId,
                      provider: connector.provider,
                    },
                  }
                : null,
            methods,
            path_globs,
            graphql_operation,
            graphql_field, ...rule,
          };
          pushInject(entry, grant.connectionId, connector.provider);
        }
      }

      if (connector.credential.source === "federated" && federatedReady) {
        for (const inj of connector.credential.injects) {
          const scoped = inj.hosts ? hosts.filter(h => inj.hosts?.includes(h)) : hosts;
          if (!scoped.length) continue;
          pushInject(
            {
              hosts: scoped,
              header_name: inj.header,
              header_template: inj.template ?? "{}",
              secret_ref: "",
              mint_source: {
                federated: { connection_id: grant.connectionId, provider: connector.provider },
              },
              methods,
              path_globs,
              graphql_operation,
              graphql_field, ...rule,
            },
            grant.connectionId,
            connector.provider,
          );
        }
      }

      // ADR 0056 amendment: a mint connector rides the SAME egress inject plane —
      // the coordinator mints the value (scoped to caps) instead of resolving a
      // static secret, and the *integration* renders the header (scheme is the
      // provider's, not hardcoded here). So we emit only the GATING + the mint
      // marker; `header_name`/`header_template` are filled coordinator-side.
      if (connector.credential.source === "mint") {
        // ADR 0115: user mode on a mint connector renders through the facet's
        // OWN header spec (the mint engine renders the org header, so parse
        // requires `userCredential.inject` on mint connectors).
        const userInject = userScoped ? connector.userCredential?.inject : undefined;
        const entry: IntegrationInjectJson = {
          hosts,
          header_name: userInject?.header ?? "",
          header_template: userInject?.template ?? "",
          secret_ref: "",
          mint_source: userInject
            ? userMintSource()
            : {
                connection: {
                  connection_id: grant.connectionId,
                  provider: connector.provider,
                },
              },
          methods,
          path_globs,
          graphql_operation,
          graphql_field, ...rule,
        };
        pushInject(entry, grant.connectionId, connector.provider);
      }

      if (op.asset) {
        const a = op.asset;
        const statusClass = a.success?.statusClass;
        const fetchableExternal = a.fetchable?.external;
        const entry: IntegrationObserveJson = {
          ...rule,
          ...(tool ? {success_no_mcp_error:true}:{}),
          hosts,
          methods,
          path_globs,
          provider: connector.provider,
          asset_kind: a.kind,
          surface: a.surface,
          success_status_class: typeof statusClass === "string" ? statusClass : null,
          // ADR 0059: a GraphQL asset gates success on the absence of top-level
          // `errors` (the connector sets `success: { noGraphqlErrors: true }`).
          success_no_graphql_errors: a.success?.noGraphqlErrors === true,
          graphql_operation,
          graphql_field,
          // A `string[]` data value is a fallback chain — flattened to repeated
          // `[field, path]` pairs; the proxy takes the first path that resolves.
          data: Object.entries(a.data ?? {}).flatMap(([field, v]): [string, string][] =>
            (Array.isArray(v) ? v : [v]).map((path) => [field, path]),
          ),
          fetchable: typeof fetchableExternal === "string" ? fetchableExternal : null,
          url_fallback: a.urlFallback
            ? { pattern: a.urlFallback.pattern, fields: Object.entries(a.urlFallback.fields) }
            : null,
        };
        const key = JSON.stringify(entry);
        if (!seenObserve.has(key)) {
          seenObserve.add(key);
          observes.push(entry);
        }
      }
    }
  }
  for (const [provider, selected] of extensionGrants) {
    connectorExtension(provider)?.compilePolicy(
      { inject: (entry, connectionId) => pushInject(entry, connectionId, provider), tunnels },
      selected,
    );
  }
  // The proxy applies every entry that matches a request. A federated entry
  // that shares a request with an entry of another connection makes the proxy
  // refuse the request (same header) or send both credentials (two headers).
  // An entry of an extension is checked against federated entries only.
  const isFederated = (entry: IntegrationInjectJson): boolean =>
    entry.mint_source !== null && "federated" in entry.mint_source;
  for (const [i, entry] of injects.entries()) {
    if (inputs?.skipCredentialConflictCheck) break;
    if (gates.some(g=> g.hosts.some(h=>entry.hosts.some(a=>hostPatternsOverlap(h,a))) && matchersOverlap(g,entry))) {
      throw new ConnectError("Public and authenticated operations overlap",Code.InvalidArgument);
    }
    if (!isFederated(entry) && !entry.mcp_tool) continue;
    const federatedOnly = connectorExtension(injectProviders[i]!) !== undefined;
    const conflict = injects.findIndex(
      (other, j) =>
        injectOwners[j] !== injectOwners[i] &&
        (!federatedOnly || isFederated(other)) &&
        entry.hosts.some((a) => other.hosts.some((b) => hostPatternsOverlap(a, b))) &&
        matchersOverlap(entry, other),
    );
    if (conflict !== -1) {
      throw new ConnectError(
        `the integrations "${injectProviders[i]}" and "${injectProviders[conflict]}" select different credentials for the same requests to ${entry.hosts.join(", ")}`,
        Code.InvalidArgument,
      );
    }
  }
  // ADR 0057: carry the profile's network + secrets in the same policy. The
  // coordinator sources the egress policy's network + secret injection from
  // here (the secret VALUES are resolved host-side from `secret_ref`).
  const network: IntegrationNetworkJson = {
    default: inputs?.network?.default === "allow" ? "allow" : "deny",
    // ADR 0057: union the profile's hand-typed allow-list with every granted
    // connector's hosts (deduped, admin entries first). Granting a power opens
    // its host's egress — matching what the profile UI already shows as "hosts
    // opened by granted powers" (`derivedHosts`). Without this, a profile that
    // grants a capability but doesn't *also* re-type the host gets a DNS "could
    // not resolve host" at runtime despite the credential injection being wired.
    allow_hosts: [...new Set([...(inputs?.network?.allowHosts ?? []), ...grantedHosts])],
    allow_host_patterns: inputs?.network?.allowHostPatterns ?? [],
  };
  const secrets: IntegrationSecretJson[] = (inputs?.secrets ?? []).map((s) => ({
    secret_ref: s.ref,
    env_var: s.envVar,
    mode: s.mode === "literal" ? "literal" : "broker",
    allow_hosts: s.allowHosts ?? [],
    allow_host_patterns: s.allowHostPatterns ?? [],
  }));
  const mcp_injects = injects.filter(i=>i.mcp_tool);
  return {
    ...(mcp_injects.length ? {mcp_injects}:{}),
    ...(gates.length ? {gates}:{}),
    injects: injects.filter(i=>!i.mcp_tool),
    observes,
    network,
    secrets,
    guest_services: [
      ...new Set([...extensionGrants.keys()].flatMap((provider) => connectorExtension(provider)?.guestServices ?? [])),
    ],
    tunnels,
  };
}

// ---------------------------------------------------------------------------
// CLI integration plan (ADR 0058) — the per-session CLI artifact
// ---------------------------------------------------------------------------

/** The shared integrations CLI bundle (a dynamic-mount skill name) that carries
 * every `binSource: "bundled"` CLI. Enabling any bundled-CLI integration adds this
 * one bundle to the session's selected skills — one `dyn_*` slot for all CLIs. */
export const INTEGRATIONS_CLI_BUNDLE = "integrations-cli";

/** One enabled CLI provider — the input the per-session discovery skill renders. */
export interface EnabledCli {
  mcpServer?: string;
  mcpDoc?: string;
  provider: string;
  displayName: string;
  bins: string[];
  doc: string;
}

/** The per-session CLI artifact compiled from a profile's capabilities. */
export interface CliIntegrationPlan {
  /** Harmless dummy env agentd sets so each CLI's local auth gate passes — the
   * real credential is supplied host-side by the egress proxy. Merged across
   * providers (last writer wins on a key collision; authors avoid clashing). */
  dummyEnv: Record<string, string>;
  /** Stub config files agentd writes for the same purpose. */
  dummyFiles: CliDummyFile[];
  /** Real (non-secret) configuration the connectors' `settings` export to the
   * guest — e.g. `CORTEX_API_HOST=api.eu.cortex.io` — so a CLI reaches the
   * same host the policy opened. Distinct from the placeholders above. */
  settingsEnv: Record<string, string>;
  /** Enabled CLI providers, sorted by provider (the discovery-skill input). */
  enabled: EnabledCli[];
  /** Dynamic-mount bundle names this plan requires (the shared integrations CLI
   * bundle, if any bundled CLI is enabled). The orchestrator unions these into the
   * session's selected skills. */
  bundles: string[];
}

/**
 * Compile a profile's bound capabilities → the per-session {@link CliIntegrationPlan}.
 *
 * A connector's CLI is *enabled* iff the profile holds ≥1 capability the connector
 * actually grants (same gating as {@link compileIntegrationPolicy} — a granted
 * `provider:action`). For each enabled CLI we collect its dummy env/files (so the
 * tool stops gating on local auth), its bins + doc (for discovery), and flag the
 * shared bundle. Auth itself is unchanged: the proxy already injects the real
 * header (static *or* minted) for the connector's hosts.
 */
export function compileCliIntegrations(
  capabilities: string[],
  registry: Map<string, Connector> = connectorRegistry(),
  settingsByProvider: Readonly<Record<string, Readonly<Record<string, string>>>> = {},
): CliIntegrationPlan {
  const grantedProviders = new Set<string>();
  for (const capStr of capabilities) {
    const cap = parseCapability(capStr);
    if (!cap) continue;
    const connector = registry.get(cap.provider);
    if (!connector) continue;
    if (connector.operations.some((op) => op.grants.includes(cap.action))) {
      grantedProviders.add(cap.provider);
    }
  }

  const dummyEnv: Record<string, string> = {};
  const settingsEnv: Record<string, string> = {};
  const dummyFiles: CliDummyFile[] = [];
  const enabled: EnabledCli[] = [];
  // Dedup'd mount bundles (a `dyn_*` slot each): the shared integrations bundle
  // once (any CLI enables it — it carries the discovery helper + SKILL.md), plus
  // each uploaded connector's own catalog bundle (the binary itself).
  const bundles = new Set<string>();

  for (const provider of [...grantedProviders].sort()) {
    const connector = registry.get(provider)!;
    const cli = connector.cli;
    if (!cli) continue;
    enabled.push({ provider, displayName: connector.display.name, bins: cli.bins, doc: cli.doc });
    bundles.add(INTEGRATIONS_CLI_BUNDLE);
    if (cli.binSource === "uploaded" && cli.bundle) bundles.add(cli.bundle);
    for (const [k, v] of Object.entries(cli.dummyEnv ?? {})) dummyEnv[k] = v;
    for (const f of cli.dummyFiles ?? []) dummyFiles.push(f);
    const resolved = resolveSettings(connector, settingsByProvider[provider]);
    for (const setting of connector.settings ?? []) {
      const value = resolved[setting.name];
      if (setting.env !== undefined && value !== undefined) settingsEnv[setting.env] = value;
    }
  }

  return { dummyEnv, settingsEnv, dummyFiles, enabled, bundles: [...bundles] };
}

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
  if (connector.credential.source === "none") return "connected";
  if (connector.oauth) {
    if (oauthStatus === undefined) return "available";
    return oauthStatus === "connected" ? "connected" : "needs_reconnect";
  }
  if (connector.credential.source === "inject") {
    // Connected ⇔ every injected header's secret is present in the org store.
    return connector.credential.injects.every((i) => i.secretRef !== undefined && orgSecretNames.has(i.secretRef))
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
  /** See `powerAccess`. */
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
          : isTool(op.match) ? op.match.access ?? "write" : accessOf(op.match?.method);
      for (const action of op.grants) {
        const existing = byAction.get(action);
        if (existing) {
          if (existing.asset === undefined && op.asset) existing.asset = op.asset.kind;
          continue;
        }
        byAction.set(action, {
          action,
          access: powerAccess(action, access),
          ...(op.asset ? { asset: op.asset.kind } : {}),
        });
      }
    }
    // An extension serves its own operations: their reach depends on each
    // connection, so the catalog lists the hosts the operations name.
    const extension = connectorExtension(connector.provider);
    entries.push({
      provider: connector.provider,
      display: connector.display,
      credentialSource: connector.credential.source,
      hosts: extension
        ? [...new Set(extension.operations.flatMap((operation) => (operation.host ? [operation.host] : [])))]
        : effectiveHosts(connector, resolveSettings(connector, settingsByProvider[connector.provider])),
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

/** Descriptors contain only public settings. Credentials stay in the egress policy. */
export function compileMcpIntegrations(grants: readonly IntegrationGrantSelection[], registry: Map<string, Connector>) {
  const selected = resolveSurfaces(grants, registry);
  const bundles = new Set<string>();
  const servers = [];
  const both = new Set<string>();
  for (const [connectionId, surface] of selected) {
    if (surface === "cli") continue;
    const group = grants.filter(g => g.connectionId === connectionId);
    const first = group[0]!;
    const connector = registry.get(first.provider)!;
    const {provider:name, mcp} = connector;
    if (!mcp) throw new Error("Missing MCP server");
    if (surface === "both") both.add(name);
    const allowed = new Set<string>();
    const writes = new Set<string>();
    for (const grant of group) {
      for (const op of operationsFor(connector, grant.operation, surface)) {
        if (!isTool(op.match)) continue;
        allowed.add(op.match.mcpTool);
        if (op.match.access !== "read") writes.add(op.match.mcpTool);
      }
    }
    const tools = {
      name, allowedTools: [...allowed].sort(),
      writeTools: allowed.size ? [...writes].sort() : ["*"],
    };
    const settings = resolveSettings(connector,first.settings);
    if (mcp.transport === "http") {
      const host = remoteHost(mcp,effectiveHosts(connector, settings));
      servers.push({...tools,transport:mcp.transport,url:`https://${host}${mcp.endpoint}`});
    } else {
      if (mcp.bundle) bundles.add(mcp.bundle);
      if (mcp.binSource === "bundled") bundles.add(INTEGRATIONS_CLI_BUNDLE);
      const env = {...mcp.env,...mcp.dummyEnv};
      for (const setting of connector.settings ?? []) {
        const value = settings[setting.name];
        if (setting.env && value !== undefined) env[setting.env] = value;
      }
      servers.push({...tools,transport:mcp.transport,command:mcp.command,args:mcp.args ?? [],env});
    }
  }
  return {servers,bundles:[...bundles],both};
}
