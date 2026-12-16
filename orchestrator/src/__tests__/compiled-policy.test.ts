import { expect, test } from "bun:test";
import { decodeCompiledPolicy } from "../connectors/compiled-policy.ts";
import type {
  IntegrationGateJson,
  IntegrationInjectJson,
  IntegrationObserveJson,
  IntegrationPolicyJson,
  IntegrationSecretJson,
  SessionTunnelJson,
} from "../connectors/registry.ts";
import { policyFor } from "./projections.ts";

function checkRoundTrip(projected: IntegrationPolicyJson) {
  const json = JSON.parse(JSON.stringify(projected));
  const decoded = decodeCompiledPolicy(json);
  expect(decoded).toStrictEqual(json);
  expect(JSON.parse(JSON.stringify(decoded))).toStrictEqual(json);
}

test("a compiled policy is stable through JSON", () => {
  checkRoundTrip(policyFor([]));
  const policy = policyFor(
    [
      {
        connectionId: "issues",
        provider: "linear",
        surface: "both",
        operation: "org:read",
        resourceConstraints: [],
      },
      {
        connectionId: "repo",
        provider: "github",
        operation: "issues:write",
        resourceConstraints: [],
      },
    ],
    undefined,
    {
      bindings: new Map([
        [
          "issues",
          { id: "binding", revision: "r1", ownerKind: "org", method: "authorization_code" },
        ],
      ]),
      network: {
        default: "allow",
        allowHosts: ["example.org"],
        allowHostPatterns: ["*.example.org"],
      },
      secrets: [
        { ref: "api-key", envVar: "API_KEY", mode: "broker", allowHosts: ["api.example.org"] },
        { ref: "db-url", envVar: "DB_URL", mode: "literal" },
      ],
    },
  );
  expect(
    policy.injects.some(
      (i) => i.graphql_field && i.mint_source && "oauth_connector" in i.mint_source,
    ),
  ).toBe(true);
  expect(policy.injects.some((i) => i.mint_source && "connection" in i.mint_source)).toBe(true);
  expect(
    policy.mcp_injects?.some(
      (i) => i.mcp_tool && i.mint_source && "oauth_binding" in i.mint_source,
    ),
  ).toBe(true);
  expect(policy.secrets.map((entry) => entry.mode).sort()).toEqual(["broker", "literal"]);
  expect(policy.network.allow_host_patterns).toContain("*.example.org");
  expect(policy.observes.length).toBeGreaterThan(0);
  checkRoundTrip(policy);
});

const empty = policyFor([]);
const identity = { connection_id: "tools", provider: "catalog" };
const gate: IntegrationGateJson = {
  hosts: ["tools.example.org"],
  methods: ["POST"],
  path_globs: ["/mcp"],
  mcp_tool: "list_items",
  graphql_operation: "",
  graphql_field: "",
};
const inject: IntegrationInjectJson = {
  ...gate,
  header_name: "Authorization",
  header_template: "Bearer {}",
  secret_ref: "",
  mint_source: { oauth_user: { ...identity, user_id: "U1" } },
};
const observation: IntegrationObserveJson = {
  ...gate,
  provider: identity.provider,
  asset_kind: "item",
  surface: "asset",
  success_status_class: null,
  success_no_graphql_errors: false,
  success_no_mcp_error: true,
  data: [
    ["id", "$.resp.id"],
    ["id", "$.resp.item_id"],
  ],
  fetchable: null,
  url_fallback: { pattern: "/items/{id}", fields: [["item", "{id}"]] },
};
const tunnel: SessionTunnelJson = {
  id: "catalog",
  connector: "stream",
  config_json: '{ "port": 1234 }',
  mint_source: { federated: identity },
};
const secret: IntegrationSecretJson = {
  secret_ref: "api-key",
  env_var: "_ApiKey1",
  mode: "broker",
  allow_hosts: [],
  allow_host_patterns: ["*.example.org"],
};

test("the policy preserves gates, MCP observations, services and tunnel configuration", () => {
  checkRoundTrip({
    ...empty,
    gates: [gate],
    mcp_injects: [inject, { ...inject, mint_source: null, secret_ref: "api-key" }],
    observes: [observation],
    secrets: [secret],
    guest_services: ["catalog"],
    tunnels: [tunnel, { ...tunnel, id: "public", mint_source: null }],
  });
});

for (const list of ["injects", "mcp_injects"] as const) {
  const entry = list === "injects" ? { ...inject, mcp_tool: "" } : inject;
  const policyWithSource = (secret_ref: string, mint_source: IntegrationInjectJson["mint_source"]) => ({
    ...empty,
    [list]: [{ ...entry, secret_ref, mint_source }],
  });

  test(`${list} accepts a static reference or a brokered source`, () => {
    checkRoundTrip(policyWithSource("api-key", null));
    checkRoundTrip(policyWithSource("", inject.mint_source));
  });

  test.each([
    ["no source", "", null],
    ["two sources", "api-key", inject.mint_source],
    ["whitespace in a static reference", "api key", null],
    ["whitespace beside a brokered source", " ", inject.mint_source],
  ] as const)(`${list} rejects %s`, (_, secret_ref, mint_source) => {
    expect(() => decodeCompiledPolicy(policyWithSource(secret_ref, mint_source))).toThrow(
      /^Saved integration policy is invalid$/,
    );
  });
}

function without(value: object, key: string) {
  return Object.fromEntries(Object.entries(value).filter(([name]) => name !== key));
}

const marker = "private-marker";
const proto = JSON.parse('{"__proto__":"private-marker"}');
const binding = { revision: "r1", provider: "catalog", endpoint: "https://tools.example.org/mcp" };
const invalidSources = {
  "empty user": { oauth_user: { ...identity, user_id: "" } },
  "empty revision": { oauth_binding: { ...binding, revision: "" } },
  "empty endpoint": { oauth_binding: { ...binding, endpoint: "" } },
  "empty binding provider": { oauth_binding: { ...binding, provider: "" } },
  "empty connection": { connection: { ...identity, connection_id: "" } },
  "empty provider": { oauth_connector: { ...identity, provider: "" } },
  "missing user": { oauth_user: identity },
  "missing endpoint": { oauth_binding: { revision: "r1", provider: "catalog" } },
  "missing connection": { oauth_connector: { provider: "catalog" } },
  "missing provider": { federated: { connection_id: "tools" } },
  "two tags": { connection: identity, federated: identity },
  "unknown tag": { other: identity },
  "extra identity field": { connection: { ...identity, extra: marker } },
  "nested prototype in identity": { connection: { ...identity, ...proto } },
};
const invalid: [string, unknown][] = [
  ["null", null],
  ["array", []],
  ["encoded policy", JSON.stringify(empty)],
  ...Object.keys(empty).map((key): [string, unknown] => [`missing ${key}`, without(empty, key)]),
  ["undefined list", { ...empty, gates: undefined }],
  ["undefined selector", { ...empty, gates: [{ ...gate, mcp_tool: undefined }] }],
  ["network default", { ...empty, network: { ...empty.network, default: marker } }],
  ["network hosts", { ...empty, network: without(empty.network, "allow_hosts") }],
  ["network patterns", { ...empty, network: without(empty.network, "allow_host_patterns") }],
  ["missing mode", { ...empty, secrets: [without(secret, "mode")] }],
  ["invalid mode", { ...empty, secrets: [{ ...secret, mode: marker }] }],
  ["empty reference", { ...empty, secrets: [{ ...secret, secret_ref: "" }] }],
  ["duplicate destination", { ...empty, secrets: [secret, { ...secret, secret_ref: "other" }] }],
  ["environment name", { ...empty, secrets: [{ ...secret, env_var: "1-BAD" }] }],
  ["secret hosts", { ...empty, secrets: [without(secret, "allow_hosts")] }],
  ["secret patterns", { ...empty, secrets: [without(secret, "allow_host_patterns")] }],
  ["service kind", { ...empty, guest_services: [{}] }],
  ["tunnel id", { ...empty, tunnels: [without(tunnel, "id")] }],
  ["tunnel connector", { ...empty, tunnels: [without(tunnel, "connector")] }],
  ["tunnel config", { ...empty, tunnels: [without(tunnel, "config_json")] }],
  ["parsed tunnel config", { ...empty, tunnels: [{ ...tunnel, config_json: {} }] }],
  ["tunnel source", { ...empty, tunnels: [without(tunnel, "mint_source")] }],
  ["short tuple", { ...empty, observes: [{ ...observation, data: [["id"]] }] }],
  [
    "long tuple",
    {
      ...empty,
      observes: [{ ...observation, url_fallback: { pattern: "/", fields: [["a", "b", "c"]] } }],
    },
  ],
  ["missing nullable field", { ...empty, observes: [without(observation, "fetchable")] }],
  ["missing selector", { ...empty, gates: [without(gate, "graphql_field")] }],
  ["missing source", { ...empty, mcp_injects: [without(inject, "mint_source")] }],
  ["extra field", { ...empty, extra: marker }],
  ["resolved value", { ...empty, mcp_injects: [{ ...inject, session_value: marker }] }],
  ["prototype key", { ...empty, ...proto }],
  ["nested prototype key", { ...empty, gates: [{ ...gate, ...proto }] }],
  ...Object.entries(invalidSources).map(([name, mint_source]): [string, unknown] => [
    name,
    { ...empty, mcp_injects: [{ ...inject, mint_source }] },
  ]),
];

test.each(invalid)("reject %s without revealing policy contents", (_, value) => {
  try {
    decodeCompiledPolicy(value);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    expect(error.message).toBe("Saved integration policy is invalid");
    expect(error).not.toHaveProperty("cause");
    expect(JSON.stringify(error)).not.toContain(marker);
    return;
  }
  throw new Error("Accepted an invalid policy");
});
