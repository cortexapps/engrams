/**
 * Client-side connector model (Integrations & Profiles redesign).
 *
 * Two jobs:
 *  1. Deterministic identity defaults — a mirror of the orchestrator's
 *     `connectors/registry.ts` (defaultIcon{Mono,Color} / defaultDisplayName) so a
 *     provider with no catalog entry (e.g. a session event naming a since-deleted
 *     connector) still renders the SAME monogram + tint the server would have.
 *  2. Display derivations — `powerAccess` / `accessOf` (read/write),
 *     `humanizeAction`, `resourceOf`/`resourceLabel`, and `parseConnectorConfig`
 *     (the admin path: a connector's raw `config_json` → display + powers +
 *     credential posture). The slug stays canonical; labels are derived here.
 */

export type Access = "read" | "write";

export interface IconIdentity {
  mono: string;
  color: string;
  /** Serve URL of an uploaded logo (renderer falls back to the monogram). */
  logo?: string;
}

export interface ProviderIdentity {
  provider: string;
  name: string;
  category: string;
  blurb: string;
  icon: IconIdentity;
}

// --- deterministic defaults (kept in sync with the orchestrator) ------------

/** Default tint palette — must match `DEFAULT_ICON_PALETTE` in registry.ts. */
const DEFAULT_ICON_PALETTE = [
  "#1f2328",
  "#632ca6",
  "#362d59",
  "#06ac38",
  "#4a154b",
  "#0052cc",
  "#5e6ad2",
  "#4c4a73",
  "#b8324f",
  "#c4622d",
  "#2a6f6f",
  "#3a5a40",
];

/** FNV-1a 32-bit — must match the orchestrator's `hashString`. */
function hashString(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function defaultIconColor(provider: string): string {
  return DEFAULT_ICON_PALETTE[hashString(provider) % DEFAULT_ICON_PALETTE.length]!;
}

export function defaultIconMono(provider: string): string {
  const alnum = provider.replace(/[^a-z0-9]/gi, "");
  return (alnum.slice(0, 2) || "?").toUpperCase();
}

export function defaultDisplayName(provider: string): string {
  const words = provider.split(/[-_]+/).filter(Boolean);
  return words.length === 0
    ? provider
    : words.map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
}

/** A complete fallback identity for a provider with no catalog entry. */
export function fallbackIdentity(provider: string): ProviderIdentity {
  return {
    provider,
    name: defaultDisplayName(provider),
    category: "Other",
    blurb: "",
    icon: { mono: defaultIconMono(provider), color: defaultIconColor(provider) },
  };
}

// --- display derivations ----------------------------------------------------

/** read for GET/HEAD/OPTIONS, write otherwise (matches the orchestrator). */
export function accessOf(method: string | undefined): Access {
  const m = (method ?? "").trim().toUpperCase();
  return m === "GET" || m === "HEAD" || m === "OPTIONS" ? "read" : "write";
}

/** A power's access is the level its name declares (`<resource>:read` reads,
 * any other level writes); a power with no level takes its operation's.
 * Mirrors the orchestrator's `powerAccess` (connectors/registry.ts). */
export function powerAccess(action: string, operationAccess: Access): Access {
  const colon = action.lastIndexOf(":");
  if (colon < 0) return operationAccess;
  return action.slice(colon + 1) === "read" ? "read" : "write";
}

/** The resource namespace of an action (`pulls:write` → `pulls`). */
export function resourceOf(action: string): string {
  return action.replace(/:(read|write)$/, "");
}

/** Curated human labels for the common resource namespaces. */
const RESOURCE_LABELS: Record<string, string> = {
  metadata: "Repository metadata",
  contents: "Contents",
  commits: "Commits",
  branches: "Branches",
  pulls: "Pull requests",
  issues: "Issues",
  checks: "Checks",
  actions: "Actions (runs & artifacts)",
  workflows: "Workflow files",
  deployments: "Deployments",
  statuses: "Commit statuses",
  releases: "Releases",
  packages: "Packages",
  projects: "Projects",
  webhooks: "Webhooks",
  members: "Members",
  logs: "Logs",
  metrics: "Metrics",
  monitors: "Monitors",
  events: "Error events",
  incidents: "Incidents",
  oncall: "On-call",
  channels: "Channels",
  chat: "Messages",
  vulnerabilities: "Vulnerabilities",
};

/** A human label for a resource namespace (`pulls` → "Pull requests"). */
export function resourceLabel(resource: string): string {
  const known = RESOURCE_LABELS[resource];
  if (known) return known;
  return resource
    .split(/[_:]/)
    .map((w, i) => (i === 0 ? w.charAt(0).toUpperCase() + w.slice(1) : w))
    .join(" ");
}

const INCIDENT_IO_POWERS: Record<string, string> = {
  "incidents:read": "Read incidents",
  "metadata:read": "Read incident severities and statuses",
  "incidents:create": "Create incidents, including invite-only incidents if the API key permits",
  "incidents:write": "Edit incidents, post updates, and resolve incidents",
  "escalations:respond": "Acknowledge or snooze escalations",
  "oncall:read": "Read on-call schedules, escalations, escalation paths, and users",
  "catalog:read": "Read catalog types and entries",
  "incident_history:read": "Read alerts, timelines, updates, follow-ups, and postmortems",
};

/** A human label for a full action slug (`issues:write` → "Write issues"). */
export function humanizeAction(action: string, provider?: string): string {
  if (provider === "incident_io" && INCIDENT_IO_POWERS[action]) return INCIDENT_IO_POWERS[action];
  const parts = action.split(":").map((s) => s.replace(/_/g, " "));
  if (parts.length === 2) {
    const [res, verb] = parts;
    return `${verb!.charAt(0).toUpperCase()}${verb!.slice(1)} ${res}`;
  }
  return action.replace(/[:_]/g, " ");
}

// --- admin path: parse a connector's raw config_json ------------------------

export interface ParsedCapability {
  action: string;
  access: Access;
  asset?: string;
}

/** How a connector gets its credential: `mint` (the platform mints a token from
 * sealed fields), `inject` (an org secret or a brokered OAuth token is put into
 * a header), or `federated` (the deployment signs an identity token and the
 * provider exchanges it for an access token; no secret is stored). */
export type CredentialSource = "mint" | "inject" | "federated";

/** Narrow the wire's free-form credential source. An unknown value reads as
 * `inject`, the source of every connector that predates the field. */
export function asCredentialSource(value: string | undefined): CredentialSource {
  return value === "mint" || value === "federated" ? value : "inject";
}

/** One injected header (ADR 0058: a connector may inject several, e.g.
 * Datadog's DD-API-KEY + DD-APPLICATION-KEY). `secretRef` is empty when no org
 * secret backs the header: a brokered OAuth token or a federated token. */
export interface ParsedInject {
  header: string;
  secretRef: string;
  template: string;
}

/** One preset choice of a connector setting. */
export interface ParsedSettingOption {
  value: string;
  label: string;
}

/**
 * One administrator-set, non-secret connector parameter (the `settings`
 * facet).
 *
 *  - `host`: the API host a regional or self-hosted provider is reached on,
 *    picked from `options` or typed when `custom` is set.
 *  - `hosts`: a list of exact hostnames, stored joined by commas.
 *  - `string`: free text, checked against `pattern` when one is set.
 *
 * `options` and `custom` apply to `host` only; `pattern` to `string` only.
 */
export interface ParsedSetting {
  name: string;
  label: string;
  kind: "host" | "hosts" | "string";
  options: ParsedSettingOption[];
  custom?: { label: string; hint?: string };
  default?: string;
  hint?: string;
  /** A value must be set. Defaults to true when the setting has no default. */
  required: boolean;
  pattern?: string;
}

const HOSTNAME =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

/** An exact DNS hostname: no scheme, port, path, or wildcard. */
export function isExactHostname(host: string): boolean {
  return HOSTNAME.test(host);
}

/** Split typed hostnames on commas and whitespace, lowercased, blanks dropped. */
export function splitHosts(text: string): string[] {
  return text
    .split(/[\s,]+/)
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
}

/** What is wrong with a setting value, or null when the value can be saved.
 * The orchestrator validates again; this only gives early feedback. */
export function settingProblem(setting: ParsedSetting, value: string): string | null {
  const v = value.trim();
  // The editor shows a setting's default until the administrator clears it,
  // so an empty value with a default is a cleared one, which the server refuses.
  if (v === "") return setting.required || setting.default !== undefined ? "Required." : null;
  switch (setting.kind) {
    case "host":
      return null;
    case "hosts": {
      const hosts = splitHosts(v);
      const bad = hosts.find((h) => !isExactHostname(h));
      if (bad !== undefined) return `"${bad}" is not an exact hostname.`;
      return new Set(hosts).size === hosts.length ? null : "A host is in the list more than once.";
    }
    case "string": {
      if (setting.pattern === undefined) return null;
      let re: RegExp;
      try {
        re = new RegExp(setting.pattern);
      } catch {
        // The server rejects a connector with an invalid pattern; nothing to check here.
        return null;
      }
      return re.test(v) ? null : "The value does not have the expected format.";
    }
  }
}

// --- named connections ------------------------------------------------------

/** The setting values of a named connection, read from its `config_json`
 * (`{"settings": {"<name>": "<value>"}}`). A malformed value reads as none. */
export function connectionSettingValues(configJson: string): Record<string, string> {
  let raw: unknown;
  try {
    raw = JSON.parse(configJson);
  } catch {
    return {};
  }
  const settings = (raw as { settings?: unknown } | null)?.settings;
  if (typeof settings !== "object" || settings === null || Array.isArray(settings)) return {};
  return Object.fromEntries(
    Object.entries(settings).filter((entry): entry is [string, string] => {
      return typeof entry[1] === "string";
    }),
  );
}

/** The `config_json` a create or update request sends. An empty value is left
 * out, so an optional setting that is cleared has no value. */
export function connectionConfigJson(values: Record<string, string>): string {
  const settings = Object.fromEntries(
    Object.entries(values)
      .map(([name, value]) => [name, value.trim()] as const)
      .filter(([, value]) => value !== ""),
  );
  return JSON.stringify({ settings });
}

/** The hosts a connection's `host` and `hosts` settings name. */
export function connectionHosts(
  settings: readonly ParsedSetting[],
  values: Record<string, string>,
): string[] {
  const hosts = settings.flatMap((setting) => {
    const value = values[setting.name] ?? setting.default ?? "";
    if (setting.kind === "host") return value ? [value] : [];
    if (setting.kind === "hosts") return splitHosts(value);
    return [];
  });
  return [...new Set(hosts)];
}

const ALIAS_PATTERN = /^[a-z][a-z0-9-]{1,62}$/;

/** True when the server accepts `alias` as a connection alias. */
export function isConnectionAlias(alias: string): boolean {
  return ALIAS_PATTERN.test(alias);
}

/** A connection alias made from a display name: lowercase words joined by
 * hyphens, starting with a letter. */
export function connectionAlias(name: string): string {
  const slug = name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63)
    .replace(/-+$/g, "");
  if (isConnectionAlias(slug)) return slug;
  return `connection-${slug}`.slice(0, 63).replace(/-+$/g, "");
}

/** The token exchange of a federated connector. `tokenUrl`, `clientId`, and
 * `audience` can hold `{settings.<name>}` placeholders. */
export interface ParsedFederated {
  exchange: "client_assertion" | "token_exchange";
  tokenUrl: string;
  audience: string;
  clientId?: string;
  scopes: string[];
  /** What the `sub` claim of the signed token identifies. */
  subjectScope: SubjectScope;
  requestedTokenType?: string;
}

export type SubjectScope = "connection" | "profile" | "session";

/** Narrow a free-form subject scope; an absent or unknown value is `connection`. */
export function asSubjectScope(value: unknown): SubjectScope {
  return value === "profile" || value === "session" ? value : "connection";
}

/** ADR 0058: the optional CLI facet a connector drives (display posture). */
export interface ParsedCli {
  /** PATH command names this connector contributes. */
  bins: string[];
  /** `bundled` (shared bundle), `uploaded` (admin-uploaded catalog bundle), `npx`. */
  binSource: "bundled" | "uploaded" | "npx";
  /** uploaded only: the mount_catalog bundle carrying the binary. */
  bundle?: string;
}

/** OAuth acquisition facet — the app-credential org secrets the "Add to X" flow
 * seeds before redirecting (the access token itself is obtained server-side). */
export interface ParsedOauth {
  /** `authorization_code` sends the admin through a consent screen;
   * `client_credentials` grants from the client id and secret alone;
   * `service_account` signs with a sealed service-account key as one
   * principal (the client refs then serve the personal flow only). */
  grant: "authorization_code" | "client_credentials" | "service_account";
  /** Org secret the connect sheet seals the service-account key under. */
  serviceAccountKeyRef?: string;
  clientIdRef: string;
  clientSecretRef: string;
  /** Bot scopes the token exchange requests — drives the Slack app manifest (ADR 0060). */
  scopes: string[];
  /** Org secret for the app's webhook-signing secret, when the provider has an inbound
   * webhook surface (ADR 0060 Slack triggers). Present → the connect flow seals it. */
  signingSecretRef?: string;
  /** Provider copy under the signing-secret field: where the admin finds it. */
  signingSecretHint?: string;
}

export interface ParsedConnectorConfig {
  provider: string;
  credentialSource: CredentialSource;
  hosts: string[];
  display: {
    name: string;
    category: string;
    blurb: string;
    icon: { mono: string; color: string };
    /** Marketplace pin (built-in seeds only); present only when set. */
    featured?: true;
  };
  /** Administrator-set non-secret parameters (e.g. the API host). */
  settings: ParsedSetting[];
  /** inject and federated — one or more headers. */
  injects?: ParsedInject[];
  /** mint only */
  mintKind?: string;
  /** federated only */
  federated?: ParsedFederated;
  /** present when the connector is connected via an OAuth flow (e.g. Slack). */
  oauth?: ParsedOauth;
  capabilities: ParsedCapability[];
  /** ADR 0058: the CLI this connector drives, if any. */
  cli?: ParsedCli;
}

/** One `settings` entry of the raw connector JSON, or nothing when malformed
 * (the orchestrator is the validator; this only shapes what it accepted). */
function parseSetting(raw: unknown): ParsedSetting[] {
  if (typeof raw !== "object" || raw === null) return [];
  const o = raw as Record<string, unknown>;
  if (typeof o.name !== "string" || typeof o.label !== "string") return [];
  if (o.kind !== "host" && o.kind !== "hosts" && o.kind !== "string") return [];
  const common = {
    name: o.name,
    label: o.label,
    ...(typeof o.default === "string" ? { default: o.default } : {}),
    ...(typeof o.hint === "string" ? { hint: o.hint } : {}),
    required: typeof o.required === "boolean" ? o.required : typeof o.default !== "string",
  };
  if (o.kind === "string") {
    return [
      {
        ...common,
        kind: "string",
        options: [],
        ...(typeof o.pattern === "string" ? { pattern: o.pattern } : {}),
      },
    ];
  }
  if (o.kind === "hosts") return [{ ...common, kind: "hosts", options: [] }];
  const options: ParsedSettingOption[] = Array.isArray(o.options)
    ? (o.options as unknown[]).flatMap((opt) => {
        if (typeof opt !== "object" || opt === null) return [];
        const v = opt as Record<string, unknown>;
        return typeof v.value === "string" && typeof v.label === "string"
          ? [{ value: v.value, label: v.label }]
          : [];
      })
    : [];
  const rawCustom = o.custom as Record<string, unknown> | undefined;
  const custom =
    rawCustom && typeof rawCustom.label === "string"
      ? {
          label: rawCustom.label,
          ...(typeof rawCustom.hint === "string" ? { hint: rawCustom.hint } : {}),
        }
      : undefined;
  return [{ ...common, kind: "host", options, ...(custom ? { custom } : {}) }];
}

/** The `credential.federated` block, or nothing when malformed. */
function parseFederated(raw: unknown): ParsedFederated | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const f = raw as Record<string, unknown>;
  if (f.exchange !== "client_assertion" && f.exchange !== "token_exchange") return undefined;
  if (typeof f.tokenUrl !== "string" || typeof f.audience !== "string") return undefined;
  return {
    exchange: f.exchange,
    tokenUrl: f.tokenUrl,
    audience: f.audience,
    ...(typeof f.clientId === "string" ? { clientId: f.clientId } : {}),
    scopes: Array.isArray(f.scopes)
      ? f.scopes.filter((s): s is string => typeof s === "string")
      : [],
    subjectScope: asSubjectScope(f.subjectScope),
    ...(typeof f.requestedTokenType === "string"
      ? { requestedTokenType: f.requestedTokenType }
      : {}),
  };
}

interface RawOp {
  grants?: string[];
  /** Either an HTTP match (`method`/`path`) or a GraphQL match (`operation`/`field`),
   * ADR 0059. Access derives from the method for REST, the operation for GraphQL. */
  match?: { method?: string; path?: string; operation?: string; field?: string };
  asset?: { kind?: string };
}

/**
 * Parse a connector's raw `config_json` (as returned by ListConnectors) into the
 * display + powers + credential posture the admin surfaces render. Display fields
 * default off the provider id exactly as the orchestrator's `parseConnector` does.
 */
export function parseConnectorConfig(configJson: string, provider: string): ParsedConnectorConfig {
  let raw: Record<string, unknown> = {};
  try {
    raw = JSON.parse(configJson) as Record<string, unknown>;
  } catch {
    raw = {};
  }
  const cred = (raw.credential ?? {}) as {
    source?: string;
    injects?: Array<Record<string, string>>;
    mint?: { kind?: string };
    federated?: unknown;
  };
  const credentialSource = asCredentialSource(cred.source);
  const federated = credentialSource === "federated" ? parseFederated(cred.federated) : undefined;
  const oauthRaw = raw.oauth as
    | {
        grant?: unknown;
        clientIdRef?: string;
        clientSecretRef?: string;
        signingSecretRef?: unknown;
        signingSecretHint?: unknown;
        serviceAccountKeyRef?: unknown;
        scopes?: unknown;
      }
    | undefined;
  const oauth: ParsedOauth | undefined =
    oauthRaw?.clientIdRef && oauthRaw?.clientSecretRef
      ? {
          grant:
            oauthRaw.grant === "client_credentials" || oauthRaw.grant === "service_account"
              ? oauthRaw.grant
              : "authorization_code",
          ...(oauthRaw.grant === "service_account" &&
          typeof oauthRaw.serviceAccountKeyRef === "string"
            ? { serviceAccountKeyRef: oauthRaw.serviceAccountKeyRef }
            : {}),
          clientIdRef: oauthRaw.clientIdRef,
          clientSecretRef: oauthRaw.clientSecretRef,
          scopes: Array.isArray(oauthRaw.scopes)
            ? oauthRaw.scopes.filter((s): s is string => typeof s === "string")
            : [],
          ...(typeof oauthRaw.signingSecretRef === "string"
            ? { signingSecretRef: oauthRaw.signingSecretRef }
            : {}),
          ...(typeof oauthRaw.signingSecretHint === "string"
            ? { signingSecretHint: oauthRaw.signingSecretHint }
            : {}),
        }
      : undefined;
  const d = (raw.display ?? {}) as {
    name?: string;
    category?: string;
    blurb?: string;
    icon?: { mono?: string; color?: string };
    featured?: boolean;
  };
  const settings: ParsedSetting[] = Array.isArray(raw.settings)
    ? (raw.settings as unknown[]).flatMap(parseSetting)
    : [];

  const capabilities: ParsedCapability[] = [];
  const seen = new Set<string>();
  for (const op of (raw.operations as RawOp[] | undefined) ?? []) {
    // ADR 0059: a GraphQL op's access derives from its operation type
    // (query → read, mutation/subscription → write); a REST op from its method.
    const access: Access = op.match?.operation
      ? op.match.operation === "query"
        ? "read"
        : "write"
      : accessOf(op.match?.method);
    for (const action of op.grants ?? []) {
      if (seen.has(action)) {
        if (op.asset?.kind) {
          const existing = capabilities.find((c) => c.action === action);
          if (existing && existing.asset === undefined) existing.asset = op.asset.kind;
        }
        continue;
      }
      seen.add(action);
      capabilities.push({
        action,
        access: powerAccess(action, access),
        ...(op.asset?.kind ? { asset: op.asset.kind } : {}),
      });
    }
  }

  const rawCli = raw.cli as Record<string, unknown> | undefined;
  const cli: ParsedCli | undefined =
    rawCli && Array.isArray(rawCli.bins)
      ? {
          bins: (rawCli.bins as unknown[]).filter((b): b is string => typeof b === "string"),
          binSource:
            rawCli.binSource === "uploaded" || rawCli.binSource === "npx"
              ? rawCli.binSource
              : "bundled",
          ...(typeof rawCli.bundle === "string" ? { bundle: rawCli.bundle } : {}),
        }
      : undefined;
  // One stored secret can be rendered under different header spellings on
  // separate first-party hosts (Datadog REST versus Datadog MCP). The connect
  // and rotate sheets collect secrets, not transport aliases, so show each ref
  // once. OAuth headers have no ref and remain distinct by header name.
  const injects: ParsedInject[] = [];
  const seenInjects = new Set<string>();
  for (const inject of cred.injects ?? []) {
    const parsed = {
      header: inject.header ?? "",
      secretRef: inject.secretRef ?? "",
      template: inject.template ?? "{}",
    };
    const key = parsed.secretRef || `header:${parsed.header}`;
    if (seenInjects.has(key)) continue;
    seenInjects.add(key);
    injects.push(parsed);
  }

  return {
    provider,
    credentialSource,
    hosts: Array.isArray(raw.hosts) ? (raw.hosts as string[]) : [],
    display: {
      name: d.name ?? defaultDisplayName(provider),
      category: d.category ?? "Other",
      blurb: d.blurb ?? "",
      icon: {
        mono: d.icon?.mono ?? defaultIconMono(provider),
        color: d.icon?.color ?? defaultIconColor(provider),
      },
      ...(d.featured === true ? { featured: true as const } : {}),
    },
    settings,
    ...(credentialSource === "mint" ? { mintKind: cred.mint?.kind } : { injects }),
    ...(federated ? { federated } : {}),
    ...(oauth ? { oauth } : {}),
    capabilities,
    ...(cli ? { cli } : {}),
  };
}

/**
 * Which credential actions a connected provider's detail page should offer.
 *
 * The rule is about how a credential can physically be changed, not about how
 * it is displayed:
 *
 *   - A **brokered OAuth** inject carries an EMPTY `secretRef`: the token is
 *     held server-side by the broker, never in an org secret. It cannot be
 *     pasted, so the only way to replace it is a fresh consent round-trip.
 *     Re-authorizing is also the only way a provider re-provisions the
 *     resources it creates at install time — Linear mints an OAuth-app webhook
 *     per organization *on authorize*, so an installation that predates the
 *     app's webhook settings silently never has one.
 *   - **Mint** fields and **org-secret** injects are hand-replaceable.
 *   - A **federated** connector stores no credential, so it offers neither.
 *   - A connector may be mixed (a brokered token plus a static key), so these
 *     are independent booleans rather than a single mode.
 *
 * `needs_reconnect` already renders a Reconnect in the page header, so the
 * credential card suppresses its own rather than showing the label twice.
 */
export function credentialActions(input: {
  credentialSource: CredentialSource;
  injects: readonly Pick<ParsedInject, "secretRef">[];
  hasOauth: boolean;
  status: "connected" | "available" | "needs_reconnect";
}): { reconnect: boolean; replace: boolean } {
  switch (input.credentialSource) {
    case "federated":
      return { reconnect: false, replace: false };
    case "mint":
      return { reconnect: false, replace: true };
    case "inject": {
      const brokeredOauth = input.hasOauth && input.injects.some((i) => !i.secretRef);
      return {
        reconnect: brokeredOauth && input.status !== "needs_reconnect",
        replace: input.injects.some((i) => Boolean(i.secretRef)),
      };
    }
  }
}
