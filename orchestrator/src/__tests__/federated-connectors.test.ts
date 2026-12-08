/** The `federated` credential source of a connector: parse, settings, resolve, compile, status. */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { hostPatternsOverlap, matchersOverlap } from "../connectors/matchers.ts";
import {
  buildProviderCatalog,
  buildRegistry,
  compileIntegrationPolicy,
  connectorRegistry,
  connectorStatus,
  effectiveHosts,
  parseConnector,
  resolveConnectorFederated,
  resolveSettings,
  settingsComplete,
  validateSettingValue,
  type Connector,
  type IntegrationInjectJson,
  renderInjectHeaders,
} from "../connectors/registry.ts";

const TENANT = "11111111-2222-3333-4444-555555555555";
const CLIENT = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const SETTINGS = { tenant_id: TENANT, client_id: CLIENT };

const entraRaw = JSON.parse(
  readFileSync(join(import.meta.dir, "../connectors/examples/entra-graph.json"), "utf8"),
) as Record<string, unknown> & { credential: Record<string, unknown>; settings: unknown[] };

/** The example connector with `credential.federated` fields replaced. */
function withFederated(over: Record<string, unknown>, rest: Record<string, unknown> = {}): unknown {
  return {
    ...entraRaw,
    ...rest,
    credential: {
      ...entraRaw.credential,
      federated: { ...(entraRaw.credential.federated as object), ...over },
    },
  };
}

function inject(over: Partial<IntegrationInjectJson>): IntegrationInjectJson {
  return {
    hosts: ["api.example.com"],
    header_name: "Authorization",
    header_template: "Bearer {}",
    secret_ref: "",
    mint_source: null,
    methods: [],
    path_globs: [],
    graphql_operation: "",
    graphql_field: "",
    ...over,
  };
}

describe("parse", () => {
  test("the example connector parses", () => {
    const c = parseConnector(entraRaw, "entra");
    expect(c.credential).toEqual({
      source: "federated",
      federated: {
        exchange: "client_assertion",
        tokenUrl: "https://login.microsoftonline.com/{settings.tenant_id}/oauth2/v2.0/token",
        audience: "api://AzureADTokenExchange",
        clientId: "{settings.client_id}",
        scopes: ["https://graph.microsoft.com/.default"],
        subjectScope: "connection",
      },
      injects: [{ header: "Authorization", template: "Bearer {}" }],
    });
  });

  test("the subject scope defaults to connection and is a closed set", () => {
    const { subjectScope: _dropped, ...federated } = entraRaw.credential.federated as Record<string, unknown>;
    const c = parseConnector(
      { ...entraRaw, credential: { ...entraRaw.credential, federated } },
      "entra",
    );
    expect(c.credential.source === "federated" && c.credential.federated.subjectScope).toBe("connection");
    expect(() => parseConnector(withFederated({ subjectScope: "user:{settings.tenant_id}" }), "t")).toThrow(
      /"subjectScope" must be one of connection, profile, session/,
    );
  });

  test.each([
    ["an unknown exchange", { exchange: "password" }, /"exchange" must be/],
    ["a client assertion without a client id", { clientId: undefined }, /"clientId" must be a string/],
    ["a client id on a token exchange", { exchange: "token_exchange" }, /"clientId" applies to/],
    ["an http token URL", { tokenUrl: "http://login.example.com/token" }, /"tokenUrl" must use https/],
    ["credentials in the token URL", { tokenUrl: "https://u:p@login.example.com/token" }, /must not carry credentials/],
    ["a loopback token URL", { tokenUrl: "https://127.0.0.1/token" }, /not a public address/],
    ["whitespace in the token URL", { tokenUrl: "https://login.example.com/to ken" }, /whitespace or control/],
    ["an undeclared setting", { audience: "{settings.nope}" }, /not a declared setting/],
    ["a stray brace", { audience: "api://{tenant}" }, /only in a \{settings\.<name>\} placeholder/],
    [
      "a placeholder inside the host",
      { tokenUrl: "https://{settings.tenant_id}.example.com/token" },
      /the host of "tokenUrl" must be literal or exactly one/,
    ],
    [
      "a string setting as the host",
      { tokenUrl: "https://{settings.tenant_id}/token" },
      /the host of "tokenUrl" must be literal or exactly one/,
    ],
    [
      "a token endpoint on a connector host",
      { tokenUrl: "https://graph.microsoft.com/token" },
      /must not be a host of the connector/,
    ],
    ["a requested token type on a client assertion", { requestedTokenType: "urn:x" }, /"requestedTokenType" applies to/],
  ] as Array<[string, Record<string, unknown>, RegExp]>)("rejects %s", (_label, over, message) => {
    expect(() => parseConnector(withFederated(over), "t")).toThrow(message);
  });

  test("a token endpoint under a wildcard connector host is rejected", () => {
    expect(() =>
      parseConnector(
        withFederated({ tokenUrl: "https://login.contoso.example/token" }, { hosts: ["*.contoso.example"] }),
        "t",
      ),
    ).toThrow(/must not be a host of the connector/);
  });

  test("only a federated connector can have named connections", () => {
    const named = parseConnector({ ...entraRaw, connectionModel: "named" }, "t");
    expect(named.connectionModel).toBe("named");
    // A connector with one connection does not carry the field.
    expect(parseConnector(entraRaw, "t").connectionModel).toBeUndefined();
    expect(parseConnector({ ...entraRaw, connectionModel: "singleton" }, "t").connectionModel).toBeUndefined();

    expect(() => parseConnector({ ...entraRaw, connectionModel: "many" }, "t")).toThrow(
      /"connectionModel" must be "singleton" or "named"/,
    );
    for (const credential of [
      { source: "inject", injects: [{ header: "Authorization", secretRef: "graph.token" }] },
      { source: "mint", mint: { kind: "github_app" } },
    ]) {
      expect(() =>
        parseConnector({ ...entraRaw, connectionModel: "named", credential }, "t"),
      ).toThrow(/a "named" connector must use "credential.source": "federated"/);
    }
  });

  test("the built-in gcp connector is named and resolves its exchange from a connection's settings", () => {
    const gcp = connectorRegistry().get("gcp");
    expect(gcp?.connectionModel).toBe("named");
    if (gcp?.credential.source !== "federated") throw new Error("gcp is not a federated connector");
    // The token endpoint is not a host of the connector: its reach is each
    // connection's endpoint list.
    expect(gcp.hosts).toEqual([]);
    const provider =
      "//iam.googleapis.com/projects/123/locations/global/workloadIdentityPools/engrams/providers/prod";
    const settings = {
      workload_identity_provider: provider,
      service_account_email: "reader@customer.iam.gserviceaccount.com",
      endpoints: "compute.googleapis.com",
    };
    expect(resolveConnectorFederated(gcp, settings)).toEqual({
      exchange: "token_exchange",
      tokenUrl: "https://sts.googleapis.com/v1/token",
      audience: provider,
      scopes: ["https://www.googleapis.com/auth/cloud-platform"],
      subjectScope: "session",
    });
    // The setting patterns refuse what the stored config refuses.
    const setting = (name: string) => gcp.settings?.find((entry) => entry.name === name);
    expect(validateSettingValue(setting("workload_identity_provider")!, "projects/123/providers/prod")).not.toBeNull();
    expect(validateSettingValue(setting("service_account_email")!, "reader@gmail.com")).not.toBeNull();
    expect(validateSettingValue(setting("cloud_sql_postgres_instance")!, "https://sqladmin.googleapis.com"))
      .not.toBeNull();
    expect(setting("cloud_sql_postgres_instance")?.required).toBe(false);
  });

  test("a federated connector carries no secret, no oauth facet, and no user credential", () => {
    const withCredential = (over: Record<string, unknown>) => ({
      ...entraRaw,
      credential: { ...entraRaw.credential, ...over },
    });
    expect(() =>
      parseConnector(
        withCredential({ injects: [{ header: "Authorization", secretRef: "entra.secret" }] }),
        "t",
      ),
    ).toThrow(/stores no secret/);
    expect(() => parseConnector(withCredential({ injects: [] }), "t")).toThrow(/"credential.injects" must be a non-empty/);
    expect(() =>
      parseConnector({ ...entraRaw, userCredential: { token: { hint: "Paste a token." } } }, "t"),
    ).toThrow(/has no user-scoped credential/);
    expect(() =>
      parseConnector(
        {
          ...entraRaw,
          oauth: {
            authorizeUrl: "https://graph.microsoft.com/authorize",
            tokenUrl: "https://graph.microsoft.com/token",
            clientIdRef: "a",
            clientSecretRef: "b",
            scopes: ["user.read"],
          },
        },
        "t",
      ),
    ).toThrow(/an "oauth" connector must use "credential.source": "inject"/);
  });

  test("a host setting can be the whole token host, and a hosts setting can supply the hosts", () => {
    const c = parseConnector(
      {
        ...entraRaw,
        hosts: [],
        credential: {
          source: "federated",
          federated: {
            exchange: "token_exchange",
            tokenUrl: "https://{settings.sts_host}/v1/token",
            audience: "vault",
          },
          injects: [{ header: "X-Vault-Token" }],
        },
        settings: [
          { name: "sts_host", label: "STS host", kind: "host", custom: { label: "Host" } },
          { name: "api_hosts", label: "API hosts", kind: "hosts" },
        ],
      },
      "vault",
    );
    const stored = { sts_host: "sts.example.com", api_hosts: "a.example.com,b.example.com" };
    // The setting that names the token endpoint is not a host of the connector.
    expect(effectiveHosts(c, resolveSettings(c, stored))).toEqual(["a.example.com", "b.example.com"]);
    expect(resolveConnectorFederated(c, stored)?.tokenUrl).toBe("https://sts.example.com/v1/token");
    // A token host that is also one of the API hosts is refused.
    expect(() =>
      resolveConnectorFederated(c, { ...stored, api_hosts: "sts.example.com" }),
    ).toThrow(/must not be a host of the connector/);
  });

  test("a token URL cannot name a connector host with a trailing dot, or move up its path", () => {
    expect(() =>
      parseConnector(withFederated({ tokenUrl: "https://graph.microsoft.com./token" }), "t"),
    ).toThrow(/must not end with a dot/);
    expect(() =>
      resolveConnectorFederated(
        parseConnector(withFederated({ tokenUrl: "https://login.example.org/{settings.tenant_id}/token" }, {
          settings: [
            { name: "tenant_id", label: "Tenant", kind: "string" },
            { name: "client_id", label: "Client", kind: "string" },
          ],
        }), "t"),
        { tenant_id: "..", client_id: CLIENT },
      ),
    ).toThrow(/cannot be a part of the token URL/);
    // A value that completes an encoded dot segment ("%" + "2e" + "%2e").
    expect(() =>
      resolveConnectorFederated(
        parseConnector(withFederated({ tokenUrl: "https://login.example.org/tenant/%{settings.tenant_id}%2e/token" }, {
          settings: [
            { name: "tenant_id", label: "Tenant", kind: "string" },
            { name: "client_id", label: "Client", kind: "string" },
          ],
        }), "t"),
        { tenant_id: "2e", client_id: CLIENT },
      ),
    ).toThrow(/change the path of the token URL/);
  });
});

describe("settings kinds", () => {
  const c = parseConnector(
    {
      ...entraRaw,
      settings: [
        ...entraRaw.settings,
        { name: "extra_hosts", label: "Extra hosts", kind: "hosts", required: false },
        { name: "note", label: "Note", kind: "string", default: "none" },
      ],
    },
    "entra",
  );
  const [tenant, , extraHosts] = c.settings!;

  test("a string value must match its pattern", () => {
    expect(validateSettingValue(tenant!, TENANT)).toBeNull();
    expect(validateSettingValue(tenant!, "contoso")).toBe("does not have the expected form");
    expect(validateSettingValue(tenant!, "")).toBe("must not be empty");
    expect(validateSettingValue(c.settings![3]!, "line\nbreak")).toBe("must not contain control characters");
  });

  test("a hosts value is exact hostnames joined by commas", () => {
    expect(validateSettingValue(extraHosts!, "a.example.com,b.example.com")).toBeNull();
    expect(validateSettingValue(extraHosts!, "a.example.com, b.example.com")).toMatch(/no whitespace/);
    expect(validateSettingValue(extraHosts!, "*.example.com")).toMatch(/exact hostname/);
    expect(validateSettingValue(extraHosts!, "a.example.com,a.example.com")).toBe("must not repeat a host");
    expect(validateSettingValue(extraHosts!, "a.example.com,")).toMatch(/non-empty hostname/);
  });

  test("only a required setting blocks completeness", () => {
    expect(settingsComplete(c, {})).toBe(false);
    expect(settingsComplete(c, SETTINGS)).toBe(true);
  });

  test("malformed setting declarations are rejected", () => {
    const withSetting = (setting: Record<string, unknown>) =>
      parseConnector({ ...entraRaw, settings: [...entraRaw.settings, setting] }, "t");
    expect(() => withSetting({ name: "x", label: "X", kind: "text" })).toThrow(/"kind" must be "host", "hosts", or "string"/);
    expect(() => withSetting({ name: "x", label: "X", kind: "string", pattern: "(" })).toThrow(/not a valid regular expression/);
    expect(() => withSetting({ name: "x", label: "X", kind: "hosts", pattern: "a" })).toThrow(/"pattern" applies to a "string"/);
    expect(() => withSetting({ name: "x", label: "X", kind: "string", options: [] })).toThrow(/apply to a "host" setting only/);
    expect(() => withSetting({ name: "x", label: "X", kind: "string", required: "yes" })).toThrow(/"required" must be a boolean/);
    expect(() =>
      parseConnector(withFederated({ audience: "{settings.many}" }, {
        settings: [...entraRaw.settings, { name: "many", label: "Many", kind: "hosts" }],
      }), "t"),
    ).toThrow(/holds more than one value/);
  });
});

describe("resolve", () => {
  const c = parseConnector(entraRaw, "entra");

  test("placeholders take the connection's settings", () => {
    expect(resolveConnectorFederated(c, SETTINGS)).toEqual({
      exchange: "client_assertion",
      tokenUrl: `https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/token`,
      audience: "api://AzureADTokenExchange",
      clientId: CLIENT,
      scopes: ["https://graph.microsoft.com/.default"],
      subjectScope: "connection",
    });
  });

  test("a value in the path is encoded as one segment", () => {
    const loose = parseConnector(
      { ...entraRaw, settings: [{ name: "tenant_id", label: "T", kind: "string" }, entraRaw.settings[1]] },
      "entra",
    );
    expect(resolveConnectorFederated(loose, { ...SETTINGS, tenant_id: "a/b?c#d" })?.tokenUrl).toBe(
      "https://login.microsoftonline.com/a%2Fb%3Fc%23d/oauth2/v2.0/token",
    );
  });

  test("a missing or invalid setting does not resolve", () => {
    expect(() => resolveConnectorFederated(c, { tenant_id: TENANT })).toThrow(/the setting "client_id" has no value/);
    // A stored value that no longer validates is dropped, so it is missing.
    expect(() => resolveConnectorFederated(c, { ...SETTINGS, tenant_id: "contoso" })).toThrow(/"tenant_id" has no value/);
  });

  test("another credential source resolves to null", () => {
    const plain = parseConnector(
      {
        provider: "acme",
        protocol: "http",
        hosts: ["api.acme.test"],
        credential: { source: "inject", injects: [{ header: "Authorization", secretRef: "acme.key" }] },
        operations: [],
      },
      "acme",
    );
    expect(resolveConnectorFederated(plain, {})).toBeNull();
  });
});

describe("compile", () => {
  const entra = parseConnector(entraRaw, "entra");
  const grant = (provider: string, connectionId: string, settings?: Record<string, string>) => ({
    connectionId,
    provider,
    operation: "users:read",
    resourceConstraints: [],
    ...(settings ? { settings } : {}),
  });

  test("a federated grant emits its header with the federated source and opens no allow-list host", () => {
    const policy = compileIntegrationPolicy([grant("entra_graph", "conn-entra", SETTINGS)], buildRegistry([entra]));
    expect(policy.injects).toEqual([
      {
        hosts: ["graph.microsoft.com"],
        header_name: "Authorization",
        header_template: "Bearer {}",
        secret_ref: "",
        mint_source: { federated: { connection_id: "conn-entra", provider: "entra_graph" } },
        methods: ["GET"],
        path_globs: ["/v1.0/users*"],
        graphql_operation: "",
        graphql_field: "",
      },
    ]);
    expect(policy.network.allow_hosts).toEqual([]);
    // The token endpoint is never a session host.
    expect(JSON.stringify(policy)).not.toContain("login.microsoftonline.com");
  });

  test("a connection whose exchange does not resolve gets no entry", () => {
    const policy = compileIntegrationPolicy([grant("entra_graph", "conn-entra")], buildRegistry([entra]));
    expect(policy.injects).toEqual([]);
    expect(policy.network.allow_hosts).toEqual([]);
  });

  const other = (path: string): Connector =>
    parseConnector(
      {
        provider: "graph_static",
        protocol: "http",
        hosts: ["graph.microsoft.com"],
        credential: { source: "inject", injects: [{ header: "Authorization", secretRef: "graph.token" }] },
        operations: [{ grants: ["users:read"], match: { method: "GET", path } }],
      },
      "graph_static",
    );

  test("an entry of another connection that shares a request is refused", () => {
    expect(() =>
      compileIntegrationPolicy(
        [grant("entra_graph", "conn-entra", SETTINGS), grant("graph_static", "conn-static")],
        buildRegistry([entra, other("/v1.0/users/*/manager")]),
      ),
    ).toThrow(
      'the integrations "entra_graph" and "graph_static" select different credentials for the same requests to graph.microsoft.com',
    );
  });

  test("a compile whose policy the caller replaces does not run the check", () => {
    const policy = compileIntegrationPolicy(
      [grant("entra_graph", "conn-entra", SETTINGS), grant("graph_static", "conn-static")],
      buildRegistry([entra, other("/v1.0/users/*/manager")]),
      { skipCredentialConflictCheck: true },
    );
    expect(policy.injects).toHaveLength(2);
  });

  test("a header template gets the token at every placeholder, and the token is literal", () => {
    const injects = [{ header: "X-Pair", template: "{}:{}" }];
    expect(renderInjectHeaders(injects, "h", "a$&b")).toEqual({ "X-Pair": "a$&b:a$&b" });
  });

  test("an entry of another connection on other paths is accepted", () => {
    const policy = compileIntegrationPolicy(
      [grant("entra_graph", "conn-entra", SETTINGS), grant("graph_static", "conn-static")],
      buildRegistry([entra, other("/v1.0/groups*")]),
    );
    expect(policy.injects).toHaveLength(2);
    // The static connector still opens its host.
    expect(policy.network.allow_hosts).toEqual(["graph.microsoft.com"]);
  });
});

describe("request overlap", () => {
  test.each([
    ["/v1.0/users*", "/v1.0/users/1/manager", true],
    ["/v1.0/users*", "/v1.0/groups*", false],
    ["/repos/*/pulls", "/repos/o/r/pulls", true],
    ["/repos/*/pulls", "/repos/o/r/issues", false],
    ["/a*", "*z", true],
    ["/exact", "/exact", true],
    ["/exact", "/exact/more", false],
    ["segment-path:/v3/projects/*/timeSeries", "segment-path:/v3/projects/prod/timeSeries", true],
    ["segment-path:/v3/projects/*", "segment-path:/v3/projects/a/b", false],
    // A plain glob matches the query string too; a segment-path glob ignores it.
    ["segment-path:/v3/projects/prod", "/v3/projects/prod?alt=json", true],
    // The star of a segment glob stops at "/"; the star of a plain glob does not.
    ["segment-path:/v3/projects/*", "/v3/projects/a/b", false],
    ["segment-path:/v3/projects/*", "/v3/projects/a*", true],
    // Through the query string: /v3/projects/x?y/b.
    ["segment-path:/v3/projects/*", "/v3/*/b", true],
    // /v3/projects/b.
    ["segment:/v3/projects/*", "/v3/*/b", true],
    ["segment:/v3/projects/*", "/v3/*/b/c", false],
    ["segment-path:/v3/projects/*", "/v3/projects/a?x=/b", true],
    ["segment:/v3/*", "/v3/a?x=1", true],
    ["segment:/v3/*", "/v3/a/b", false],
    ["segment-path:/v3/projects/*", "/v4/*", false],
    ["segment:/v3/*/x", "/v3/a/x", true],
  ] as Array<[string, string, boolean]>)("%s and %s: %p", (a, b, overlap) => {
    const left = inject({ path_globs: [a] });
    const right = inject({ path_globs: [b] });
    expect(matchersOverlap(left, right)).toBe(overlap);
    expect(matchersOverlap(right, left)).toBe(overlap);
  });

  test("methods must share a member, and an empty list is every method or path", () => {
    expect(matchersOverlap(inject({ methods: ["GET"] }), inject({ methods: ["POST"] }))).toBe(false);
    expect(matchersOverlap(inject({ methods: ["GET"] }), inject({ methods: [] }))).toBe(true);
    expect(matchersOverlap(inject({ path_globs: ["/a"] }), inject({ path_globs: [] }))).toBe(true);
  });

  test("host patterns overlap when one covers the other", () => {
    expect(hostPatternsOverlap("api.example.com", "api.example.com")).toBe(true);
    expect(hostPatternsOverlap("*.example.com", "api.example.com")).toBe(true);
    expect(hostPatternsOverlap("api.example.com", "*.example.com")).toBe(true);
    // The star is one label, so the two patterns share no hostname.
    expect(hostPatternsOverlap("*.example.com", "*.eu.example.com")).toBe(false);
    expect(hostPatternsOverlap("*.example.com", "a.eu.example.com")).toBe(false);
    expect(hostPatternsOverlap("*.example.com", "*.example.com")).toBe(true);
    expect(hostPatternsOverlap("*.example.com", "example.com")).toBe(false);
    expect(hostPatternsOverlap("*.example.com", "api.example.org")).toBe(false);
  });
});

describe("status and catalog", () => {
  const c = parseConnector(entraRaw, "entra");

  test("connected needs a reachable issuer and settings that resolve", () => {
    const status = (settings: Record<string, string>, issuerReady: boolean) =>
      connectorStatus(c, new Set(), [], undefined, settings, issuerReady);
    expect(status(SETTINGS, true)).toBe("connected");
    expect(status(SETTINGS, false)).toBe("available");
    expect(status({ tenant_id: TENANT }, true)).toBe("available");
  });

  test("the catalog reports the federated source", () => {
    const [entry] = buildProviderCatalog(buildRegistry([c]));
    expect(entry?.credentialSource).toBe("federated");
    expect(entry?.hosts).toEqual(["graph.microsoft.com"]);
    expect(entry?.connectionModel).toBe("singleton");
  });

  test("the catalog reports the connection model of a named connector", () => {
    const named = parseConnector({ ...entraRaw, connectionModel: "named" }, "entra");
    const [entry] = buildProviderCatalog(buildRegistry([named]));
    expect(entry?.connectionModel).toBe("named");
    expect(entry?.capabilities).toEqual([{ action: "users:read", access: "read" }]);
  });
});
