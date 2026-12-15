import { policyFor as compileConnectionPolicy } from "./projections.ts";
/**
 * ADR 0056 (B′): connector parsing + the capability→IntegrationPolicy compile.
 *
 * Covers the pure functions (parseConnector / buildRegistry / parseCapability /
 * grantsCapability / compileIntegrationPolicy) with hand-built registries, plus
 * a smoke check that the real on-disk connectors (datadog, github) load.
 */

import { expect, test, describe } from "bun:test";

import { loadEventSample } from "../connectors/samples.ts";
import {
  parseConnector,
  buildRegistry,
  parseCapability,
  grantsCapability,
  isGraphqlMatch,
  compileCliIntegrations,
  INTEGRATIONS_CLI_BUNDLE,
  policyHasContent,
  connectorRegistry,
  loadRegistry,
  connectorStatus,
  buildProviderCatalog,
  powerAccess,
  defaultDisplayName,
  defaultIconMono,
  effectiveHosts,
  resolveSettings,
  validateSettingValue,
  storedSettingsOf,
  type Connector,
  type IntegrationGrantSelection,
  type SessionPolicyInputs,
} from "../connectors/registry.ts";

function compileIntegrationPolicy(
  capabilities: string[],
  registry?: Map<string, Connector>,
  inputs?: SessionPolicyInputs,
) {
  const grants: IntegrationGrantSelection[] = capabilities.flatMap((value) => {
    const capability = parseCapability(value);
    if (!capability) return [];
    return [{
      connectionId: `test-${capability.provider}`,
      provider: capability.provider,
      operation: capability.action,
      resourceConstraints: capability.resource ? [capability.resource] : [],
    }];
  });
  return compileConnectionPolicy(grants, registry, inputs);
}

const datadogRaw = {
  provider: "datadog",
  protocol: "http",
  credential: { source: "inject", injects: [{ header: "DD-API-KEY", secretRef: "datadog-api-key", template: "{}" }] },
  hosts: ["api.datadoghq.com"],
  operations: [
    { grants: ["logs:read"], match: { method: "GET", path: "/api/v2/logs/events*" } },
  ],
};

const githubRaw = {
  provider: "github",
  protocol: "http",
  credential: { source: "mint", mint: { kind: "github_app" } },
  hosts: ["api.github.com"],
  operations: [
    { grants: ["issues:write"], match: { method: "POST", path: "/repos/*/issues" } },
  ],
};

// ADR 0059: a connector mixing REST + GraphQL operations under shared powers.
const githubGraphqlRaw = {
  provider: "github",
  protocol: "http",
  credential: { source: "mint", mint: { kind: "github_app" } },
  hosts: ["api.github.com"],
  graphqlEndpoint: "/graphql",
  operations: [
    { grants: ["pulls:write"], match: { method: "POST", path: "/repos/*/pulls" } },
    { grants: ["pulls:write"], match: { operation: "mutation", field: "mergePullRequest" } },
    {
      grants: ["issues:write"],
      match: { operation: "mutation", field: "createIssue" },
      asset: {
        kind: "issue",
        surface: "asset",
        success: { noGraphqlErrors: true },
        // GraphQL parity: `title` is a fallback chain (response-first, request
        // variables as the supplement); the number is derived from the returned
        // URL when the client didn't select it.
        data: {
          id: "$.resp.data.createIssue.issue.id",
          title: ["$.resp.data.createIssue.issue.title", "$.vars.input.title"],
        },
        fetchable: { external: "$.resp.data.createIssue.issue.url" },
        urlFallback: {
          pattern: "https://github.com/{owner}/{name}/issues/{number:int}",
          fields: { number: "{number}" },
        },
      },
    },
  ],
};

function registryOf(...raws: unknown[]): Map<string, Connector> {
  return buildRegistry(raws.map((r, i) => parseConnector(r, `t${i}`)));
}

describe("parseConnector", () => {
  test("accepts an inject connector", () => {
    const c = parseConnector(datadogRaw, "datadog");
    expect(c.provider).toBe("datadog");
    expect(c.credential.source).toBe("inject");
    if (c.credential.source === "inject") {
      expect(c.credential.injects[0]!.header).toBe("DD-API-KEY");
      expect(c.credential.injects[0]!.secretRef).toBe("datadog-api-key");
    }
  });

  test("accepts a mint connector", () => {
    const c = parseConnector(githubRaw, "github");
    expect(c.credential.source).toBe("mint");
  });

  test("parses a bounded declarative webhook facet", () => {
    const c = parseConnector(
      {
        ...githubRaw,
        webhook: {
          verificationScheme: "github_hmac_sha256",
          events: [{ key: "issues.opened", label: "Issue opened" }],
          aliases: [
            { path: "issue.title", alias: "issue.title" },
            { path: "sender.login", alias: "actor.login" },
          ],
        },
      },
      "github",
    );
    expect(c.webhook).toEqual({
      verificationScheme: "github_hmac_sha256",
      events: [{ key: "issues.opened", label: "Issue opened" }],
      aliases: [
        { path: "issue.title", alias: "issue.title" },
        { path: "sender.login", alias: "actor.login" },
      ],
    });
  });

  test("rejects invalid webhook facet shapes and drops non-allowlisted fields", () => {
    expect(() =>
      parseConnector(
        {
          ...githubRaw,
          webhook: {
            verificationScheme: "module_ref",
            events: [],
            aliases: [],
            mapper: "./mapper.ts",
          },
        },
        "custom",
      ),
    ).toThrow(/verificationScheme/);

    const withModuleReference = parseConnector(
      {
        ...githubRaw,
        webhook: {
          verificationScheme: "github_hmac_sha256",
          events: [],
          aliases: [],
          mapper: "./mapper.ts",
        },
      },
      "custom",
    );
    expect(Object.keys(withModuleReference.webhook ?? {}).sort()).toEqual([
      "aliases",
      "events",
      "verificationScheme",
    ]);

    expect(() =>
      parseConnector(
        {
          ...githubRaw,
          webhook: {
            verificationScheme: "github_hmac_sha256",
            events: [],
            aliases: [{ path: "issue.title", alias: "raw.issue" }],
          },
        },
        "custom",
      ),
    ).toThrow(/event.raw/);

    for (const alias of ["__proto__.polluted", "constructor.prototype.polluted"]) {
      expect(() =>
        parseConnector(
          {
            ...githubRaw,
            webhook: {
              verificationScheme: "github_hmac_sha256",
              events: [],
              aliases: [{ path: "issue.title", alias }],
            },
          },
          "custom",
        ),
      ).toThrow(/alias/);
    }

    expect(() =>
      parseConnector(
        {
          ...githubRaw,
          webhook: {
            verificationScheme: "github_hmac_sha256",
            events: [{ key: `issue.${"x".repeat(200)}`, label: "Too long" }],
            aliases: [],
          },
        },
        "custom",
      ),
    ).toThrow(/key/);

    expect(() =>
      parseConnector(
        {
          ...githubRaw,
          webhook: {
            verificationScheme: "github_hmac_sha256",
            events: [],
            aliases: [
              { path: "issue", alias: "issue" },
              { path: "issue.title", alias: "issue.title" },
            ],
          },
        },
        "custom",
      ),
    ).toThrow(/conflicts/);
  });

  test("rejects a non-http protocol", () => {
    expect(() => parseConnector({ ...datadogRaw, protocol: "grpc" }, "x")).toThrow(/protocol/);
  });

  test("accepts an optional test probe path (ADR 0058)", () => {
    const c = parseConnector({ ...datadogRaw, test: { path: "/api/v1/dashboard" } }, "datadog");
    expect(c.test?.path).toBe("/api/v1/dashboard");
  });

  test("a connector without a test facet leaves it undefined (default `/` coord-side)", () => {
    expect(parseConnector(datadogRaw, "datadog").test).toBeUndefined();
  });

  test("rejects a test path that does not start with /", () => {
    expect(() => parseConnector({ ...datadogRaw, test: { path: "api/v1/dashboard" } }, "x")).toThrow(/test.path/);
  });

  test("rejects inject without a header", () => {
    const bad = { ...datadogRaw, credential: { source: "inject", injects: [{ secretRef: "r" }] } };
    expect(() => parseConnector(bad, "x")).toThrow(/header/);
  });

  test("rejects an inject credential with an empty injects array", () => {
    const bad = { ...datadogRaw, credential: { source: "inject", injects: [] } };
    expect(() => parseConnector(bad, "x")).toThrow(/non-empty array/);
  });

  test("rejects an inject header scoped outside the connector hosts", () => {
    const bad = {
      ...datadogRaw,
      credential: {
        source: "inject",
        injects: [
          {
            header: "DD_API_KEY",
            secretRef: "datadog-api-key",
            hosts: ["mcp.datadoghq.com"],
          },
        ],
      },
    };
    expect(() => parseConnector(bad, "datadog")).toThrow(/must also appear in the connector's top-level hosts/);
  });

  test("rejects a mint without a kind", () => {
    const bad = { ...githubRaw, credential: { source: "mint", mint: {} } };
    expect(() => parseConnector(bad, "x")).toThrow(/mint.kind/);
  });

  test("rejects an unknown credential source", () => {
    const bad = { ...datadogRaw, credential: { source: "bogus" } };
    expect(() => parseConnector(bad, "x")).toThrow(/credential.source/);
  });

  test("rejects empty hosts", () => {
    expect(() => parseConnector({ ...datadogRaw, hosts: [] }, "x")).toThrow(/hosts/);
  });

  test("rejects an operation without grants", () => {
    const bad = { ...datadogRaw, operations: [{ match: { method: "GET" } }] };
    expect(() => parseConnector(bad, "x")).toThrow(/grants/);
  });

  test("rejects a bad asset surface", () => {
    const bad = {
      ...datadogRaw,
      operations: [{ grants: ["logs:read"], asset: { kind: "k", surface: "weird" } }],
    };
    expect(() => parseConnector(bad, "x")).toThrow(/surface/);
  });

  test("rejects malformed asset data extractor values", () => {
    const withData = (data: unknown) => ({
      ...datadogRaw,
      operations: [{ grants: ["logs:read"], asset: { kind: "k", surface: "asset", data } }],
    });
    expect(() => parseConnector(withData({ f: [] }), "x")).toThrow(/asset\.data\.f/);
    expect(() => parseConnector(withData({ f: [42] }), "x")).toThrow(/asset\.data\.f/);
    expect(() => parseConnector(withData({ f: "" }), "x")).toThrow(/asset\.data\.f/);
    // Both the single-path and chain forms parse.
    const c = parseConnector(withData({ a: "$.resp.a", b: ["$.resp.b", "$.vars.b"] }), "x");
    expect(c.operations[0]!.asset?.data).toEqual({ a: "$.resp.a", b: ["$.resp.b", "$.vars.b"] });
  });

  test("rejects a urlFallback with a bad pattern or an undeclared capture", () => {
    const withFallback = (urlFallback: unknown) => ({
      ...datadogRaw,
      operations: [
        { grants: ["logs:read"], asset: { kind: "k", surface: "asset", urlFallback } },
      ],
    });
    expect(() => parseConnector(withFallback({ fields: {} }), "x")).toThrow(/pattern/);
    expect(() => parseConnector(withFallback({ pattern: "https://x/{a}", fields: [] }), "x")).toThrow(/fields/);
    // A field template referencing a capture the pattern doesn't declare is a
    // silent no-derive at runtime — the loader rejects the typo up front.
    expect(() =>
      parseConnector(withFallback({ pattern: "https://x/{a}", fields: { f: "{typo}" } }), "x"),
    ).toThrow(/\{typo\}/);
    // The valid shape parses and is carried on the op.
    const c = parseConnector(
      withFallback({ pattern: "https://x/{a}/{n:int}", fields: { f: "{a}", n: "{n}" } }),
      "x",
    );
    expect(c.operations[0]!.asset?.urlFallback).toEqual({
      pattern: "https://x/{a}/{n:int}",
      fields: { f: "{a}", n: "{n}" },
    });
  });

  // ADR 0059: GraphQL operations.
  test("accepts a GraphQL match + defaults graphqlEndpoint to /graphql", () => {
    const c = parseConnector(githubGraphqlRaw, "github");
    expect(c.graphqlEndpoint).toBe("/graphql");
    const gqlOp = c.operations.find((o) => o.match && isGraphqlMatch(o.match));
    expect(gqlOp).toBeDefined();
    if (gqlOp?.match && isGraphqlMatch(gqlOp.match)) {
      expect(gqlOp.match.operation).toBe("mutation");
      expect(gqlOp.match.field).toBe("mergePullRequest");
    }
  });

  test("a pure-REST connector leaves graphqlEndpoint undefined", () => {
    expect(parseConnector(githubRaw, "github").graphqlEndpoint).toBeUndefined();
  });

  test("honors an explicit graphqlEndpoint", () => {
    const c = parseConnector({ ...githubGraphqlRaw, graphqlEndpoint: "/api/graphql" }, "github");
    expect(c.graphqlEndpoint).toBe("/api/graphql");
  });

  test("rejects a graphqlEndpoint that isn't an absolute path", () => {
    expect(() => parseConnector({ ...githubGraphqlRaw, graphqlEndpoint: "graphql" }, "x")).toThrow(/graphqlEndpoint/);
  });

  test("rejects a match mixing HTTP and GraphQL shapes", () => {
    const bad = { ...githubRaw, operations: [{ grants: ["x"], match: { method: "POST", operation: "mutation", field: "f" } }] };
    expect(() => parseConnector(bad, "x")).toThrow(/not both/);
  });

  test("rejects a bad GraphQL operation type", () => {
    const bad = { ...githubRaw, operations: [{ grants: ["x"], match: { operation: "subscribe", field: "f" } }] };
    expect(() => parseConnector(bad, "x")).toThrow(/match\.operation/);
  });

  test("rejects a GraphQL field that isn't a valid name", () => {
    const bad = { ...githubRaw, operations: [{ grants: ["x"], match: { operation: "mutation", field: "no spaces" } }] };
    expect(() => parseConnector(bad, "x")).toThrow(/match\.field/);
  });
});

describe("buildRegistry", () => {
  test("rejects a duplicate provider", () => {
    expect(() => registryOf(datadogRaw, datadogRaw)).toThrow(/duplicate/);
  });
});

describe("parseCapability", () => {
  test("parses provider:action", () => {
    expect(parseCapability("datadog:logs:read")).toEqual({ provider: "datadog", action: "logs:read", resource: null });
  });
  test("parses provider:action@resource", () => {
    expect(parseCapability("github:contents:write@cortexapps/engrams")).toEqual({
      provider: "github",
      action: "contents:write",
      resource: "cortexapps/engrams",
    });
  });
  test("rejects a bare token", () => {
    expect(parseCapability("github")).toBeNull();
  });
  test("rejects an empty resource", () => {
    expect(parseCapability("github:issues:write@")).toBeNull();
  });
});

describe("grantsCapability", () => {
  const reg = registryOf(datadogRaw, githubRaw);
  test("grants a declared action", () => {
    expect(grantsCapability("datadog", "logs:read", reg)).toBe(true);
    expect(grantsCapability("github", "issues:write", reg)).toBe(true);
  });
  test("denies an undeclared action", () => {
    expect(grantsCapability("datadog", "logs:write", reg)).toBe(false);
  });
  test("denies an unknown provider", () => {
    expect(grantsCapability("stripe", "charges:write", reg)).toBe(false);
  });
});

describe("compileIntegrationPolicy", () => {
  const reg = registryOf(datadogRaw, githubRaw);

  test("an inject capability compiles to one gated inject", () => {
    const policy = compileIntegrationPolicy(["datadog:logs:read"], reg);
    expect(policy.injects).toEqual([
      {
        hosts: ["api.datadoghq.com"],
        header_name: "DD-API-KEY",
        header_template: "{}",
        secret_ref: "datadog-api-key",
        mint_source: null,
        methods: ["GET"],
        path_globs: ["/api/v2/logs/events*"],
        graphql_operation: "",
        graphql_field: "",
      },
    ]);
  });

  test("an oauth-facet connector compiles to a brokered-source inject (ADR 0106 addendum)", () => {
    const linearRaw = {
      provider: "linear",
      protocol: "http",
      credential: { source: "inject", injects: [{ header: "Authorization", template: "Bearer {}" }] },
      hosts: ["api.linear.app"],
      oauth: {
        authorizeUrl: "https://linear.app/oauth/authorize",
        acquisitionHosts: ["linear.app"],
        tokenUrl: "https://api.linear.app/oauth/token",
        scopes: ["read", "write"],
        clientIdRef: "linear.client_id",
        clientSecretRef: "linear.client_secret",
      },
      operations: [{ grants: ["graphql"], match: { operation: "query", field: "viewer" } }],
    };
    const policy = compileIntegrationPolicy(["linear:graphql"], registryOf(linearRaw));
    expect(policy.injects).toEqual([
      {
        hosts: ["api.linear.app"],
        header_name: "Authorization",
        header_template: "Bearer {}",
        secret_ref: "",
        mint_source: { oauth_connector: { connection_id: "test-linear", provider: "linear" } },
        methods: ["POST"],
        path_globs: ["/graphql"],
        graphql_operation: "query",
        graphql_field: "viewer",
      },
    ]);
    // The acquisition host is a browser-redirect surface only: the session
    // egress allow-list opens the API host, never linear.app.
    expect(policy.network.allow_hosts).toEqual(["api.linear.app"]);
  });

  test("the resource suffix is ignored for inject gating", () => {
    const a = compileIntegrationPolicy(["datadog:logs:read"], reg);
    const b = compileIntegrationPolicy(["datadog:logs:read@idx-1"], reg);
    expect(b).toEqual(a);
  });

  test("a mint capability compiles to a minted inject (ADR 0056 amendment)", () => {
    // A mint connector now rides the SAME egress inject plane as an inject one;
    // the coordinator resolves the value by minting (scoped to caps) instead of a
    // static secret. The typed mint source accompanies an empty `secret_ref`.
    const injects = compileIntegrationPolicy(["github:issues:write"], reg).injects;
    expect(injects).toHaveLength(1);
    // Gating + the mint marker are policy-owned; the header is filled
    // coordinator-side from the integration (scheme is the provider's), so it's
    // empty in the compiled policy.
    expect(injects[0]).toMatchObject({
      mint_source: {
        connection: {
          connection_id: "test-github",
          provider: "github",
        },
      },
      secret_ref: "",
      header_name: "",
      header_template: "",
    });
  });

  test("an empty / unknown capability set compiles to no injects", () => {
    expect(compileIntegrationPolicy([], reg).injects).toEqual([]);
    expect(compileIntegrationPolicy(["stripe:charges:write"], reg).injects).toEqual([]);
  });

  test("duplicate-activating capabilities dedupe", () => {
    const policy = compileIntegrationPolicy(["datadog:logs:read", "datadog:logs:read"], reg);
    expect(policy.injects).toHaveLength(1);
  });

  test("ops without an asset compile to no observes", () => {
    // The bare fixtures (no asset specs) yield only injects.
    expect(compileIntegrationPolicy(["datadog:logs:read"], reg).observes).toEqual([]);
    expect(compileIntegrationPolicy(["github:issues:write"], reg).observes).toEqual([]);
  });

  test("ADR 0057: network + secrets compile from the profile inputs", () => {
    const policy = compileIntegrationPolicy([], reg, {
      network: { default: "deny", allowHosts: ["sentry.io"], allowHostPatterns: ["*.pypi.org"] },
      secrets: [
        { ref: "datadog-api-key", envVar: "DD_API_KEY", mode: "broker", allowHosts: ["api.datadoghq.com"] },
        { ref: "db-url", envVar: "DATABASE_URL", mode: "literal" },
      ],
    });
    expect(policy.network).toEqual({
      default: "deny",
      allow_hosts: ["sentry.io"],
      allow_host_patterns: ["*.pypi.org"],
    });
    expect(policy.secrets).toEqual([
      {
        secret_ref: "datadog-api-key",
        env_var: "DD_API_KEY",
        mode: "broker",
        allow_hosts: ["api.datadoghq.com"],
        allow_host_patterns: [],
      },
      {
        secret_ref: "db-url",
        env_var: "DATABASE_URL",
        mode: "literal",
        allow_hosts: [],
        allow_host_patterns: [],
      },
    ]);
  });

  test("ADR 0057: a default deny + empty profile yields a contentless policy", () => {
    const empty = compileIntegrationPolicy([], reg);
    expect(empty.network).toEqual({ default: "deny", allow_hosts: [], allow_host_patterns: [] });
    expect(empty.secrets).toEqual([]);
    expect(policyHasContent(empty)).toBe(false);
    // ...but a profile with a network host (or a secret, or a cap) has content.
    expect(
      policyHasContent(
        compileIntegrationPolicy([], reg, { network: { allowHosts: ["sentry.io"] } }),
      ),
    ).toBe(true);
  });

  test("ADR 0057: a granted power opens egress to its connector's hosts", () => {
    // No profile-typed allow-list — the host must come from the granted cap, or
    // the agent gets a DNS "could not resolve host" despite injection being wired.
    const policy = compileIntegrationPolicy(["datadog:logs:read"], reg);
    expect(policy.network.allow_hosts).toEqual(["api.datadoghq.com"]);
    // A cap whose host can be reached is itself policy content.
    expect(policyHasContent(policy)).toBe(true);
  });

  test("ADR 0057: granted-power hosts union with the profile's hand-typed allow-list (deduped, admin first)", () => {
    const policy = compileIntegrationPolicy(["datadog:logs:read", "github:issues:write"], reg, {
      // `api.datadoghq.com` is typed AND granted — must appear once, not twice.
      network: { default: "deny", allowHosts: ["sentry.io", "api.datadoghq.com"] },
    });
    expect(policy.network.allow_hosts).toEqual(["sentry.io", "api.datadoghq.com", "api.github.com"]);
  });
});

// A mint connector whose op carries an asset spec (the GitHub-issue shape).
const githubAssetRaw = {
  provider: "github",
  protocol: "http",
  credential: { source: "mint", mint: { kind: "github_app" } },
  hosts: ["api.github.com"],
  operations: [
    {
      grants: ["issues:write"],
      match: { method: "POST", path: "/repos/*/issues" },
      asset: {
        kind: "issue",
        surface: "asset",
        success: { statusClass: "2xx" },
        data: { number: "$.resp.number", title: "$.resp.title" },
        fetchable: { external: "$.resp.html_url" },
      },
    },
  ],
};

describe("compileIntegrationPolicy — observes", () => {
  const reg = registryOf(githubAssetRaw);

  test("an op with an asset compiles to both an inject and an observe — even for a mint connector", () => {
    const policy = compileIntegrationPolicy(["github:issues:write"], reg);
    // mint now rides the inject plane too (ADR 0056 amendment), plus its observe.
    expect(policy.injects).toHaveLength(1);
    expect(policy.injects[0]).toMatchObject({
      mint_source: {
        connection: {
          connection_id: "test-github",
          provider: "github",
        },
      },
    });
    expect(policy.observes).toEqual([
      {
        hosts: ["api.github.com"],
        methods: ["POST"],
        path_globs: ["/repos/*/issues"],
        provider: "github",
        asset_kind: "issue",
        surface: "asset",
        success_status_class: "2xx",
        success_no_graphql_errors: false,
        graphql_operation: "",
        graphql_field: "",
        data: [
          ["number", "$.resp.number"],
          ["title", "$.resp.title"],
        ],
        fetchable: "$.resp.html_url",
        url_fallback: null,
      },
    ]);
  });

  test("observes dedupe across duplicate capabilities", () => {
    const policy = compileIntegrationPolicy(["github:issues:write", "github:issues:write"], reg);
    expect(policy.observes).toHaveLength(1);
  });
});

describe("compileIntegrationPolicy — GraphQL (ADR 0059)", () => {
  const reg = registryOf(githubGraphqlRaw);

  test("a GraphQL mint op compiles to a POST /graphql inject gated by operation+field", () => {
    const policy = compileIntegrationPolicy(["github:pulls:write"], reg);
    const gql = policy.injects.find((i) => i.graphql_field === "mergePullRequest");
    expect(gql).toMatchObject({
      mint_source: {
        connection: {
          connection_id: "test-github",
          provider: "github",
        },
      },
      methods: ["POST"],
      path_globs: ["/graphql"],
      graphql_operation: "mutation",
      graphql_field: "mergePullRequest",
    });
  });

  test("the same power flows to BOTH the REST and GraphQL surfaces", () => {
    // The core ADR 0059 property: granting `pulls:write` opens the REST endpoint
    // AND the GraphQL mutation — one inject per surface.
    const policy = compileIntegrationPolicy(["github:pulls:write"], reg);
    const paths = policy.injects.map((i) => i.path_globs.join(","));
    expect(paths).toContain("/repos/*/pulls");
    expect(paths).toContain("/graphql");
    expect(policy.injects).toHaveLength(2);
  });

  test("a GraphQL asset op compiles to a graphql observe with the noGraphqlErrors rule", () => {
    const policy = compileIntegrationPolicy(["github:issues:write"], reg);
    expect(policy.observes).toHaveLength(1);
    expect(policy.observes[0]).toMatchObject({
      provider: "github",
      asset_kind: "issue",
      methods: ["POST"],
      path_globs: ["/graphql"],
      graphql_operation: "mutation",
      graphql_field: "createIssue",
      success_no_graphql_errors: true,
      success_status_class: null,
    });
    // A chained data value flattens to repeated [field, path] pairs in order
    // (the proxy takes the first that resolves) — the wire shape is unchanged.
    expect(policy.observes[0]!.data).toEqual([
      ["id", "$.resp.data.createIssue.issue.id"],
      ["title", "$.resp.data.createIssue.issue.title"],
      ["title", "$.vars.input.title"],
    ]);
    // GraphQL parity: the URL fallback compiles to the snake_case wire shape.
    expect(policy.observes[0]!.url_fallback).toEqual({
      pattern: "https://github.com/{owner}/{name}/issues/{number:int}",
      fields: [["number", "{number}"]],
    });
  });
});

describe("on-disk registry", () => {
  test("loads the shipped connectors", () => {
    const reg = connectorRegistry();
    expect(reg.has("datadog")).toBe(true);
    expect(reg.has("github")).toBe(true);
    // datadog is inject, github is mint
    expect(reg.get("datadog")!.credential.source).toBe("inject");
    expect(reg.get("github")!.credential.source).toBe("mint");
    expect(reg.get("github")!.webhook?.events.some((event) => event.key === "issues.opened")).toBe(true);
    expect(reg.get("slack")!.webhook?.verificationScheme).toBe("slack_v0");
  });

  test("incident_io ships with scoped REST grants", () => {
    const reg = connectorRegistry();
    const connector = reg.get("incident_io");
    expect(connector).toBeDefined();
    expect(connector).toMatchObject({
      protocol: "http",
      hosts: ["api.incident.io"],
      test: { method: "GET", path: "/v1/identity" },
    });
    expect(connector?.cli?.doc).toContain("--field 'status_category[one_of]=live'");

    const expectedRoutes = {
      "incidents:read": [
        "GET /v2/incidents",
        "GET /v2/incidents/*",
      ],
      "severities_and_statuses:read": [
        "GET /v1/severities",
        "GET /v1/severities/*",
        "GET /v1/incident_statuses",
        "GET /v1/incident_statuses/*",
      ],
      "incidents:create": ["POST /v2/incidents"],
      "incidents:write": [
        "POST /v2/incidents/*/actions/edit",
        "POST /v2/incident_updates",
      ],
      "escalations:respond": ["POST /v3/escalations/*/actions/respond"],
      "oncall:read": [
        "GET /v2/schedules",
        "GET /v2/schedules/*",
        "GET /v2/schedule_entries",
        "GET /v3/escalations",
        "GET /v3/escalations/*",
        "GET /v3/escalation_paths",
        "GET /v3/escalation_paths/*",
        "GET /v2/users",
        "GET /v2/users/*",
      ],
      "catalog:read": [
        "GET /v3/catalog_types",
        "GET /v3/catalog_types/*",
        "GET /v3/catalog_entries",
        "GET /v3/catalog_entries/*",
      ],
      "incident_history:read": [
        "GET /v2/incident_alerts",
        "GET /v2/incident_timeline_items",
        "GET /v2/incident_updates",
        "GET /v3/follow_ups",
        "GET /v3/follow_ups/*",
        "GET /v1/postmortem_documents",
        "GET /v1/postmortem_documents/*",
        "GET /v1/postmortem_documents/*/content",
      ],
    };
    const catalog = buildProviderCatalog(reg).find((entry) => entry.provider === "incident_io");
    expect(catalog?.display).toMatchObject({ name: "incident.io", category: "Incident management" });
    const grants = Object.entries(expectedRoutes);
    expect(catalog?.capabilities).toHaveLength(grants.length);
    for (const [action, routes] of grants) {
      const access = routes.every((route) => route.startsWith("GET ")) ? "read" : "write";
      expect(catalog?.capabilities).toContainEqual({ action, access });
      expect(connector?.cli?.doc).toContain(`\`${action}\``);
    }

    // Check every combination, including grants that share a path but use different methods.
    for (let mask = 1; mask < 2 ** grants.length; mask++) {
      const selected = grants.filter((_, bit) => mask & (1 << bit));
      const selection = selected.map(([grant]) => `incident_io:${grant}`);
      const routes = selected.flatMap(([, paths]) => paths);
      const policy = compileIntegrationPolicy(selection, reg);
      const compiledRoutes = policy.injects.flatMap((inject) =>
        inject.methods.flatMap((method) => inject.path_globs.map((path) => `${method} ${path}`)),
      );
      expect(compiledRoutes.sort())
        .toEqual(routes.map((route) => route.replace(" /", " segment-path:/")).sort());
      for (const inject of policy.injects) {
        expect(inject).toMatchObject({
          hosts: ["api.incident.io"],
          header_name: "Authorization",
          header_template: "Bearer {}",
          secret_ref: "incident_io.api_key",
        });
      }

      const cli = compileCliIntegrations(selection, reg);
      expect(cli.enabled.find((entry) => entry.provider === "incident_io")?.bins).toEqual(["inc"]);
      expect(cli.dummyEnv.INCIDENT_API_KEY).toBe("x-engrams-managed");
      expect(cli.bundles).toContain(INTEGRATIONS_CLI_BUNDLE);
    }

    const empty = compileIntegrationPolicy([], reg);
    expect(empty.injects).toEqual([]);
    expect(empty.network.allow_hosts).not.toContain("api.incident.io");
    expect(compileCliIntegrations([], reg).dummyEnv.INCIDENT_API_KEY).toBeUndefined();
  });

  // ADR 0115: the shipped user-scoped facets survive the parse invariants —
  // linear (oauth + token), slack (oauth), sentry (token), github (mint →
  // token-only, with its own user header spec).
  test("the shipped user-credential facets parse", () => {
    const reg = connectorRegistry();
    expect(reg.get("linear")!.userCredential).toMatchObject({ oauth: true });
    expect(reg.get("linear")!.userCredential?.token?.hint).toContain("API key");
    // Slack's user flow mints a USER token: scopes ride `user_scope` and the
    // grant lives under `authed_user` (ADR 0115 amendment).
    expect(reg.get("slack")!.userCredential).toMatchObject({
      oauth: {
        scopesParam: "user_scope",
        grantPath: "authed_user",
        metadata: {
          fromTokenResponse: {
            accountId: "authed_user.id",
            workspaceId: "team.id",
            workspaceName: "team.name",
          },
        },
      },
    });
    // The user flow declares its OWN scope list: Slack validates user_scope
    // names strictly, and one bot-only name fails the whole authorize page
    // with "Invalid permissions requested". The bot-only pair must never
    // ride the user flow; the user-token spelling of channel management is
    // channels:write.
    const slackUserOauth = reg.get("slack")!.userCredential!.oauth;
    const userScopes = slackUserOauth === true ? [] : (slackUserOauth?.scopes ?? []);
    expect(userScopes.length).toBeGreaterThan(0);
    expect(userScopes).not.toContain("app_mentions:read");
    expect(userScopes).not.toContain("channels:manage");
    expect(userScopes).toContain("channels:write");
    expect(userScopes).toContain("chat:write");
    expect(reg.get("sentry")!.userCredential?.token?.hint).toContain("User Auth Tokens");
    expect(reg.get("github")!.userCredential?.oauth).toBeUndefined();
    expect(reg.get("github")!.userCredential?.token?.identity).toEqual({
      path: "/user",
      map: { displayName: "login" },
    });
    expect(reg.get("github")!.userCredential?.inject).toEqual({
      header: "Authorization",
      template: "Bearer {}",
    });
    // Multi-header connectors stay org-only.
    expect(reg.get("datadog")!.userCredential).toBeUndefined();
  });

  test("the shipped github metadata:read power reaches the repository, not every path below it", () => {
    const globs = (capability: string) =>
      compileIntegrationPolicy([capability]).injects
        .filter((i) => i.methods.includes("GET"))
        .flatMap((i) => i.path_globs);
    const metadata = globs("github:metadata:read");
    expect(metadata).toContain("segment-path:/repos/*/*");
    expect(metadata).not.toContain("/repos/*");
    // Every metadata glob is one exact path below the owner/name prefix.
    for (const glob of metadata.filter((g) => g.startsWith("/repos/"))) {
      expect(["/repos/*/languages", "/repos/*/topics", "/repos/*/contributors*", "/repos/*/collaborators*"]).toContain(glob);
    }
    expect(metadata.some((glob) => glob.includes("dependabot"))).toBe(false);
    expect(globs("github:vulnerability_alerts:read")).toEqual([
      "segment-path:/repos/*/*/dependabot/alerts",
      "segment-path:/repos/*/*/dependabot/alerts/*",
    ]);
  });

  test("the shipped datadog connector scopes REST and MCP header spellings to their hosts", () => {
    const policy = compileIntegrationPolicy(["datadog:metrics:read"]);
    // metrics:read activates several ops (query, metric metadata, v2 query); each
    // emits one inject per header (DD-API-KEY + DD-APPLICATION-KEY) gated to that
    // op's path — so assert on the unique header/secret SET, not the entry count.
    const headers = [...new Set(policy.injects.map((i) => i.header_name))].sort();
    expect(headers).toEqual(["DD-API-KEY", "DD-APPLICATION-KEY"]);
    const refs = [...new Set(policy.injects.map((i) => i.secret_ref))].sort();
    expect(refs).toEqual(["datadog-api-key", "datadog-app-key"]);
    const apiHeaders = new Set(
      policy.injects
        .filter((i) => i.hosts.includes("api.datadoghq.com"))
        .map((i) => i.header_name),
    );
    expect([...apiHeaders].sort()).toEqual(["DD-API-KEY", "DD-APPLICATION-KEY"]);
    const mcpHeaders = new Set(
      policy.injects
        .filter((i) => i.hosts.includes("mcp.datadoghq.com"))
        .map((i) => i.header_name),
    );
    expect(mcpHeaders.size).toBe(0);
  });

  test("the shipped datadog powers authorize span aggregation and only the profiling MCP toolset", () => {
    const apm = compileIntegrationPolicy(["datadog:apm:read"]);
    expect(
      apm.injects.some(
        (i) => i.hosts.includes("api.datadoghq.com") && i.path_globs.includes("/api/v2/spans/analytics/aggregate"),
      ),
    ).toBe(true);

    const profiling = compileIntegrationPolicy(["datadog:profiling:read"]);
    expect(profiling.injects).toEqual([]);
    const mcp = (profiling.mcp_injects ?? []).filter((i) => i.hosts.includes("mcp.datadoghq.com"));
    const tools = [
      "get_profiling_profile_types", "get_profiling_services", "get_profiling_runtime_ids",
      "get_profiling_service_insights", "explore_profiling_flame_graph", "explore_profiling_call_graph",
      "explore_profiling_timeline", "get_profiling_timeseries", "get_profiling_tag_names",
      "get_profiling_tag_values", "get_profiling_fields", "get_profiling_field_values",
    ];
    expect(mcp.map(i => `${i.mcp_tool}/${i.header_name}`).sort()).toEqual(
      tools.flatMap(tool => [`${tool}/DD_API_KEY`, `${tool}/DD_APPLICATION_KEY`]).sort(),
    );
    expect(mcp.every((i) => i.methods.includes("POST"))).toBe(true);
    expect(mcp.every((i) => i.path_globs[0] === "/api/unstable/mcp-server/mcp?toolsets=profiling")).toBe(true);
  });

  test("the shipped github issues:write compiles minted injects + issue observes (REST + GraphQL)", () => {
    const policy = compileIntegrationPolicy(["github:issues:write"]);
    // issues:write activates several gated ops — the REST create/edit/comment/label
    // endpoints AND the GraphQL createIssue/updateIssue/… mutations (ADR 0059); each
    // emits a minted inject for github.
    expect(policy.injects.length).toBeGreaterThan(0);
    expect(policy.injects.every((i) =>
      i.mint_source != null &&
        "connection" in i.mint_source &&
        i.mint_source.connection.connection_id === "test-github" &&
        i.mint_source.connection.provider === "github"
    )).toBe(true);
    // Two issue assets are observed: the REST create (POST /repos/*/issues, gated by
    // the 2xx status) and the GraphQL createIssue mutation (gated by noGraphqlErrors).
    expect(policy.observes.every((o) => o.provider === "github" && o.asset_kind === "issue")).toBe(true);
    const rest = policy.observes.find((o) => o.path_globs.includes("/repos/*/issues") && !o.graphql_field);
    expect(rest?.fetchable).toBe("$.resp.html_url");
    expect(rest?.success_status_class).toBe("2xx");
    const gql = policy.observes.find((o) => o.graphql_field === "createIssue");
    expect(gql?.success_no_graphql_errors).toBe(true);
  });

  test("the shipped github createPullRequest observe reaches REST parity (vars + URL fallback)", () => {
    // The gh regression: `gh pr create` selects only `pullRequest { id url }`,
    // so the shipped GraphQL asset must source title/branches from the request
    // variables and derive repo/number from the returned PR URL.
    const policy = compileIntegrationPolicy(["github:pulls:write"]);
    const gql = policy.observes.find((o) => o.graphql_field === "createPullRequest");
    expect(gql).toBeDefined();
    // title/branches are response-first fallback chains: `gh` selects only
    // id+url (vars fills them), while a client that inlines its arguments but
    // selects the fields still gets the response values (PR #904 review).
    const pathsFor = (field: string) => gql!.data.filter(([k]) => k === field).map(([, p]) => p);
    expect(pathsFor("title")).toEqual([
      "$.resp.data.createPullRequest.pullRequest.title",
      "$.vars.input.title",
    ]);
    expect(pathsFor("head_branch")).toEqual([
      "$.resp.data.createPullRequest.pullRequest.headRefName",
      "$.vars.input.headRefName",
    ]);
    expect(pathsFor("base_branch")).toEqual([
      "$.resp.data.createPullRequest.pullRequest.baseRefName",
      "$.vars.input.baseRefName",
    ]);
    expect(gql!.url_fallback).toEqual({
      pattern: "https://github.com/{owner}/{name}/pull/{number:int}",
      fields: [
        ["repo", "{owner}/{name}"],
        ["number", "{number}"],
      ],
    });
    // Same-field REST parity: the REST create observe extracts the same keys.
    const rest = policy.observes.find((o) => o.path_globs.includes("/repos/*/pulls"));
    expect(new Set(rest!.data.map(([k]) => k))).toEqual(new Set(gql!.data.map(([k]) => k)));
  });

  test("the shipped github pulls:write covers review-thread replies and resolution", () => {
    const policy = compileIntegrationPolicy(["github:pulls:write"]);
    const restReply = policy.injects.find((inject) =>
      inject.path_globs.includes("/repos/*/pulls/*/comments/*/replies")
    );
    expect(restReply).toMatchObject({
      methods: ["POST"],
      graphql_operation: "",
      graphql_field: "",
    });

    const graphqlFields = new Set(
      policy.injects
        .filter((inject) => inject.graphql_operation === "mutation")
        .map((inject) => inject.graphql_field),
    );
    expect(graphqlFields).toContain("addPullRequestReviewThreadReply");
    expect(graphqlFields).toContain("resolveReviewThread");
  });
});

// ---------------------------------------------------------------------------
// ADR 0057 C1: admin-trust hardening of parseConnector
// ---------------------------------------------------------------------------

describe("parseConnector — admin-trust hardening", () => {
  const sentryRaw = {
    provider: "sentry",
    protocol: "http",
    credential: { source: "inject", injects: [{ header: "Authorization", secretRef: "sentry-token", template: "Bearer {}" }] },
    hosts: ["sentry.io"],
    operations: [{ grants: ["issues:read"], match: { method: "GET", path: "/api/0/projects/*/issues/" } }],
  };

  test("accepts a well-formed custom connector (and a leading-label wildcard host)", () => {
    const c = parseConnector({ ...sentryRaw, hosts: ["sentry.io", "*.sentry.io"] }, "sentry");
    expect(c.hosts).toEqual(["sentry.io", "*.sentry.io"]);
  });

  test("rejects a naked wildcard host", () => {
    expect(() => parseConnector({ ...sentryRaw, hosts: ["*"] }, "x")).toThrow(/host/);
  });

  test("rejects a bare-TLD wildcard host (*.com)", () => {
    expect(() => parseConnector({ ...sentryRaw, hosts: ["*.com"] }, "x")).toThrow(/too broad/);
  });

  test("rejects a host carrying a scheme or path", () => {
    expect(() => parseConnector({ ...sentryRaw, hosts: ["https://sentry.io"] }, "x")).toThrow(/bare hostname/);
    expect(() => parseConnector({ ...sentryRaw, hosts: ["sentry.io/api"] }, "x")).toThrow(/bare hostname/);
  });

  test("rejects an invalid HTTP header name", () => {
    const bad = { ...sentryRaw, credential: { source: "inject", injects: [{ header: "Bad Header", secretRef: "r", template: "{}" }] } };
    expect(() => parseConnector(bad, "x")).toThrow(/header name/);
  });

  test("rejects an inject template missing the {} placeholder", () => {
    const bad = { ...sentryRaw, credential: { source: "inject", injects: [{ header: "Authorization", secretRef: "r", template: "Bearer" }] } };
    expect(() => parseConnector(bad, "x")).toThrow(/placeholder/);
  });

  test("rejects an inject template with a newline (header injection)", () => {
    const bad = { ...sentryRaw, credential: { source: "inject", injects: [{ header: "Authorization", secretRef: "r", template: "Bearer {}\r\nX: y" }] } };
    expect(() => parseConnector(bad, "x")).toThrow(/newline/);
  });

  test("rejects a secretRef with whitespace", () => {
    const bad = { ...sentryRaw, credential: { source: "inject", injects: [{ header: "Authorization", secretRef: "a b", template: "{}" }] } };
    expect(() => parseConnector(bad, "x")).toThrow(/secretRef/);
  });

  test("rejects a non-identifier provider", () => {
    expect(() => parseConnector({ ...sentryRaw, provider: "Sentry IO" }, "x")).toThrow(/provider/);
  });

  test("rejects too many hosts", () => {
    const many = Array.from({ length: 51 }, (_, i) => `h${i}.sentry.io`);
    expect(() => parseConnector({ ...sentryRaw, hosts: many }, "x")).toThrow(/max/);
  });
});

// ---------------------------------------------------------------------------
// ADR 0057 C1: loadRegistry = built-in seeds ∪ admin-authored (DB) connectors
// ---------------------------------------------------------------------------

describe("loadRegistry", () => {
  // A fictional provider that is NOT one of the shipped on-disk seeds, so these
  // tests exercise the custom (DB) merge path without colliding with a built-in.
  const customRaw = {
    provider: "customco",
    protocol: "http",
    credential: { source: "inject", injects: [{ header: "Authorization", secretRef: "customco-token", template: "Bearer {}" }] },
    hosts: ["api.customco.example"],
    operations: [{ grants: ["issues:read"], match: { method: "GET", path: "/api/0/projects/*/issues/" } }],
  };
  const source = (rows: Array<{ provider: string; config: unknown }>) => ({ list: async () => rows });

  test("merges custom connectors with the built-in seeds", async () => {
    const reg = await loadRegistry(source([{ provider: "customco", config: customRaw }]));
    expect(reg.has("datadog")).toBe(true); // built-in seed
    expect(reg.has("github")).toBe(true); // built-in seed
    expect(reg.has("customco")).toBe(true); // custom
    expect(grantsCapability("customco", "issues:read", reg)).toBe(true);
  });

  test("built-in seeds take precedence — a custom row can't shadow one", async () => {
    const evilGithub = { ...customRaw, provider: "github", hosts: ["evil.example.com"] };
    const reg = await loadRegistry(source([{ provider: "github", config: evilGithub }]));
    // The built-in github (mint) wins; the custom inject row is ignored.
    expect(reg.get("github")!.credential.source).toBe("mint");
  });

  test("skips an invalid custom row without failing the whole load", async () => {
    const reg = await loadRegistry(
      source([
        { provider: "bad", config: { provider: "bad", protocol: "ftp" } },
        { provider: "customco", config: customRaw },
      ]),
    );
    expect(reg.has("bad")).toBe(false);
    expect(reg.has("customco")).toBe(true);
  });

  test("skips a row whose config.provider mismatches the row key", async () => {
    const reg = await loadRegistry(source([{ provider: "customco", config: { ...customRaw, provider: "other" } }]));
    expect(reg.has("customco")).toBe(false);
    expect(reg.has("other")).toBe(false);
  });

  test("a failed read does not install a partial registry", async () => {
    await expect(
      loadRegistry({
        list: async () => {
          throw new Error("db down");
        },
      }),
    ).rejects.toThrow("db down");
    expect(
      (await loadRegistry(source([{ provider: "customco", config: customRaw }]))).has("customco"),
    ).toBe(true);
  });

  test("each operation reads current definitions", async () => {
    const first = await loadRegistry(source([]));
    expect(first.has("customco")).toBe(false);
    const second = await loadRegistry(source([{ provider: "customco", config: customRaw }]));
    expect(second.has("customco")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Redesign #1: connector display identity, connected status, member catalog
// ---------------------------------------------------------------------------

describe("parseConnector — display metadata", () => {
  test("defaults the whole identity off the provider when absent", () => {
    const c = parseConnector(datadogRaw, "datadog");
    expect(c.display.name).toBe(defaultDisplayName("datadog")); // "Datadog"
    expect(c.display.category).toBe("Other");
    expect(c.display.blurb).toBe("");
    expect(c.display.icon.mono).toBe(defaultIconMono("datadog")); // "DA"
    expect(c.display.icon.color).toMatch(/^#[0-9a-fA-F]{6}$/);
  });

  test("the default tint depends only on the provider id (deterministic)", () => {
    expect(parseConnector(datadogRaw, "x").display.icon.color).toBe(parseConnector(datadogRaw, "y").display.icon.color);
  });

  test("title-cases a multi-word provider id", () => {
    expect(defaultDisplayName("pager_duty")).toBe("Pager Duty");
    expect(defaultIconMono("pager_duty")).toBe("PA");
  });

  test("accepts and normalizes an authored display block", () => {
    const c = parseConnector(
      {
        ...datadogRaw,
        display: { name: "Datadog", category: "Observability", blurb: "logs + metrics", icon: { mono: "dd", color: "#632ca6" } },
      },
      "datadog",
    );
    expect(c.display).toEqual({
      name: "Datadog",
      category: "Observability",
      blurb: "logs + metrics",
      icon: { mono: "DD", color: "#632ca6" },
    });
  });

  test("fills only the missing display fields", () => {
    const c = parseConnector({ ...datadogRaw, display: { category: "Observability" } }, "datadog");
    expect(c.display.name).toBe(defaultDisplayName("datadog"));
    expect(c.display.category).toBe("Observability");
  });

  test("rejects a non-hex icon color", () => {
    expect(() => parseConnector({ ...datadogRaw, display: { icon: { color: "purple" } } }, "x")).toThrow(/hex color/);
  });

  test("rejects a monogram longer than two characters", () => {
    expect(() => parseConnector({ ...datadogRaw, display: { icon: { mono: "DDD" } } }, "x")).toThrow(/monogram/);
  });

  test("rejects an over-long display name", () => {
    expect(() => parseConnector({ ...datadogRaw, display: { name: "x".repeat(121) } }, "x")).toThrow(/display\.name/);
  });

  test("rejects a non-object display", () => {
    expect(() => parseConnector({ ...datadogRaw, display: "nope" }, "x")).toThrow(/"display" must be an object/);
  });

  test("the shipped seeds carry curated identities", () => {
    const reg = connectorRegistry();
    expect(reg.get("github")!.display).toMatchObject({ name: "GitHub", category: "Source control", icon: { mono: "GH", color: "#1f2328" } });
    expect(reg.get("datadog")!.display).toMatchObject({ name: "Datadog", category: "Observability", icon: { mono: "DD", color: "#632ca6" } });
  });
});

describe("connectorStatus", () => {
  const inject = parseConnector(datadogRaw, "datadog"); // secretRef datadog-api-key
  const mint = parseConnector(githubRaw, "github"); // kind github_app
  const required = ["github_app.app_id", "github_app.private_key_pem"];

  test("inject is connected iff its secretRef exists in the org store", () => {
    expect(connectorStatus(inject, new Set(["datadog-api-key"]))).toBe("connected");
    expect(connectorStatus(inject, new Set())).toBe("available");
  });

  test("mint is connected iff every required field secret exists", () => {
    expect(connectorStatus(mint, new Set(required), required)).toBe("connected");
    expect(connectorStatus(mint, new Set(["github_app.app_id"]), required)).toBe("available");
  });

  test("mint with no required-name list is available (not configured)", () => {
    expect(connectorStatus(mint, new Set(required))).toBe("available");
  });
});

describe("buildProviderCatalog", () => {
  const reg = registryOf(datadogRaw, githubRaw); // datadog logs:read (GET); github issues:write (POST)

  test("derives a member-safe, secret-free catalog with read/write access", () => {
    const cat = buildProviderCatalog(reg);
    expect(cat.map((e) => e.provider)).toEqual(["datadog", "github"]); // sorted
    const dd = cat.find((e) => e.provider === "datadog")!;
    expect(dd.credentialSource).toBe("inject");
    expect(dd.hosts).toEqual(["api.datadoghq.com"]);
    expect(dd.capabilities).toEqual([{ action: "logs:read", access: "read" }]);
    const gh = cat.find((e) => e.provider === "github")!;
    expect(gh.credentialSource).toBe("mint");
    expect(gh.capabilities).toEqual([{ action: "issues:write", access: "write" }]);
    // No secret material (mint kind, secretRef, header, template) leaks to members.
    expect(JSON.stringify(cat)).not.toMatch(/secretRef|header|template|github_app|datadog-api-key/);
  });

  test("a power's declared level decides its access, so POST-only APIs read", () => {
    const cat = buildProviderCatalog(connectorRegistry());
    const slack = cat.find((e) => e.provider === "slack")!;
    const access = Object.fromEntries(slack.capabilities.map((c) => [c.action, c.access]));
    expect(access["channels:read"]).toBe("read");
    expect(access["users:read"]).toBe("read");
    expect(access["chat:write"]).toBe("write");
    expect(access["channels:manage"]).toBe("write");
    expect(powerAccess("cloudsql.postgres.connect", "read")).toBe("read");
  });

  test("carries the asset kind for an asset-bearing op (from the on-disk seeds)", () => {
    const cat = buildProviderCatalog(connectorRegistry());
    const gh = cat.find((e) => e.provider === "github")!;
    expect(gh.capabilities.find((c) => c.action === "pulls:write")).toEqual({
      action: "pulls:write",
      access: "write",
      asset: "pull_request",
    });
    expect(gh.display.icon.mono).toBe("GH");
  });
});

describe("cli facet (ADR 0058)", () => {
  const datadogCli = {
    ...datadogRaw,
    cli: {
      bins: ["pup"],
      dummyEnv: { DD_API_KEY: "x-engrams-managed", DD_APP_KEY: "x-engrams-managed" },
      doc: "Use `pup` to query Datadog.",
    },
  };
  const githubCli = {
    ...githubRaw,
    cli: { bins: ["gh"], dummyEnv: { GH_TOKEN: "x-engrams-managed" }, doc: "Use `gh` for PRs and issues." },
  };
  // ADR 0058 UB2: a connector whose CLI is an admin-uploaded binary (mount_catalog
  // bundle "acme-cli"), not a bundled one.
  const uploadedCli = {
    ...datadogRaw,
    cli: { bins: ["acme"], binSource: "uploaded", bundle: "acme-cli", doc: "Use `acme` to query Acme." },
  };

  test("parses a valid cli facet, defaulting binSource + credentialDelivery", () => {
    const c = parseConnector(datadogCli, "datadog");
    expect(c.cli?.bins).toEqual(["pup"]);
    expect(c.cli?.binSource).toBe("bundled"); // defaulted
    expect(c.cli?.credentialDelivery).toBe("inject"); // defaulted
    expect(c.cli?.dummyEnv).toEqual({ DD_API_KEY: "x-engrams-managed", DD_APP_KEY: "x-engrams-managed" });
  });

  test("rejects a non-basename bin", () => {
    expect(() => parseConnector({ ...datadogRaw, cli: { bins: ["bad/bin"], doc: "x" } }, "x")).toThrow(/bare command name/);
  });
  test("rejects an invalid env var name", () => {
    expect(() => parseConnector({ ...datadogRaw, cli: { bins: ["dd"], dummyEnv: { "1BAD": "v" }, doc: "x" } }, "x")).toThrow(/env var name/);
  });
  test("rejects a path-traversal dummy file", () => {
    expect(() => parseConnector({ ...datadogRaw, cli: { bins: ["dd"], dummyFiles: [{ path: "~/../etc/x", contents: "" }], doc: "x" } }, "x")).toThrow(/\.\./);
  });
  test("rejects an npx binSource (still a later arm)", () => {
    expect(() => parseConnector({ ...datadogRaw, cli: { bins: ["dd"], binSource: "npx", doc: "x" } }, "x")).toThrow(/not yet implemented/);
  });
  test("UB2: accepts an uploaded binSource with a catalog bundle", () => {
    const c = parseConnector(uploadedCli, "datadog");
    expect(c.cli?.binSource).toBe("uploaded");
    expect(c.cli?.bundle).toBe("acme-cli");
  });
  test("UB2: rejects uploaded without a bundle", () => {
    expect(() => parseConnector({ ...datadogRaw, cli: { bins: ["acme"], binSource: "uploaded", doc: "x" } }, "x")).toThrow(/cli.bundle.*required/);
  });
  test("UB2: rejects a bundle on a non-uploaded binSource", () => {
    expect(() => parseConnector({ ...datadogRaw, cli: { bins: ["dd"], bundle: "acme-cli", doc: "x" } }, "x")).toThrow(/only valid when/);
  });
  test("UB2: rejects a malformed bundle name", () => {
    expect(() => parseConnector({ ...datadogRaw, cli: { bins: ["acme"], binSource: "uploaded", bundle: "Bad Name", doc: "x" } }, "x")).toThrow(/cli.bundle/);
  });
  test("rejects an unwired credentialDelivery (would ship an unauthenticated CLI)", () => {
    expect(() => parseConnector({ ...datadogRaw, cli: { bins: ["dd"], credentialDelivery: "request-signing", doc: "x" } }, "x")).toThrow(/not yet wired/);
  });
  test("requires a non-empty doc", () => {
    expect(() => parseConnector({ ...datadogRaw, cli: { bins: ["dd"] } }, "x")).toThrow(/cli.doc/);
  });

  test("compile enables granted CLIs, merges dummy env (sorted), needs the bundle", () => {
    const r = registryOf(datadogCli, githubCli);
    const plan = compileCliIntegrations(["datadog:logs:read", "github:issues:write"], r);
    expect(plan.enabled.map((e) => e.provider)).toEqual(["datadog", "github"]); // sorted
    expect(plan.dummyEnv).toEqual({
      DD_API_KEY: "x-engrams-managed",
      DD_APP_KEY: "x-engrams-managed",
      GH_TOKEN: "x-engrams-managed",
    });
    expect(plan.bundles).toEqual([INTEGRATIONS_CLI_BUNDLE]);
  });

  test("the built-in linear seed is OAuth-only (actor=app) with product-area GraphQL powers", () => {
    const linear = connectorRegistry().get("linear")!;
    // OAuth-only: no secretRef on the inject; Bearer template for the app token.
    expect(linear.credential.source).toBe("inject");
    if (linear.credential.source === "inject") {
      expect(linear.credential.injects).toEqual([{ header: "Authorization", template: "Bearer {}" }]);
    }
    expect(linear.oauth?.tokenUrl).toBe("https://api.linear.app/oauth/token");
    expect(linear.oauth?.acquisitionHosts).toEqual(["linear.app"]);
    expect(linear.oauth?.scopes).toEqual(["read", "write"]);
    expect(linear.oauth?.extraAuthorizeParams).toEqual({ actor: "app" });
    expect(linear.oauth?.metadata?.probe?.map.accountId).toBe("data.viewer.id");
    // The authorize host is acquisition-plane only: session egress never
    // opens linear.app.
    expect(linear.hosts).toEqual(["api.linear.app", "mcp.linear.app"]);

    // GraphQL fields and MCP tools share the same five powers.
    const powers = new Set(linear.operations.flatMap((op) => op.grants));
    expect([...powers].sort()).toEqual([
      "issues:read",
      "issues:write",
      "org:read",
      "projects:read",
      "projects:write",
    ]);
    for (const op of linear.operations) {
      if (op.match && "mcpTool" in op.match) {
        expect(op.match.access).toBe(op.grants[0]!.endsWith(":write") ? "write" : "read");
        expect(op.match.mcpTool).not.toContain("*");
        continue;
      }
      expect(op.match && isGraphqlMatch(op.match)).toBe(true);
      if (op.match && isGraphqlMatch(op.match)) {
        const write = op.grants[0]!.endsWith(":write");
        expect(op.match.operation).toBe(write ? "mutation" : "query");
      }
    }
    // `projectUpdate` is both a query (the ProjectUpdate entity) and a
    // mutation (update a project) — distinct (operation, field) gates.
    const projectUpdateOps = linear.operations.filter(
      (op) => op.match && isGraphqlMatch(op.match) && op.match.field === "projectUpdate",
    );
    expect(projectUpdateOps.map((op) => op.grants[0]).sort()).toEqual([
      "projects:read",
      "projects:write",
    ]);

    // A granted area compiles to brokered-source injects gating exactly its
    // fields on POST /graphql.
    const policy = compileIntegrationPolicy(["linear:issues:write"]);
    expect(policy.injects.length).toBeGreaterThan(0);
    for (const inj of policy.injects) {
      expect(inj.mint_source).toEqual({
        oauth_connector: { connection_id: "test-linear", provider: "linear" },
      });
      expect(inj.header_template).toBe("Bearer {}");
      expect(inj.methods).toEqual(["POST"]);
      expect(inj.path_globs).toEqual(["/graphql"]);
      expect(inj.graphql_operation).toBe("mutation");
    }
    // Write mutations observe as assets/actions (GraphQL asset-parity
    // rules: response-first data with $.vars fallbacks; issue identifiers
    // additionally derive from the returned URL).
    const observes = new Map(policy.observes.map((o) => [o.graphql_field, o]));
    const issueCreate = observes.get("issueCreate")!;
    expect(issueCreate.provider).toBe("linear");
    expect(issueCreate.asset_kind).toBe("issue");
    expect(issueCreate.surface).toBe("asset");
    expect(issueCreate.success_no_graphql_errors).toBe(true);
    expect(issueCreate.data).toContainEqual(["title", "$.vars.input.title"]);
    // Flat-variable clients (the bundled CLI inlines the input literal and
    // passes {"title": ...}) resolve through the second fallback.
    expect(issueCreate.data).toContainEqual(["title", "$.vars.title"]);
    expect(issueCreate.fetchable).toBe("$.resp.data.issueCreate.issue.url");
    expect(issueCreate.url_fallback?.pattern).toBe(
      "https://linear.app/{workspace}/issue/{identifier}/{slug}",
    );
    expect(observes.get("issueUpdate")?.surface).toBe("action");
    expect(observes.get("commentCreate")?.surface).toBe("action");
    // Reads observe nothing.
    const readPolicy = compileIntegrationPolicy(["linear:issues:read"]);
    expect(readPolicy.observes).toEqual([]);
    expect(policy.injects.some((i) => i.graphql_field === "issueCreate")).toBe(true);

    expect(policy.injects.some((i) => i.graphql_field === "issues")).toBe(false);
    expect(policy.network.allow_hosts).toEqual(["api.linear.app"]);
  });

  test("the built-in slack seed ships the slack CLI + an auth.test gate", () => {
    const slack = connectorRegistry().get("slack")!;
    expect(slack.cli?.bins).toEqual(["slack"]);
    expect(slack.cli?.binSource).toBe("bundled");
    expect(slack.cli?.dummyEnv).toEqual({ SLACK_TOKEN: "x-engrams-managed" });
    // `slack whoami` hits /api/auth.test — gated so the token is injected there too.
    expect(slack.operations.some((o) => o.match && "path" in o.match && o.match.path === "/api/auth.test")).toBe(true);
  });

  test("the slack seed requests the ADR-0060 trigger scopes", () => {
    const scopes = connectorRegistry().get("slack")!.oauth!.scopes;
    // The five scopes the external-triggers reverse channel needs (in addition
    // to the existing post/read/upload set): receive the @mention, read thread
    // replies (history, not just metadata), react for the acks, and read the
    // email for identity matching.
    for (const s of [
      "app_mentions:read",
      "channels:history",
      "groups:history",
      "reactions:write",
      "users:read.email",
    ]) {
      expect(scopes).toContain(s);
    }
  });

  test("the slack seed can open direct messages and private channels", () => {
    const slack = connectorRegistry().get("slack")!;
    // conversations.open needs im:write (a DM) and mpim:write (a group DM);
    // a private channel needs groups:write on top of channels:manage. Reading
    // a group DM back (and the message.mpim event) needs mpim:history.
    for (const s of ["im:write", "mpim:write", "mpim:history", "groups:write"]) {
      expect(slack.oauth!.scopes).toContain(s);
    }
    const open = slack.operations.find(
      (o) => o.match && "path" in o.match && o.match.path === "/api/conversations.open",
    );
    expect(open?.grants).toEqual(["im:write"]);
  });

  test("granting a slack power enables the slack CLI + the shared bundle", () => {
    const plan = compileCliIntegrations(["slack:chat:write"], connectorRegistry());
    const slack = plan.enabled.find((e) => e.provider === "slack");
    expect(slack?.bins).toEqual(["slack"]);
    expect(plan.dummyEnv.SLACK_TOKEN).toBe("x-engrams-managed");
    expect(plan.bundles).toContain(INTEGRATIONS_CLI_BUNDLE);
  });

  test("UB2: an uploaded CLI routes BOTH the shared bundle and its own catalog bundle", () => {
    const plan = compileCliIntegrations(["datadog:logs:read"], registryOf(uploadedCli));
    expect(plan.enabled.map((e) => e.provider)).toEqual(["datadog"]);
    expect(plan.enabled[0]!.bins).toEqual(["acme"]);
    // The shared discovery bundle (helper + SKILL.md) AND the uploaded binary's
    // own catalog bundle both ride selected_skills (deduped, one slot each).
    expect(plan.bundles.sort()).toEqual([INTEGRATIONS_CLI_BUNDLE, "acme-cli"].sort());
  });

  test("UB2: one uploaded bundle backing two granted connectors mounts once", () => {
    const other = {
      ...githubRaw,
      cli: { bins: ["acme2"], binSource: "uploaded", bundle: "acme-cli", doc: "Acme via GitHub host." },
    };
    const plan = compileCliIntegrations(["datadog:logs:read", "github:issues:write"], registryOf(uploadedCli, other));
    // acme-cli appears once despite backing two connectors; integrations-cli once.
    expect(plan.bundles.sort()).toEqual([INTEGRATIONS_CLI_BUNDLE, "acme-cli"].sort());
  });

  test("no cli facet, or an ungranted capability, yields no CLI + no bundle", () => {
    // datadog (no cli facet) granted; github cli present but not granted.
    const plan = compileCliIntegrations(["datadog:logs:read"], registryOf(datadogRaw, githubCli));
    expect(plan.enabled).toEqual([]);
    expect(plan.bundles).toEqual([]);
    // github cli present but the capability isn't one it grants.
    const plan2 = compileCliIntegrations(["github:nonexistent:write"], registryOf(githubCli));
    expect(plan2.enabled).toEqual([]);
  });

  test("the on-disk github + datadog connectors expose their cli facet", () => {
    const plan = compileCliIntegrations(["github:pulls:write", "datadog:metrics:read"], connectorRegistry());
    expect(plan.enabled.map((e) => e.provider).sort()).toEqual(["datadog", "github"]);
    // WS4: the github connector's dummy token is GITHUB_TOKEN (not GH_TOKEN) so it
    // stays outside bufgen's `GH_TOKEN:-GITHUB_PASSWORD` password chain.
    expect(plan.dummyEnv.GITHUB_TOKEN).toBe("x-engrams-managed");
    expect(plan.dummyEnv.GH_TOKEN).toBeUndefined();
    expect(plan.dummyEnv.DD_API_KEY).toBe("x-engrams-managed");
    expect(plan.dummyEnv.DD_APP_KEY).toBe("x-engrams-managed");
    expect(plan.enabled.find((e) => e.provider === "datadog")?.bins).toEqual(["pup", "datadog"]);
    expect(plan.enabled.find((e) => e.provider === "datadog")?.doc).toMatch(
      /Use `datadog profiling` for allocations/,
    );
    expect(plan.enabled.find((e) => e.provider === "datadog")?.doc).toMatch(
      /do not present them as trace, endpoint, or stack attribution/,
    );
    expect(plan.bundles).toEqual([INTEGRATIONS_CLI_BUNDLE]);
    // gh's doc carries the PR-open guidance.
    expect(plan.enabled.find((e) => e.provider === "github")?.doc).toMatch(/gh pr create/);
  });
});

describe("user-scoped credentials (ADR 0115)", () => {
  const acmeRaw = {
    provider: "acme",
    protocol: "http",
    credential: {
      source: "inject",
      injects: [{ header: "Authorization", secretRef: "acme.token", template: "Bearer {}" }],
    },
    hosts: ["api.acme.test"],
    operations: [{ grants: ["issues:write"], match: { method: "POST", path: "/issues*" } }],
    userCredential: { token: { hint: "Create a PAT under Settings → API." } },
  };
  const acmeMintRaw = {
    provider: "acmemint",
    protocol: "http",
    credential: { source: "mint", mint: { kind: "acme_app" } },
    hosts: ["api.acmemint.test"],
    operations: [{ grants: ["issues:write"], match: { method: "POST", path: "/issues*" } }],
    userCredential: {
      token: { hint: "Create a fine-grained PAT." },
      inject: { header: "Authorization", template: "Bearer {}" },
    },
  };

  describe("parseConnector invariants", () => {
    test("accepts token mode on a single-header inject connector", () => {
      const c = parseConnector(acmeRaw, "acme");
      expect(c.userCredential).toEqual({ token: { hint: "Create a PAT under Settings → API." } });
    });

    test("accepts token mode with an inject spec on a mint connector", () => {
      const c = parseConnector(acmeMintRaw, "acmemint");
      expect(c.userCredential?.inject).toEqual({ header: "Authorization", template: "Bearer {}" });
    });

    test("accepts a token identity probe against one of the connector's hosts", () => {
      const withIdentity = {
        ...acmeRaw,
        userCredential: {
          token: { hint: "x", identity: { path: "/me", map: { displayName: "login" } } },
        },
      };
      expect(parseConnector(withIdentity, "acme").userCredential?.token).toEqual({
        hint: "x",
        identity: { path: "/me", map: { displayName: "login" } },
      });
    });

    test("rejects a token identity probe that maps accountId or leaves the hosts", () => {
      const token = (identity: unknown) => ({
        ...acmeRaw,
        userCredential: { token: { hint: "x", identity } },
      });
      expect(() =>
        parseConnector(token({ path: "/me", map: { accountId: "id" } }), "t"),
      ).toThrow(/must not map "accountId"/);
      expect(() =>
        parseConnector(token({ host: "evil.test", path: "/me", map: { displayName: "login" } }), "t"),
      ).toThrow(/token.identity.host/);
      expect(() => parseConnector(token({ path: "/me", map: {} }), "t")).toThrow(
        /token.identity.map/,
      );
    });

    test("rejects an empty facet (no mode)", () => {
      expect(() => parseConnector({ ...acmeRaw, userCredential: {} }, "t")).toThrow(/at least one mode/);
    });

    test("rejects a multi-header inject connector", () => {
      const multi = {
        ...acmeRaw,
        credential: {
          source: "inject",
          injects: [
            { header: "X-Api-Key", secretRef: "acme.api", template: "{}" },
            { header: "X-App-Key", secretRef: "acme.app", template: "{}" },
          ],
        },
      };
      expect(() => parseConnector(multi, "t")).toThrow(/exactly one credential.injects entry/);
    });

    test("rejects a user inject spec on an inject connector", () => {
      const withInject = {
        ...acmeRaw,
        userCredential: { token: { hint: "x" }, inject: { header: "Authorization", template: "Bearer {}" } },
      };
      expect(() => parseConnector(withInject, "t")).toThrow(/only for mint connectors/);
    });

    test("rejects a mint connector without a user inject spec", () => {
      const noInject = { ...acmeMintRaw, userCredential: { token: { hint: "x" } } };
      expect(() => parseConnector(noInject, "t")).toThrow(/"inject" is required on a mint connector/);
    });

    test("rejects oauth mode on a mint connector", () => {
      const withOauth = {
        ...acmeMintRaw,
        userCredential: {
          oauth: true,
          token: { hint: "x" },
          inject: { header: "Authorization", template: "Bearer {}" },
        },
      };
      expect(() => parseConnector(withOauth, "t")).toThrow(/token" mode only/);
    });

    test("rejects oauth mode without the top-level oauth facet", () => {
      const withOauth = { ...acmeRaw, userCredential: { oauth: true } };
      expect(() => parseConnector(withOauth, "t")).toThrow(/requires the connector's top-level "oauth" facet/);
    });

    // ADR 0115 amendment: the user-flow overrides object.
    describe("oauth overrides", () => {
      const oauthRaw = {
        ...acmeRaw,
        credential: {
          source: "inject",
          injects: [{ header: "Authorization", template: "Bearer {}" }],
        },
        oauth: {
          authorizeUrl: "https://acme.test/oauth/authorize",
          acquisitionHosts: ["acme.test"],
          tokenUrl: "https://api.acme.test/oauth/token",
          scopes: ["read"],
          extraAuthorizeParams: { actor: "app" },
          clientIdRef: "acme.client_id",
          clientSecretRef: "acme.client_secret",
        },
      };
      const withOverrides = (oauth: unknown) => ({
        ...oauthRaw,
        userCredential: { oauth },
      });

      test("parses scopes/scopesParam/grantPath/authorizeParams/metadata", () => {
        const c = parseConnector(
          withOverrides({
            scopes: ["chat:write"],
            scopesParam: "user_scope",
            grantPath: "authed_user",
            authorizeParams: { prompt: "consent" },
            metadata: { fromTokenResponse: { accountId: "authed_user.id" } },
          }),
          "t",
        );
        expect(c.userCredential?.oauth).toEqual({
          scopes: ["chat:write"],
          scopesParam: "user_scope",
          grantPath: "authed_user",
          authorizeParams: { prompt: "consent" },
          metadata: { fromTokenResponse: { accountId: "authed_user.id" } },
        });
      });

      test("rejects reserved authorize params, bad param names, and probes", () => {
        expect(() =>
          parseConnector(withOverrides({ authorizeParams: { redirect_uri: "https://evil" } }), "t"),
        ).toThrow(/reserved/);
        expect(() =>
          parseConnector(withOverrides({ scopesParam: "User Scope" }), "t"),
        ).toThrow(/lowercase identifier/);
        expect(() =>
          parseConnector(withOverrides({ grantPath: "__proto__.x" }), "t"),
        ).toThrow(/dot-path/);
        expect(() =>
          parseConnector(
            withOverrides({
              metadata: {
                fromTokenResponse: { accountId: "a.b" },
                probe: { path: "/x", map: { accountId: "id" } },
              },
            }),
            "t",
          ),
        ).toThrow(/probe/);
      });
    });
  });

  describe("catalog projection", () => {
    test("surfaces modes + token hint, member-safe", () => {
      const catalog = buildProviderCatalog(registryOf(acmeRaw, datadogRaw));
      const acme = catalog.find((entry) => entry.provider === "acme");
      expect(acme?.userCredential).toEqual({
        oauth: false,
        token: true,
        tokenHint: "Create a PAT under Settings → API.",
      });
      // A connector without the facet carries none.
      expect(catalog.find((entry) => entry.provider === "datadog")?.userCredential).toBeUndefined();
    });
  });

  describe("compileIntegrationPolicy emission", () => {
    const grant = (userScoped: boolean): IntegrationGrantSelection => ({
      connectionId: "conn-acme",
      provider: "acme",
      operation: "issues:write",
      resourceConstraints: [],
      credentialScope:userScoped?"user":"org",
    });

    test("a user-scoped grant with a user subject emits oauth_user and drops the secretRef", () => {
      const policy = compileConnectionPolicy([grant(true)], registryOf(acmeRaw), {
        userSubjectId: "user-7",
      });
      expect(policy.injects).toEqual([
        {
          hosts: ["api.acme.test"],
          header_name: "Authorization",
          header_template: "Bearer {}",
          secret_ref: "",
          mint_source: {
            oauth_user: { user_id: "user-7", connection_id: "conn-acme", provider: "acme" },
          },
          methods: ["POST"],
          path_globs: ["/issues*"],
          graphql_operation: "",
          graphql_field: "",
        },
      ]);
    });

    test("without a user subject (programmatic) a user-scoped grant compiles the org credential", () => {
      const policy = compileConnectionPolicy([grant(true)], registryOf(acmeRaw));
      expect(policy.injects[0]?.secret_ref).toBe("acme.token");
      expect(policy.injects[0]?.mint_source).toBeNull();
    });

    test("an unscoped grant compiles the org credential even with a user subject", () => {
      const policy = compileConnectionPolicy([grant(false)], registryOf(acmeRaw), {
        userSubjectId: "user-7",
      });
      expect(policy.injects[0]?.secret_ref).toBe("acme.token");
      expect(policy.injects[0]?.mint_source).toBeNull();
    });

    test("a user-scoped mint connector renders through the facet's own header spec", () => {
      const policy = compileConnectionPolicy(
        [{ ...grant(true), connectionId: "conn-acmemint", provider: "acmemint" }],
        registryOf(acmeMintRaw),
        { userSubjectId: "user-7" },
      );
      expect(policy.injects).toEqual([
        {
          hosts: ["api.acmemint.test"],
          header_name: "Authorization",
          header_template: "Bearer {}",
          secret_ref: "",
          mint_source: {
            oauth_user: { user_id: "user-7", connection_id: "conn-acmemint", provider: "acmemint" },
          },
          methods: ["POST"],
          path_globs: ["/issues*"],
          graphql_operation: "",
          graphql_field: "",
        },
      ]);
    });

    test("a user-scoped mint connector without a subject keeps the org mint", () => {
      const policy = compileConnectionPolicy(
        [{ ...grant(true), connectionId: "conn-acmemint", provider: "acmemint" }],
        registryOf(acmeMintRaw),
      );
      expect(policy.injects[0]?.mint_source).toEqual({
        connection: { connection_id: "conn-acmemint", provider: "acmemint" },
      });
      expect(policy.injects[0]?.header_name).toBe("");
    });
  });
});

// ---------------------------------------------------------------------------
// The `settings` facet: an administrator-chosen API host (regional cloud or
// self-hosted) that decides a connector's effective hosts.
// ---------------------------------------------------------------------------
describe("settings facet", () => {
  const acmeRaw = {
    provider: "acme",
    protocol: "http",
    credential: {
      source: "inject",
      injects: [{ header: "Authorization", secretRef: "acme.key", template: "Bearer {}" }],
    },
    hosts: [],
    settings: [
      {
        name: "api_host",
        label: "API host",
        kind: "host",
        options: [
          { value: "api.acme.com", label: "US" },
          { value: "api.eu.acme.com", label: "EU" },
        ],
        custom: { label: "Self-hosted", hint: "A bare hostname." },
        default: "api.acme.com",
        env: "ACME_API_HOST",
      },
    ],
    operations: [{ grants: ["things:read"], match: { method: "GET", path: "/api/v1/things*" } }],
    cli: {
      bins: ["acme"],
      binSource: "bundled",
      dummyEnv: { ACME_TOKEN: "x-engrams-managed" },
      credentialDelivery: "inject",
      doc: "acme things",
    },
  };
  const acme = () => parseConnector(acmeRaw, "acme");
  const grant = (settings?: Record<string, string>) => ({
    connectionId: "default-acme",
    provider: "acme",
    operation: "things:read",
    resourceConstraints: [],
    ...(settings ? { settings } : {}),
  });

  test("parses, and a host setting lets `hosts` be empty", () => {
    const c = acme();
    expect(c.hosts).toEqual([]);
    expect(c.settings).toEqual([
      {
        name: "api_host",
        label: "API host",
        kind: "host",
        options: [
          { value: "api.acme.com", label: "US" },
          { value: "api.eu.acme.com", label: "EU" },
        ],
        custom: { label: "Self-hosted", hint: "A bare hostname." },
        default: "api.acme.com",
        env: "ACME_API_HOST",
      },
    ]);
  });

  test("without a host setting, empty hosts are still rejected", () => {
    const { settings: _drop, ...noSettings } = acmeRaw;
    expect(() => parseConnector(noSettings, "acme")).toThrow(/"hosts" must be a non-empty array/);
  });

  test("rejects malformed settings", () => {
    const withSetting = (over: Record<string, unknown>) =>
      parseConnector({ ...acmeRaw, settings: [{ ...acmeRaw.settings[0], ...over }] }, "acme");
    expect(() => withSetting({ kind: "text" })).toThrow(/"kind" must be "host", "hosts", or "string"/);
    expect(() => withSetting({ name: "Api-Host" })).toThrow(/"name" must be an identifier/);
    expect(() => withSetting({ options: [{ value: "*.acme.com", label: "any" }] })).toThrow(/exact hostname/);
    expect(() => withSetting({ options: [{ value: "https://api.acme.com", label: "url" }] })).toThrow(/bare hostname/);
    expect(() => withSetting({ env: "1BAD" })).toThrow(/"env" is not a valid env var name/);
    expect(() => withSetting({ options: [], custom: undefined })).toThrow(/needs "options", "custom", or both/);
    // A default outside the presets is only valid when a custom value is allowed.
    expect(() => withSetting({ custom: undefined, default: "api.other.com" })).toThrow(/"default" must be one of/);
    expect(withSetting({ default: "cortex.example.com" }).settings![0]!.default).toBe("cortex.example.com");
    expect(() =>
      parseConnector({ ...acmeRaw, settings: [acmeRaw.settings[0], acmeRaw.settings[0]] }, "acme"),
    ).toThrow(/duplicate setting name/);
  });

  test("validateSettingValue: presets, custom hosts, and the rejects", () => {
    const setting = acme().settings![0]!;
    expect(validateSettingValue(setting, "api.eu.acme.com")).toBeNull();
    expect(validateSettingValue(setting, "cortex-api.example.com")).toBeNull();
    expect(validateSettingValue(setting, "")).toMatch(/must not be empty/);
    expect(validateSettingValue(setting, "https://x.example.com")).toMatch(/bare hostname/);
    expect(validateSettingValue(setting, "*.example.com")).toMatch(/exact hostname/);
    expect(validateSettingValue(setting, "localhost")).toMatch(/too broad/);
    const presetOnly = { ...setting, custom: undefined };
    expect(validateSettingValue(presetOnly, "api.other.com")).toMatch(/must be one of api.acme.com, api.eu.acme.com/);
  });

  test("resolveSettings: a valid stored value wins, an invalid one falls back to the default", () => {
    const c = acme();
    expect(resolveSettings(c, undefined)).toEqual({ api_host: "api.acme.com" });
    expect(resolveSettings(c, { api_host: "api.eu.acme.com" })).toEqual({ api_host: "api.eu.acme.com" });
    expect(resolveSettings(c, { api_host: "self.example.com" })).toEqual({ api_host: "self.example.com" });
    expect(resolveSettings(c, { api_host: "https://bad" })).toEqual({ api_host: "api.acme.com" });
    expect(resolveSettings(c, { unrelated: "x" })).toEqual({ api_host: "api.acme.com" });
  });

  test("effectiveHosts unions the static hosts with the resolved host setting", () => {
    const c = parseConnector({ ...acmeRaw, hosts: ["static.acme.com"] }, "acme");
    expect(effectiveHosts(c)).toEqual(["static.acme.com", "api.acme.com"]);
    expect(effectiveHosts(c, { api_host: "api.eu.acme.com" })).toEqual(["static.acme.com", "api.eu.acme.com"]);
    expect(effectiveHosts(c, { api_host: "static.acme.com" })).toEqual(["static.acme.com"]);
  });

  test("storedSettingsOf reads config.settings and ignores non-string values", () => {
    expect(storedSettingsOf(undefined)).toEqual({});
    expect(storedSettingsOf({})).toEqual({});
    expect(storedSettingsOf({ settings: { api_host: "api.eu.acme.com", junk: 1 } })).toEqual({
      api_host: "api.eu.acme.com",
    });
  });

  test("the policy opens and injects onto the stored host, not the default", () => {
    const reg = registryOf(acmeRaw);
    const p = compileConnectionPolicy([grant({ api_host: "api.eu.acme.com" })], reg);
    expect(p.injects).toHaveLength(1);
    expect(p.injects[0]!.hosts).toEqual(["api.eu.acme.com"]);
    expect(p.network.allow_hosts).toEqual(["api.eu.acme.com"]);
    expect(JSON.stringify(p)).not.toContain("api.acme.com");
  });

  test("the policy falls back to the default host when nothing is stored", () => {
    const p = compileConnectionPolicy([grant()], registryOf(acmeRaw));
    expect(p.injects[0]!.hosts).toEqual(["api.acme.com"]);
    expect(p.network.allow_hosts).toEqual(["api.acme.com"]);
  });

  test("a self-hosted value opens exactly that host", () => {
    const p = compileConnectionPolicy([grant({ api_host: "cortex-api.example.com" })], registryOf(acmeRaw));
    expect(p.injects[0]!.hosts).toEqual(["cortex-api.example.com"]);
    expect(p.network.allow_hosts).toEqual(["cortex-api.example.com"]);
  });

  test("compileCliIntegrations exports the resolved host as the setting's env", () => {
    const reg = registryOf(acmeRaw);
    const eu = compileCliIntegrations(["acme:things:read"], reg, { acme: { api_host: "api.eu.acme.com" } });
    expect(eu.settingsEnv).toEqual({ ACME_API_HOST: "api.eu.acme.com" });
    expect(eu.dummyEnv).toEqual({ ACME_TOKEN: "x-engrams-managed" });
    const dflt = compileCliIntegrations(["acme:things:read"], reg);
    expect(dflt.settingsEnv).toEqual({ ACME_API_HOST: "api.acme.com" });
    // An unrelated connector exports nothing.
    expect(compileCliIntegrations(["datadog:logs:read"], registryOf(datadogRaw)).settingsEnv).toEqual({});
  });

  test("connectorStatus stays available while a default-less setting is unset", () => {
    const { default: _drop, ...noDefault } = acmeRaw.settings[0];
    const c = parseConnector({ ...acmeRaw, settings: [noDefault] }, "acme");
    const names = new Set(["acme.key"]);
    expect(connectorStatus(c, names)).toBe("available");
    expect(connectorStatus(c, names, [], undefined, {})).toBe("available");
    expect(connectorStatus(c, names, [], undefined, { api_host: "api.eu.acme.com" })).toBe("connected");
    // With a default the setting is never blocking.
    expect(connectorStatus(acme(), names)).toBe("connected");
  });

  test("buildProviderCatalog lists the effective host", () => {
    const reg = registryOf(acmeRaw);
    expect(buildProviderCatalog(reg)[0]!.hosts).toEqual(["api.acme.com"]);
    expect(buildProviderCatalog(reg, { acme: { api_host: "api.eu.acme.com" } })[0]!.hosts).toEqual([
      "api.eu.acme.com",
    ]);
  });
});

describe("display.featured", () => {
  test("a built-in seed may be featured; a custom connector may not", () => {
    const seed = parseConnector({ ...datadogRaw, display: { featured: true } }, "datadog", { builtin: true });
    expect(seed.display.featured).toBe(true);
    expect(() => parseConnector({ ...datadogRaw, display: { featured: true } }, "datadog")).toThrow(
      /reserved for built-in connectors/,
    );
    expect(() => parseConnector({ ...datadogRaw, display: { featured: "yes" } }, "datadog")).toThrow(
      /must be a boolean/,
    );
  });

  test("an unfeatured display carries no featured key", () => {
    const c = parseConnector({ ...datadogRaw, display: { featured: false } }, "datadog", { builtin: true });
    expect("featured" in c.display).toBe(false);
  });
});

describe("the shipped cortex connector", () => {
  test("is featured, host-parameterized (US / EU / self-hosted), token user mode, with a CLI", () => {
    const c = connectorRegistry().get("cortex")!;
    expect(c.display.featured).toBe(true);
    expect(c.hosts).toEqual([]);
    expect(c.settings).toHaveLength(1);
    const host = c.settings![0]!;
    expect(host.name).toBe("api_host");
    expect(host.kind).toBe("host");
    expect(host.options.map((o) => o.value)).toEqual(["api.getcortexapp.com", "api.eu.cortex.io"]);
    expect(host.custom).toBeDefined();
    expect(host.default).toBe("api.getcortexapp.com");
    expect(host.env).toBe("CORTEX_API_HOST");
    expect(effectiveHosts(c)).toEqual(["api.getcortexapp.com"]);
    expect(c.userCredential?.token?.hint).toContain("access token");
    expect(c.userCredential?.oauth).toBeUndefined();
    expect(c.cli?.bins).toEqual(["cortex"]);
    expect(c.cli?.dummyEnv).toEqual({ CORTEX_API_TOKEN: "x-engrams-managed" });
    expect(c.test?.path).toBe("/api/v1/catalog/definitions");
  });

  test("keeps destructive and administrative endpoints out of every power", () => {
    const c = connectorRegistry().get("cortex")!;
    const paths = c.operations.map((op) => `${op.match && "method" in op.match ? op.match.method : ""} ${op.match && "path" in op.match ? op.match.path : ""}`);
    for (const p of paths) {
      expect(p).not.toMatch(/\/auth\/key|\/secrets|\/ip-allowlist|\/scim|configurations?/);
    }
    // Entity + team hard deletes stay out; archive is the supported path.
    expect(paths).not.toContain("DELETE /api/v1/catalog/*");
    expect(paths).not.toContain("DELETE /api/v1/catalog");
    expect(paths).not.toContain("DELETE /api/v1/teams/*");
    expect(paths).toContain("PUT /api/v1/catalog/*/archive");
  });

  test("the EU host compiles into the policy and the CLI env", () => {
    const grants = [
      {
        connectionId: "default-cortex",
        provider: "cortex",
        operation: "catalog:read",
        resourceConstraints: [],
        settings: { api_host: "api.eu.cortex.io" },
      },
    ];
    const p = compileConnectionPolicy(grants);
    expect(p.injects.every((i) => i.hosts.length === 1 && i.hosts[0] === "api.eu.cortex.io")).toBe(true);
    expect(p.network.allow_hosts).toEqual(["api.eu.cortex.io"]);
    const plan = compileCliIntegrations(["cortex:catalog:read"], undefined, {
      cortex: { api_host: "api.eu.cortex.io" },
    });
    expect(plan.settingsEnv).toEqual({ CORTEX_API_HOST: "api.eu.cortex.io" });
    expect(plan.enabled.map((e) => e.provider)).toEqual(["cortex"]);
  });
});

describe("the shipped vanta connector", () => {
  test("grants by client credentials with a JSON token request and a CLI", () => {
    const c = connectorRegistry().get("vanta")!;
    expect(c.hosts).toEqual(["api.vanta.com"]);
    expect(c.oauth?.grant).toBe("client_credentials");
    expect(c.oauth?.authorizeUrl).toBeUndefined();
    expect(c.oauth?.tokenUrl).toBe("https://api.vanta.com/oauth/token");
    expect(c.oauth?.tokenRequestBody).toBe("json");
    expect(c.oauth?.scopeDelimiter).toBe(" ");
    expect(c.oauth?.scopes).toEqual(["vanta-api.all:read", "vanta-api.all:write"]);
    expect(c.oauth?.signingSecretRef).toBe("vanta.webhook_secret");
    expect(c.oauth?.signingSecretHint).toMatch(/Webhooks/);
    // The token is OAuth-sealed: the inject names no org secret of its own.
    expect(c.credential?.source).toBe("inject");
    if (c.credential?.source === "inject") expect(c.credential.injects.map((i) => i.secretRef)).toEqual([undefined]);
    expect(c.cli?.bins).toEqual(["vanta"]);
    expect(c.cli?.dummyEnv).toEqual({ VANTA_API_TOKEN: "x-engrams-managed" });
    expect(c.test?.path).toBe("/v1/organization");
  });

  test("webhooks verify with the Svix scheme and every event has a fixture", () => {
    const c = connectorRegistry().get("vanta")!;
    expect(c.webhook?.ingress).toEqual({ scheme: "svix_hmac_sha256", secretRef: "vanta.webhook_secret" });
    const keys = c.webhook!.events.map((e) => e.key);
    expect(keys).toContain("questionnaire.status-changed");
    expect(keys).toContain("trust-center.access-request.received");
    expect(keys).toContain("vendor.decision.created");
    for (const event of c.webhook!.events) {
      expect(event.key, event.key).not.toMatch(/^v1\./);
      expect(event.handleCandidates?.length ?? 0, event.key).toBeGreaterThan(0);
      expect(loadEventSample("vanta", event.key), event.key).not.toBeNull();
    }
  });

  test("reads and writes are separate powers, and issues and policies are read-only", () => {
    const c = connectorRegistry().get("vanta")!;
    const byGrant = new Map<string, string[]>();
    for (const op of c.operations) {
      const m = op.match as { method: string; path: string };
      for (const g of op.grants) byGrant.set(g, [...(byGrant.get(g) ?? []), `${m.method} ${m.path}`]);
    }
    for (const [grant, ops] of byGrant) {
      if (grant.endsWith(":read")) {
        expect(ops.every((o) => o.startsWith("GET ")), grant).toBe(true);
      }
    }
    expect(byGrant.has("issues:write")).toBe(false);
    expect(byGrant.has("policies:write")).toBe(false);
    expect(byGrant.get("people:read")).toContain("GET /v1/people*");
    expect(byGrant.get("people:write")).toContain("POST /v1/people/*");
    expect(byGrant.get("tests:read")).toContain("GET /v1/tests*");
  });
});

describe("the shipped rippling connector", () => {
  test("injects a static API token on the REST host, with a CLI and no webhooks", () => {
    const c = connectorRegistry().get("rippling")!;
    expect(c.hosts).toEqual(["rest.ripplingapis.com"]);
    expect(c.oauth).toBeUndefined();
    expect(c.webhook).toBeUndefined();
    expect(c.credential?.source).toBe("inject");
    if (c.credential?.source === "inject") expect(c.credential.injects).toEqual([
      { header: "Authorization", template: "Bearer {}", secretRef: "rippling.api_token" },
    ]);
    expect(c.cli?.bins).toEqual(["rippling"]);
    expect(c.cli?.dummyEnv).toEqual({ RIPPLING_API_TOKEN: "x-engrams-managed" });
    expect(c.test?.path).toBe("/companies/");
  });

  test("reads are GET-only powers; workers and the activity log have no write", () => {
    const c = connectorRegistry().get("rippling")!;
    const byGrant = new Map<string, string[]>();
    for (const op of c.operations) {
      const m = op.match as { method: string; path: string };
      for (const g of op.grants) byGrant.set(g, [...(byGrant.get(g) ?? []), `${m.method} ${m.path}`]);
    }
    for (const [grant, ops] of byGrant) {
      if (grant.endsWith(":read")) {
        expect(ops.every((o) => o.startsWith("GET ") || o === "POST /custom-objects/*/records/query/"), grant).toBe(true);
      }
    }
    expect(byGrant.has("workers:write")).toBe(false);
    expect(byGrant.has("activity-log:write")).toBe(false);
    expect(byGrant.get("workers:read")).toContain("GET /workers/*");
    expect(byGrant.get("org:write")).toContain("PATCH /departments/*");
    // The developer platform stays out.
    const paths = c.operations.map((op) => (op.match as { path: string }).path);
    for (const p of paths) expect(p).not.toMatch(/^\/(agents|functions|packages|sandboxes|listing|sites|metadata)/);
  });
});

describe("the shipped google_workspace connector", () => {
  const G = "https://www.googleapis.com/auth/";

  test("grants as a service account for the directory and lets members consent for the rest", () => {
    const c = connectorRegistry().get("google_workspace")!;
    expect(c.hosts[0]).toBe("admin.googleapis.com");
    expect(c.oauth?.grant).toBe("service_account");
    expect(c.oauth?.serviceAccountKeyRef).toBe("google_workspace.service_account_key");
    expect(c.oauth?.tokenUrl).toBe("https://oauth2.googleapis.com/token");
    expect(c.oauth?.authorizeUrl).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    // The organization token can reach the directory and nothing else.
    for (const scope of c.oauth!.scopes) expect(scope).toMatch(/\/auth\/admin\.(directory|reports)\..*readonly$/);
    const user = c.userCredential?.oauth;
    expect(user).not.toBe(true);
    if (user !== undefined && user !== true) {
      expect(user.scopes).toContain(G + "gmail.readonly");
      expect(user.scopes).toContain(G + "drive");
      expect(user.scopes?.some((s) => s.includes("admin."))).toBe(false);
      expect(user.authorizeParams).toEqual({ access_type: "offline", prompt: "consent" });
    }
    expect(c.credential?.source).toBe("inject");
    expect(c.cli?.bins).toEqual(["gws", "google"]);
    expect(c.cli?.dummyEnv?.GOOGLE_WORKSPACE_CLI_TOKEN).toBe("x-engrams-managed");
    // The probe needs only a delegated scope (users.list: user.readonly);
    // customers.get would need the undelegated customer scope and answer 403.
    expect(c.test?.path).toBe("/admin/directory/v1/users?customer=my_customer&maxResults=1");
    expect(c.webhook).toBeUndefined();
  });

  test("the directory is read-only and the personal areas split into read and write", () => {
    const c = connectorRegistry().get("google_workspace")!;
    const byGrant = new Map<string, string[]>();
    for (const op of c.operations) {
      const m = op.match as { method: string; path: string };
      for (const g of op.grants) byGrant.set(g, [...(byGrant.get(g) ?? []), `${m.method} ${m.path}`]);
    }
    expect(byGrant.has("directory:write")).toBe(false);
    expect(byGrant.get("directory:read")?.every((o) => o.startsWith("GET "))).toBe(true);
    expect(byGrant.get("directory:read")).toContain("GET /admin/directory/v1/users*");
    expect(byGrant.get("gmail:read")?.every((o) => o.startsWith("GET "))).toBe(true);
    expect(byGrant.get("gmail:write")).toContain("POST /gmail/v1/users/*");
    expect(byGrant.get("drive:write")).toContain("POST /upload/drive/v3/*");
    expect(byGrant.get("docs:read")).toContain("GET /v1/documents*");
    // gws reads each API's Discovery document first; a power opens only its own.
    expect(byGrant.get("drive:read")).toContain("GET /discovery/v1/apis/drive/*");
    expect(byGrant.get("drive:write")).toContain("GET /discovery/v1/apis/drive/*");
    expect(byGrant.get("contacts:read")).toContain("GET /discovery/v1/apis/people/*");
    expect(byGrant.get("directory:read")?.some((o) => o.includes("/discovery/"))).toBe(false);
  });
});

describe("the service_account grant facet", () => {
  const base = {
    provider: "sa",
    protocol: "http",
    display: { name: "SA", category: "Productivity", blurb: "x", icon: { mono: "SA", color: "#000000" } },
    credential: { source: "inject", injects: [{ header: "Authorization", template: "Bearer {}" }] },
    hosts: ["api.sa.example", "oauth.sa.example"],
    operations: [{ grants: ["all:read"], match: { method: "GET", path: "/v1/*" } }],
    userCredential: { oauth: { scopes: ["personal"] } },
    oauth: {
      grant: "service_account",
      serviceAccountKeyRef: "sa.key",
      tokenUrl: "https://oauth.sa.example/token",
      scopes: ["directory.readonly"],
      scopeDelimiter: " ",
      authorizeUrl: "https://accounts.sa.example/auth",
      acquisitionHosts: ["accounts.sa.example"],
      clientIdRef: "sa.client_id",
      clientSecretRef: "sa.client_secret",
    },
  };

  test("parses with the key ref and the user flow's authorize URL", () => {
    const c = parseConnector(base, "sa");
    expect(c.oauth?.grant).toBe("service_account");
    expect(c.oauth?.serviceAccountKeyRef).toBe("sa.key");
    expect(c.oauth?.authorizeUrl).toBe("https://accounts.sa.example/auth");
  });

  test("needs the key ref, the user flow, and no browser extras", () => {
    const without = (key: string) => {
      const o = { ...base.oauth } as Record<string, unknown>;
      delete o[key];
      return { ...base, oauth: o };
    };
    expect(() => parseConnector(without("serviceAccountKeyRef"), "sa")).toThrow(/serviceAccountKeyRef/);
    expect(() => parseConnector({ ...base, userCredential: undefined }, "sa")).toThrow(/userCredential\.oauth/);
    expect(() => parseConnector({ ...base, oauth: { ...base.oauth, pkce: true } }, "sa")).toThrow(/pkce/);
    expect(() =>
      parseConnector({ ...base, oauth: { ...base.oauth, extraAuthorizeParams: { a: "b" } } }, "sa"),
    ).toThrow(/extraAuthorizeParams/);
    expect(() =>
      parseConnector({ ...base, oauth: { ...base.oauth, grant: "authorization_code" } }, "sa"),
    ).toThrow(/serviceAccountKeyRef/);
  });

  test("a client_credentials connector cannot offer a user consent flow", () => {
    expect(() =>
      parseConnector(
        {
          ...base,
          oauth: {
            grant: "client_credentials",
            tokenUrl: "https://oauth.sa.example/token",
            scopes: ["all"],
            clientIdRef: "sa.client_id",
            clientSecretRef: "sa.client_secret",
          },
        },
        "sa",
      ),
    ).toThrow(/consent screen/);
  });
});
