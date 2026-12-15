import { describe, expect, test } from "vitest";

import {
  accessOf,
  connectionAlias,
  connectionConfigJson,
  connectionHosts,
  connectionSettingValues,
  powerAccess,
  credentialActions,
  defaultDisplayName,
  defaultIconColor,
  defaultIconMono,
  fallbackIdentity,
  humanizeAction,
  parseConnectorConfig,
  isExactHostname,
  resourceLabel,
  resourceOf,
  settingProblem,
  splitHosts,
  type ParsedSetting,
} from "./connectorModel";
import { ENTRA_GRAPH_CONNECTOR } from "./entra-graph-connector.fixture";

describe("identity defaults (mirror of the orchestrator)", () => {
  test("monogram = first two alphanumerics, uppercased", () => {
    expect(defaultIconMono("github")).toBe("GI");
    expect(defaultIconMono("pager_duty")).toBe("PA");
    expect(defaultIconMono("x")).toBe("X");
  });

  test("display name title-cases the provider id", () => {
    expect(defaultDisplayName("datadog")).toBe("Datadog");
    expect(defaultDisplayName("pager_duty")).toBe("Pager Duty");
  });

  test("default tint is a deterministic hex per provider", () => {
    expect(defaultIconColor("github")).toMatch(/^#[0-9a-f]{6}$/i);
    expect(defaultIconColor("github")).toBe(defaultIconColor("github"));
  });

  test("fallback identity is complete", () => {
    const id = fallbackIdentity("sentry");
    expect(id).toEqual({
      provider: "sentry",
      name: "Sentry",
      category: "Other",
      blurb: "",
      icon: { mono: "SE", color: defaultIconColor("sentry") },
    });
  });
});

describe("display derivations", () => {
  test("powerAccess takes the level a power declares, else the operation's", () => {
    expect(powerAccess("channels:read", "write")).toBe("read");
    expect(powerAccess("issues:write", "read")).toBe("write");
    expect(powerAccess("channels:manage", "read")).toBe("write");
    expect(powerAccess("cloudsql.postgres.connect", "read")).toBe("read");
  });

  test("accessOf reads from the HTTP method", () => {
    expect(accessOf("GET")).toBe("read");
    expect(accessOf("head")).toBe("read");
    expect(accessOf("POST")).toBe("write");
    expect(accessOf(undefined)).toBe("write");
  });

  test("resourceOf strips the read/write suffix", () => {
    expect(resourceOf("pulls:write")).toBe("pulls");
    expect(resourceOf("logs:read")).toBe("logs");
  });

  test("resourceLabel uses the curated map then humanizes", () => {
    expect(resourceLabel("pulls")).toBe("Pull requests");
    expect(resourceLabel("widgets")).toBe("Widgets");
  });

  test("humanizeAction reads slug → 'Verb resource'", () => {
    expect(humanizeAction("issues:write")).toBe("Write issues");
    expect(humanizeAction("contents:read")).toBe("Read contents");
  });
});

describe("parseConnectorConfig", () => {
  const github = JSON.stringify({
    provider: "github",
    protocol: "http",
    display: {
      name: "GitHub",
      category: "Source control",
      blurb: "b",
      icon: { mono: "GH", color: "#1f2328" },
    },
    credential: { source: "mint", mint: { kind: "github_app" } },
    hosts: ["api.github.com"],
    operations: [
      { grants: ["contents:read"], match: { method: "GET", path: "/repos/*/contents/*" } },
      {
        grants: ["pulls:write"],
        match: { method: "POST", path: "/repos/*/pulls" },
        asset: { kind: "pull_request" },
      },
    ],
  });

  test("derives display + powers + mint credential", () => {
    const c = parseConnectorConfig(github, "github");
    expect(c.credentialSource).toBe("mint");
    expect(c.mintKind).toBe("github_app");
    expect(c.hosts).toEqual(["api.github.com"]);
    expect(c.display).toEqual({
      name: "GitHub",
      category: "Source control",
      blurb: "b",
      icon: { mono: "GH", color: "#1f2328" },
    });
    expect(c.capabilities).toEqual([
      { action: "contents:read", access: "read" },
      { action: "pulls:write", access: "write", asset: "pull_request" },
    ]);
  });

  test("ADR 0059: GraphQL op access derives from the operation (query→read, mutation→write)", () => {
    const raw = JSON.stringify({
      provider: "github",
      credential: { source: "mint", mint: { kind: "github_app" } },
      hosts: ["api.github.com"],
      graphqlEndpoint: "/graphql",
      operations: [
        { grants: ["repo:read"], match: { operation: "query", field: "repository" } },
        { grants: ["pulls:write"], match: { operation: "mutation", field: "mergePullRequest" } },
      ],
    });
    const c = parseConnectorConfig(raw, "github");
    expect(c.capabilities).toEqual([
      { action: "repo:read", access: "read" },
      { action: "pulls:write", access: "write" },
    ]);
  });

  test("ADR 0059: a power's REST op (listed first) defines access; its GraphQL op dedupes in", () => {
    // Mirrors github.json: a REST op precedes the GraphQL op under the same power.
    const raw = JSON.stringify({
      provider: "github",
      credential: { source: "mint", mint: { kind: "github_app" } },
      hosts: ["api.github.com"],
      graphqlEndpoint: "/graphql",
      operations: [
        {
          grants: ["pulls:write"],
          match: { method: "POST", path: "/repos/*/pulls" },
          asset: { kind: "pull_request" },
        },
        { grants: ["pulls:write"], match: { operation: "mutation", field: "mergePullRequest" } },
      ],
    });
    const c = parseConnectorConfig(raw, "github");
    expect(c.capabilities).toEqual([
      { action: "pulls:write", access: "write", asset: "pull_request" },
    ]);
  });

  test("defaults display off the provider when absent; inject credential", () => {
    const raw = JSON.stringify({
      provider: "sentry",
      credential: {
        source: "inject",
        injects: [{ header: "Authorization", template: "Bearer {}", secretRef: "sentry-token" }],
      },
      hosts: ["sentry.io"],
      operations: [{ grants: ["issues:read"], match: { method: "GET", path: "/api/0/issues/" } }],
    });
    const c = parseConnectorConfig(raw, "sentry");
    expect(c.credentialSource).toBe("inject");
    expect(c.injects).toEqual([
      { header: "Authorization", template: "Bearer {}", secretRef: "sentry-token" },
    ]);
    expect(c.display.name).toBe("Sentry");
    expect(c.display.icon.mono).toBe("SE");
  });

  test("surfaces ALL injected headers (ADR 0058 multi-credential, e.g. Datadog pup)", () => {
    const raw = JSON.stringify({
      provider: "datadog",
      credential: {
        source: "inject",
        injects: [
          { header: "DD-API-KEY", secretRef: "datadog-api-key", template: "{}" },
          { header: "DD-APPLICATION-KEY", secretRef: "datadog-app-key" },
        ],
      },
      hosts: ["api.datadoghq.com"],
      operations: [{ grants: ["read"], match: { method: "GET", path: "/api/*" } }],
    });
    const c = parseConnectorConfig(raw, "datadog");
    expect(c.injects).toEqual([
      { header: "DD-API-KEY", secretRef: "datadog-api-key", template: "{}" },
      { header: "DD-APPLICATION-KEY", secretRef: "datadog-app-key", template: "{}" },
    ]);
  });

  test("shows one credential per secret when separate hosts use header aliases", () => {
    const raw = {
      provider: "datadog",
      protocol: "http",
      credential: {
        source: "inject",
        injects: [
          { header: "DD-API-KEY", secretRef: "datadog-api-key", hosts: ["api.datadoghq.com"] },
          { header: "DD_API_KEY", secretRef: "datadog-api-key", hosts: ["mcp.datadoghq.com"] },
          {
            header: "DD-APPLICATION-KEY",
            secretRef: "datadog-app-key",
            hosts: ["api.datadoghq.com"],
          },
          {
            header: "DD_APPLICATION_KEY",
            secretRef: "datadog-app-key",
            hosts: ["mcp.datadoghq.com"],
          },
        ],
      },
      hosts: ["api.datadoghq.com", "mcp.datadoghq.com"],
      operations: [],
    };

    expect(parseConnectorConfig(JSON.stringify(raw), "datadog").injects).toEqual([
      { header: "DD-API-KEY", secretRef: "datadog-api-key", template: "{}" },
      { header: "DD-APPLICATION-KEY", secretRef: "datadog-app-key", template: "{}" },
    ]);
  });

  test("malformed JSON yields an empty inject connector (no throw)", () => {
    const c = parseConnectorConfig("{not json", "x");
    expect(c.credentialSource).toBe("inject");
    expect(c.capabilities).toEqual([]);
    expect(c.hosts).toEqual([]);
  });

  test("ADR 0058: parses an uploaded cli facet", () => {
    const raw = JSON.stringify({
      provider: "acme",
      credential: { source: "inject", injects: [{ header: "X-Acme", secretRef: "acme-token" }] },
      hosts: ["api.acme.io"],
      operations: [{ grants: ["read"], match: { method: "GET", path: "/api/*" } }],
      cli: { bins: ["acme"], binSource: "uploaded", bundle: "acme-cli", doc: "Use acme." },
    });
    const c = parseConnectorConfig(raw, "acme");
    expect(c.cli).toEqual({ bins: ["acme"], binSource: "uploaded", bundle: "acme-cli" });
  });

  test("ADR 0058: a connector without a cli facet leaves it undefined", () => {
    const raw = JSON.stringify({ provider: "x", hosts: ["h"], operations: [] });
    expect(parseConnectorConfig(raw, "x").cli).toBeUndefined();
  });

  test("surfaces the OAuth facet's scopes (ADR 0060 Slack app manifest)", () => {
    const raw = JSON.stringify({
      provider: "slack",
      credential: {
        source: "inject",
        injects: [{ header: "Authorization", template: "Bearer {}", secretRef: "slack.bot_token" }],
      },
      hosts: ["slack.com"],
      operations: [],
      oauth: {
        clientIdRef: "slack.client_id",
        clientSecretRef: "slack.client_secret",
        signingSecretRef: "slack.signing_secret",
        signingSecretHint: "Under App Credentials.",
        scopes: ["chat:write", "app_mentions:read"],
      },
    });
    const c = parseConnectorConfig(raw, "slack");
    expect(c.oauth).toEqual({
      grant: "authorization_code",
      clientIdRef: "slack.client_id",
      clientSecretRef: "slack.client_secret",
      signingSecretRef: "slack.signing_secret",
      signingSecretHint: "Under App Credentials.",
      scopes: ["chat:write", "app_mentions:read"],
    });
  });

  test("an OAuth facet without scopes yields an empty scope list + no signing ref (no throw)", () => {
    const raw = JSON.stringify({
      provider: "x",
      hosts: ["h"],
      operations: [],
      oauth: { clientIdRef: "x.client_id", clientSecretRef: "x.client_secret" },
    });
    const c = parseConnectorConfig(raw, "x");
    expect(c.oauth?.scopes).toEqual([]);
    expect(c.oauth?.signingSecretRef).toBeUndefined();
    expect(c.oauth?.grant).toBe("authorization_code");
  });

  test("a service_account facet keeps its grant and key ref", () => {
    const raw = JSON.stringify({
      provider: "google_workspace",
      hosts: ["admin.googleapis.com"],
      operations: [],
      oauth: {
        grant: "service_account",
        serviceAccountKeyRef: "google_workspace.service_account_key",
        clientIdRef: "google_workspace.client_id",
        clientSecretRef: "google_workspace.client_secret",
        scopes: ["a"],
      },
    });
    const c = parseConnectorConfig(raw, "google_workspace");
    expect(c.oauth?.grant).toBe("service_account");
    expect(c.oauth?.serviceAccountKeyRef).toBe("google_workspace.service_account_key");
  });

  test("a client_credentials facet keeps its grant", () => {
    const raw = JSON.stringify({
      provider: "vanta",
      hosts: ["api.vanta.com"],
      operations: [],
      oauth: {
        grant: "client_credentials",
        clientIdRef: "vanta.client_id",
        clientSecretRef: "vanta.client_secret",
      },
    });
    expect(parseConnectorConfig(raw, "vanta").oauth?.grant).toBe("client_credentials");
  });
});

describe("credentialActions", () => {
  const brokered = [{ secretRef: "" }];
  const orgSecret = [{ secretRef: "datadog.api_key" }];

  test("a brokered OAuth token offers Reconnect and NOT Replace", () => {
    // The regression: the detail page offered only "Replace", whose sheet wrote
    // an empty-named org secret and never touched the broker's token.
    expect(
      credentialActions({
        credentialSource: "inject",
        injects: brokered,
        hasOauth: true,
        status: "connected",
      }),
    ).toEqual({ reconnect: true, replace: false });
  });

  test("an org-secret inject offers Replace and NOT Reconnect", () => {
    expect(
      credentialActions({
        credentialSource: "inject",
        injects: orgSecret,
        hasOauth: false,
        status: "connected",
      }),
    ).toEqual({ reconnect: false, replace: true });
  });

  test("a mint credential offers Replace", () => {
    expect(
      credentialActions({
        credentialSource: "mint",
        injects: [],
        hasOauth: false,
        status: "connected",
      }),
    ).toEqual({ reconnect: false, replace: true });
  });

  test("a mixed connector offers both", () => {
    expect(
      credentialActions({
        credentialSource: "inject",
        injects: [...brokered, ...orgSecret],
        hasOauth: true,
        status: "connected",
      }),
    ).toEqual({ reconnect: true, replace: true });
  });

  test("needs_reconnect suppresses the card's Reconnect (the header has one)", () => {
    expect(
      credentialActions({
        credentialSource: "inject",
        injects: brokered,
        hasOauth: true,
        status: "needs_reconnect",
      }).reconnect,
    ).toBe(false);
  });

  test("an empty secretRef without an OAuth facet is not reconnectable", () => {
    // Nothing to authorize against: don't offer a button that dead-ends.
    expect(
      credentialActions({
        credentialSource: "inject",
        injects: brokered,
        hasOauth: false,
        status: "connected",
      }),
    ).toEqual({ reconnect: false, replace: false });
  });
});

describe("parseConnectorConfig — settings facet + featured pin", () => {
  test("shapes the settings the orchestrator accepted and drops malformed entries", () => {
    const cfg = parseConnectorConfig(
      JSON.stringify({
        credential: { source: "inject", injects: [{ header: "Authorization", secretRef: "k" }] },
        display: { name: "Cortex", featured: true },
        settings: [
          {
            name: "api_host",
            label: "API host",
            kind: "host",
            options: [
              { value: "api.getcortexapp.com", label: "US" },
              { value: 7, label: "bad" },
            ],
            custom: { label: "Self-hosted", hint: "h" },
            default: "api.getcortexapp.com",
            hint: "which cortex",
          },
          { name: "nope" },
          "junk",
        ],
      }),
      "cortex",
    );
    expect(cfg.display.featured).toBe(true);
    expect(cfg.settings).toEqual([
      {
        name: "api_host",
        label: "API host",
        kind: "host",
        options: [{ value: "api.getcortexapp.com", label: "US" }],
        custom: { label: "Self-hosted", hint: "h" },
        default: "api.getcortexapp.com",
        hint: "which cortex",
        required: false,
      },
    ]);
  });

  test("a connector without settings parses to an empty list and no featured key", () => {
    const cfg = parseConnectorConfig(
      JSON.stringify({ credential: { source: "mint", mint: { kind: "x" } } }),
      "p",
    );
    expect(cfg.settings).toEqual([]);
    expect("featured" in cfg.display).toBe(false);
  });
});

describe("parseConnectorConfig — federated credential", () => {
  test("parses the example Entra ID connector", () => {
    const cfg = parseConnectorConfig(JSON.stringify(ENTRA_GRAPH_CONNECTOR), "entra_graph");
    expect(cfg.credentialSource).toBe("federated");
    expect(cfg.federated).toEqual({
      exchange: "client_assertion",
      tokenUrl: "https://login.microsoftonline.com/{settings.tenant_id}/oauth2/v2.0/token",
      audience: "api://AzureADTokenExchange",
      clientId: "{settings.client_id}",
      scopes: ["https://graph.microsoft.com/.default"],
      subjectScope: "connection",
    });
    expect(cfg.injects).toEqual([
      { header: "Authorization", secretRef: "", template: "Bearer {}" },
    ]);
    expect(cfg.mintKind).toBeUndefined();
    expect(cfg.display.name).toBe("Microsoft Graph (federated)");
    expect(cfg.settings.map((s) => [s.name, s.kind, s.required, s.pattern])).toEqual([
      ["tenant_id", "string", true, "^[0-9a-fA-F-]{36}$"],
      ["client_id", "string", true, "^[0-9a-fA-F-]{36}$"],
    ]);
    expect(cfg.capabilities).toEqual([{ action: "users:read", access: "read" }]);
  });

  test("an absent or unknown subject scope reads as connection", () => {
    const withScope = (subjectScope?: string) =>
      parseConnectorConfig(
        JSON.stringify({
          credential: {
            source: "federated",
            federated: {
              exchange: "token_exchange",
              tokenUrl: "https://sts.example.com/token",
              audience: "aud",
              ...(subjectScope ? { subjectScope } : {}),
            },
          },
        }),
        "p",
      ).federated?.subjectScope;
    expect(withScope()).toBe("connection");
    expect(withScope("bogus")).toBe("connection");
    expect(withScope("profile")).toBe("profile");
    expect(withScope("session")).toBe("session");
  });

  test("a federated connector is never read as inject", () => {
    const cfg = parseConnectorConfig(JSON.stringify({ credential: { source: "federated" } }), "p");
    expect(cfg.credentialSource).toBe("federated");
    // A malformed block has no federated details, but the source stays.
    expect(cfg.federated).toBeUndefined();
  });

  test("a federated connector offers neither Replace nor Reconnect", () => {
    expect(
      credentialActions({
        credentialSource: "federated",
        injects: [{ secretRef: "" }],
        hasOauth: false,
        status: "connected",
      }),
    ).toEqual({ reconnect: false, replace: false });
  });
});

describe("parseConnectorConfig — setting kinds", () => {
  const parse = (setting: Record<string, unknown>) =>
    parseConnectorConfig(JSON.stringify({ settings: [setting] }), "p").settings;

  test("string: keeps the pattern and is required when it has no default", () => {
    expect(parse({ name: "t", label: "Tenant", kind: "string", pattern: "^a+$" })).toEqual([
      { name: "t", label: "Tenant", kind: "string", options: [], pattern: "^a+$", required: true },
    ]);
  });

  test("string: a default makes it optional unless required says otherwise", () => {
    expect(parse({ name: "t", label: "T", kind: "string", default: "x" })[0]?.required).toBe(false);
    expect(
      parse({ name: "t", label: "T", kind: "string", default: "x", required: true })[0]?.required,
    ).toBe(true);
    expect(parse({ name: "t", label: "T", kind: "string", required: false })[0]?.required).toBe(
      false,
    );
  });

  test("hosts: no options, custom, or pattern", () => {
    expect(
      parse({
        name: "h",
        label: "Hosts",
        kind: "hosts",
        options: [{ value: "a", label: "A" }],
        pattern: "x",
      }),
    ).toEqual([{ name: "h", label: "Hosts", kind: "hosts", options: [], required: true }]);
  });

  test("host: unchanged, and required when it has no default", () => {
    expect(parse({ name: "h", label: "Host", kind: "host", custom: { label: "Other" } })).toEqual([
      {
        name: "h",
        label: "Host",
        kind: "host",
        options: [],
        custom: { label: "Other" },
        required: true,
      },
    ]);
  });

  test("an unknown kind is dropped", () => {
    expect(parse({ name: "x", label: "X", kind: "number" })).toEqual([]);
  });
});

describe("setting validation", () => {
  const string = (over: Partial<ParsedSetting> = {}): ParsedSetting => ({
    name: "s",
    label: "S",
    kind: "string",
    options: [],
    required: true,
    ...over,
  });
  const hosts: ParsedSetting = {
    name: "h",
    label: "H",
    kind: "hosts",
    options: [],
    required: true,
  };

  test("a required empty value is a problem; an optional one is not", () => {
    expect(settingProblem(string(), "  ")).toBe("Required.");
    expect(settingProblem(string({ required: false }), "")).toBeNull();
  });

  test("a cleared setting that has a default is a problem: the server refuses an empty value", () => {
    expect(settingProblem(string({ required: false, default: "x" }), "")).toBe("Required.");
  });

  test("a hosts value names each host once", () => {
    expect(settingProblem(hosts, "a.example.com, A.example.com")).toMatch(/more than once/);
  });

  test("a string value must match the pattern", () => {
    const tenant = string({ pattern: "^[0-9a-fA-F-]{36}$" });
    expect(settingProblem(tenant, "00000000-0000-0000-0000-000000000000")).toBeNull();
    expect(settingProblem(tenant, "not-a-tenant")).toMatch(/expected format/);
  });

  test("an invalid pattern does not block the value (the server validates it)", () => {
    expect(settingProblem(string({ pattern: "(" }), "x")).toBeNull();
  });

  test("each host of a hosts value must be an exact hostname", () => {
    expect(settingProblem(hosts, "a.example.com,b.example.com")).toBeNull();
    expect(settingProblem(hosts, "a.example.com,*.example.com")).toMatch(/\*\.example\.com/);
    expect(settingProblem(hosts, "https://a.example.com")).not.toBeNull();
  });

  test("splitHosts takes commas and whitespace and lowercases", () => {
    expect(splitHosts(" A.example.com, b.example.com\nc.example.com ,, ")).toEqual([
      "a.example.com",
      "b.example.com",
      "c.example.com",
    ]);
  });

  test("isExactHostname rejects ports, wildcards, and bad labels", () => {
    expect(isExactHostname("graph.microsoft.com")).toBe(true);
    expect(isExactHostname("localhost")).toBe(true);
    expect(isExactHostname("a.example.com:443")).toBe(false);
    expect(isExactHostname("*.example.com")).toBe(false);
    expect(isExactHostname("-a.example.com")).toBe(false);
    expect(isExactHostname("a..example.com")).toBe(false);
  });
});

describe("named connection config", () => {
  const settings: ParsedSetting[] = [
    { name: "account", label: "Account", kind: "string", options: [], required: true },
    { name: "endpoints", label: "Endpoints", kind: "hosts", options: [], required: true },
    {
      name: "region_host",
      label: "Region",
      kind: "host",
      options: [],
      default: "eu.example.com",
      required: false,
    },
    { name: "note", label: "Note", kind: "string", options: [], required: false },
  ];

  test("config_json round trip keeps every value and drops empty ones", () => {
    const json = connectionConfigJson({
      account: " reader ",
      endpoints: "a.example.com,b.example.com",
      note: "",
    });
    expect(JSON.parse(json)).toEqual({
      settings: { account: "reader", endpoints: "a.example.com,b.example.com" },
    });
    expect(connectionSettingValues(json)).toEqual({
      account: "reader",
      endpoints: "a.example.com,b.example.com",
    });
  });

  test("a malformed config_json reads as no values", () => {
    expect(connectionSettingValues("")).toEqual({});
    expect(connectionSettingValues("[]")).toEqual({});
    expect(connectionSettingValues('{"settings": ["x"]}')).toEqual({});
    expect(connectionSettingValues('{"settings": {"a": "x", "b": 1}}')).toEqual({ a: "x" });
  });

  test("the hosts of a connection come from its host and hosts settings", () => {
    expect(
      connectionHosts(settings, {
        account: "not.a.host",
        endpoints: "a.example.com,b.example.com,a.example.com",
      }),
    ).toEqual(["a.example.com", "b.example.com", "eu.example.com"]);
  });

  test("an alias made from a name starts with a letter", () => {
    expect(connectionAlias("Production read only")).toBe("production-read-only");
    expect(connectionAlias("2026 staging")).toBe("connection-2026-staging");
    expect(connectionAlias("")).toBe("connection");
  });
});

test("public MCP tools default to write access", () => {
  const c = parseConnectorConfig(
    JSON.stringify({
      credential: { source: "none" },
      operations: [
        { grants: ["lookup"], match: { mcpTool: "find", access: "read" } },
        { grants: ["edit"], match: { mcpTool: "save" } },
      ],
    }),
    "docs",
  );
  expect(c.credentialSource).toBe("none");
  expect(c.capabilities.map((c) => c.access)).toEqual(["read", "write"]);
});
