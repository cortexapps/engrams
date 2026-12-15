import { resolveConnections, selectedHosts } from "../connectors/resolve.ts";
import { policyFor, sessionFor, serversFor } from "./projections.ts";
import { requestIdentity } from "../auth/execution.ts";
import { expect, test } from "bun:test";
import {
  connectorStatus,
  connectorRegistry,
  parseConnector,
  type IntegrationGrantSelection,
} from "../connectors/registry.ts";

const base = {
  protocol: "http",
  provider: "docs",
  hosts: ["docs.example.test"],
  credential: { source: "none" },
  operations: [{ grants: ["docs:read"], match: { mcpTool: "find", access: "read" } }],
  mcp: { transport: "http", endpoint: "/mcp?version=2" },
};
const grant: IntegrationGrantSelection = {
  provider: "docs",
  connectionId: "primary",
  operation: "docs:read",
  resourceConstraints: [],
};
function registry(raw: unknown) {
  return new Map([["docs", parseConnector(raw, "fixture")]]);
}

test("a write tool dominates the power label and operation order", async () => {
  const { buildProviderCatalog } = await import("../connectors/catalog.ts");
  const write = { grants: ["docs:read"], match: { mcpTool: "publish", access: "write" } };
  for (const operations of [
    [write, ...base.operations],
    [...base.operations, write],
  ]) {
    const [provider] = buildProviderCatalog(registry({ ...base, operations }));
    expect(provider?.capabilities[0]?.access).toBe("write");
  }
});

test("public MCP gates grant no unrestricted host and carry no credentials", () => {
  const r = registry(base);
  const p = policyFor([grant], r);
  expect(p.gates).toEqual([
    {
      hosts: base.hosts,
      methods: ["POST"],
      path_globs: ["/mcp?version=2"],
      graphql_operation: "",
      graphql_field: "",
      mcp_tool: "find",
    },
  ]);
  expect(selectedHosts(resolveConnections([grant],r)[0]!)).toEqual(base.hosts);
  expect(p.network.allow_hosts).toEqual([]);
  expect(p.injects).toEqual([]);
  expect(connectorStatus(r.get("docs")!, new Set(), [])).toBe("connected");
  expect(serversFor([grant], r).servers).toEqual([
    {
      name: "docs",
      transport: "http",
      url: "https://docs.example.test/mcp?version=2",
      allowedTools: ["find"],
      writeTools: [],
    },
  ]);
  expect(() => serversFor([grant, { ...grant, connectionId: "second" }], r)).toThrow();
});

test("an explicit CLI-backed power uses only the remote host's headers", () => {
  const host = base.hosts[0]!;
  const api = "api.example.test";
  const r = registry({
    ...base,
    hosts: [api, host],
    operations: base.operations.map((op) => ({ ...op, surfaces: ["cli", "mcp"] })),
    mcp: { ...base.mcp, host },
    credential: {
      source: "inject",
      injects: [
        { header: "X-Key", secretRef: "KEY", hosts: [api] },
        { header: "X_MCP", secretRef: "REMOTE", hosts: [host] },
      ],
    },
    cli: { bins: ["docs"], doc: "Read docs" },
  });
  for (const surface of ["cli", "mcp", "both"] as const) {
    const grants = [{ ...grant, surface }];
    const p = policyFor(grants, r);
    expect(p.injects).toEqual([]);
    expect(p.mcp_injects).toHaveLength(1);
    expect(p.mcp_injects?.[0]).toMatchObject({
      hosts: [host],
      mcp_tool: "find",
      header_name: "X_MCP",
    });
    expect(serversFor(grants, r).servers.length).toBe(surface === "cli" ? 0 : 1);
  }
  expect(() => policyFor([grant, { ...grant, surface: "mcp" }], r)).toThrow();
});

test("local stdio has no network authority", () => {
  const r = registry({
    ...base,
    hosts: [],
    mcp: { transport: "stdio", command: "docs", binSource: "bundled" },
  });
  const p = policyFor([grant], r);
  expect(p.network.allow_hosts).toEqual([]);
  expect(selectedHosts(resolveConnections([grant],r)[0]!)).toEqual([]);
  expect(p.gates).toBeUndefined();
  expect(serversFor([grant], r).bundles).toEqual(["integrations-cli"]);
});

test("invalid MCP definitions fail before compilation", () => {
  for (const mcpTool of ["", "a b", "a\n", "ä".repeat(65)]) {
    expect(() =>
      registry({ ...base, operations: [{ grants: ["read"], match: { mcpTool } }] }),
    ).toThrow();
  }
  for (const override of [
    { provider: "engrams" },
    { mcp: { ...base.mcp, endpoint: "//elsewhere.test" } },
    { credential: { source: "none", injects: [] } },
    { mcp: { transport: "stdio", command: "docs", binSource: "uploaded" } },
    {
      mcp: {
        transport: "stdio",
        command: "docs",
        binSource: "image",
        env: { ENGRAM_TOOLS: "bad" },
      },
    },
  ])
    expect(() => registry({ ...base, ...override })).toThrow();
});

test("extra authority stays out of native descriptors", async () => {
  const r = registry({
    ...base,
    operations: [...base.operations, { grants: ["docs:extra"], match: { mcpTool: "extra" } }],
  });
  const { policy, mcp } = await sessionFor(
    [
      { ...grant, visible: true },
      { ...grant, operation: "docs:extra", visible: false },
    ],
    r,
    {},
  );
  expect(policy.gates?.map((rule) => rule.mcp_tool)).toEqual(["find", "extra"]);
  expect(mcp.servers[0]?.allowedTools).toEqual(["find"]);
});

test("two named connections cannot silently share CLI settings", async () => {
  const r = registry({
    ...base,
    cli: { bins: ["docs"], doc: "Read docs" },
    operations: base.operations.map((op) => ({ ...op, surfaces: ["cli", "mcp"] })),
  });
  const first = { ...grant, visible: true };
  await expect(
    sessionFor([first, { ...first, connectionId: "secondary" }], r, {}),
  ).rejects.toThrow("same CLI");
});

function binding(revision: string, ownerKind: "org" | "user" = "org") {
  return { id: "slot", revision, ownerKind, method: "authorization_code" as const };
}

test("native authorization never emits a public gate or a provider token", async () => {
  const r = registry({
    ...base,
    mcp: {
      ...base.mcp,
      authorization: { issuer: "https://issuer.example.test", scopes: ["read"] },
    },
  });
  expect(() => policyFor([grant], r)).toThrow("Connect");
  const inputs = [{ ...grant, visible: true, credentialScope: "user" as const }];
  const result = await sessionFor(inputs, r, {}, async (item) => {
    expect(item.credentialScope).toBe("user");
    return binding("version-1", "user");
  });
  expect(result.bindings.get(grant.connectionId)).toEqual(binding("version-1", "user"));
  expect(result.policy.gates).toBeUndefined();
  expect(result.policy.mcp_injects?.[0]?.mint_source).toEqual({
    oauth_binding: {
      revision: "version-1",
      provider: "docs",
      endpoint: "https://docs.example.test/mcp?version=2",
    },
  });
  expect(JSON.stringify(result.mcp.servers)).not.toContain("version-1");
});

test("personal credentials never resolve for unattended callers", async () => {
  const { bindingKey } = await import("../integrations/authorization.ts");
  expect(() => bindingKey("one", true)).toThrow("organization");
  expect(bindingKey("one", true, "member")).toMatchObject({ ownerKind: "user", ownerId: "member" });
  expect(bindingKey("one", false, "member")).toMatchObject({ ownerKind: "org", ownerId: "one" });
});

test("one connection cannot mix owners across MCP powers", async () => {
  const r = registry({
    ...base,
    mcp: {
      ...base.mcp,
      authorization: { issuer: "https://issuer.example.test", scopes: ["read"] },
    },
  });
  await expect(
    sessionFor(
      [
        { ...grant, visible: true, credentialScope: "user" as const },
        { ...grant, visible: false, credentialScope: "org" as const },
      ],
      r,
      {},
      async () => binding("wrong"),
    ),
  ).rejects.toThrow("credential owner");
});

test("a saved OAuth target can await review without granting any tools", () => {
  const r = registry({
    ...base,
    mcp: {
      ...base.mcp,
      authorization: { issuer: "https://issuer.example.test", scopes: ["read"] },
    },
    operations: [],
  });
  expect(() => policyFor([grant], r)).toThrow();
  expect(() => registry({ ...base, operations: [] })).toThrow();
});

test("built-in tools stay on their endpoint and respect the connection surface", () => {
  const registry = connectorRegistry();
  for (const surface of ["cli", "mcp", "both"] as const) {
    const dd = [{ ...grant, provider: "datadog", operation: "profiling:read", surface }];
    expect(policyFor(dd, registry).mcp_injects).toHaveLength(24);
    expect(serversFor(dd, registry).servers).toHaveLength(surface === "cli" ? 0 : 1);
    const linear = [{ ...grant, provider: "linear", operation: "issues:read", surface }];
    if (surface !== "cli") {
      expect(() => policyFor(linear, registry)).toThrow("Connect");
    }
    const policy = policyFor(linear, registry, {
      bindings: new Map([[grant.connectionId, binding("revision")]]),
    });
    const [connection] = resolveConnections(linear, registry);
    const expectedHosts = new Set([...policy.injects, ...(policy.mcp_injects ?? [])].flatMap(i => i.hosts));
    expect(new Set(selectedHosts(connection!))).toEqual(expectedHosts);
    expect(policy.injects.length > 0).toBe(surface !== "mcp");
    for (const inject of policy.injects) expect(inject.hosts).toEqual(["api.linear.app"]);
    const remote = policy.mcp_injects ?? [];
    expect(remote.length > 0).toBe(surface !== "cli");
    for (const inject of remote) {
      expect(inject.mint_source).toEqual({
        oauth_binding: {
          provider: "linear",
          revision: "revision",
          endpoint: "https://mcp.linear.app/mcp",
        },
      });
      expect(inject.hosts).toEqual(["mcp.linear.app"]);
      expect(inject.path_globs).toEqual(["/mcp"]);
      expect(["list_issues", "get_issue", "list_comments"]).toContain(inject.mcp_tool ?? "");
      expect(inject.header_name).toBe("Authorization");
    }
  }
});

test("only connection-scoped MCP authentication supports named HTTP accounts", async () => {
  const named = { ...base, connectionModel: "named" };
  expect(() => registry(named)).toThrow("named");
  const r = registry({
    ...named,
    mcp: {
      ...base.mcp,
      authorization: { issuer: "https://auth.example.test", scopes: ["read"] },
    },
  });
  const first = { ...grant, visible: true };
  const second = { ...first, connectionId: "second" };
  for (const item of [first, second]) {
    const { policy } = await sessionFor([item], r, {}, async ({ connectionId }) =>
      binding(connectionId),
    );
    expect(policy.mcp_injects?.[0]?.mint_source).toMatchObject({
      oauth_binding: { revision: item.connectionId },
    });
  }
  await expect(sessionFor([first, second], r, {})).rejects.toThrow(
    "Duplicate MCP server",
  );
});

test("confidential consent requires a provisioned client and an approved token URL", () => {
  const auth = { issuer: "https://issuer.example.test", scopes: ["read"], clientId: "registered" };
  const authentication = {
    method: "client_secret_basic",
    secretRef: "mcp.example",
    tokenEndpoint: "https://issuer.example.test/token",
  };
  const parse = (overrides: object) =>
    registry({
      ...base,
      mcp: { ...base.mcp, authorization: { ...auth, authentication, ...overrides } },
    });
  expect(parse({}).get("docs")?.mcp).toMatchObject({ authorization: { authentication } });
  expect(() => parse({ clientId: undefined })).toThrow();
  expect(() => parse({ allowRegistration: true })).toThrow();
  expect(() =>
    parse({ authentication: { ...authentication, secretRef: "other.token" } }),
  ).toThrow();
  expect(() =>
    parse({
      authentication: { ...authentication, tokenEndpoint: "http://issuer.example.test/token" },
    }),
  ).toThrow();
});

test("persisted native grants reject incompatible credentials and unsupported readers", async () => {
  const { resolveConnections } = await import("../connectors/resolve.ts");
  const { storeGrant, readGrant } = await import("../db/profiles.ts");
  const native = registry({
    ...base,
    mcp: {
      ...base.mcp,
      authorization: { issuer: "https://issuer.example.test", scopes: ["read"] },
    },
  });
  const personal = {
    ...grant,
    resourceConstraints: [],
    credentialScope: "user" as const,
    surface: "mcp" as const,
  };
  const authority = resolveConnections([personal], native)[0]!.powers[0]!.authority;
  const stored = storeGrant({ ...personal, authority });
  expect(stored.operation).toBe("v1/docs:read");
  expect(() => readGrant({ ...stored, operation: "v2/docs:read" })).toThrow("Unsupported");
  expect(readGrant(storeGrant(personal))).toEqual(personal);
  const saved = { ...readGrant(stored), provider: "docs" };
  for (const changed of [
    base,
    { ...base, credential: { source: "inject", injects: [{ header: "X-Key", secretRef: "KEY" }] } },
  ]) {
    expect(() => policyFor([saved], registry(changed))).toThrow(
      "authentication changed",
    );
  }
});

test("only interactive members can use personal consent", () => {
  expect(requestIdentity(new Headers(), "member", false)).toEqual({
    kind: "interactive",
    memberId: "member",
  });
  for (const headers of [
    new Headers({ "x-api-key": "engk_test" }),
    new Headers({ authorization: "Bearer engk_test" }),
  ]) {
    expect(requestIdentity(headers, "member", false)).toEqual({ kind: "unattended" });
  }
  expect(requestIdentity(new Headers(), "service", true)).toEqual({ kind: "unattended" });
});

test("MCP server names cannot overlap the qualified tool delimiter", () => {
  expect(() => registry({ ...base, provider: "docs_" })).toThrow("Reserved MCP");
  expect(() => registry({ ...base, provider: "docs_api" })).not.toThrow();
});
