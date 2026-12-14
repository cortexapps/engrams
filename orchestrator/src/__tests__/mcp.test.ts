import { expect, test } from "bun:test";
import {
  compileIntegrationPolicy,
  compileMcpIntegrations,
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

test("public MCP gates grant no unrestricted host and carry no credentials", () => {
  const r = registry(base);
  const p = compileIntegrationPolicy([grant], r);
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
  expect(p.network.allow_hosts).toEqual([]);
  expect(p.injects).toEqual([]);
  expect(connectorStatus(r.get("docs")!, new Set(), [])).toBe("connected");
  expect(compileMcpIntegrations([grant], r).servers).toEqual([
    {
      name: "docs",
      transport: "http",
      url: "https://docs.example.test/mcp?version=2",
      allowedTools: ["find"],
      writeTools: [],
    },
  ]);
  expect(() => compileMcpIntegrations([grant, { ...grant, connectionId: "second" }], r)).toThrow();
});

test("an explicit CLI-backed power uses only the remote host's headers", () => {
  const host = base.hosts[0]!;
  const api = "api.example.test";
  const r = registry({
    ...base,
    hosts: [api, host],
    mcp: { ...base.mcp, host },
    credential: {
      source: "inject",
      injects: [
        { header: "X-Key", secretRef: "KEY", hosts: [api] },
        { header: "X_MCP", secretRef: "REMOTE", hosts: [host] },
      ],
    },
    cli: { bins: ["docs"], doc: "Read docs", usesMcp: true },
  });
  for (const surface of ["cli", "mcp", "both"] as const) {
    const grants = [{ ...grant, surface }];
    const p = compileIntegrationPolicy(grants, r);
    expect(p.injects).toEqual([]);
    expect(p.mcp_injects).toHaveLength(1);
    expect(p.mcp_injects?.[0]).toMatchObject({
      hosts: [host],
      mcp_tool: "find",
      header_name: "X_MCP",
    });
    expect(compileMcpIntegrations(grants, r).servers.length).toBe(surface === "cli" ? 0 : 1);
  }
  expect(() => compileIntegrationPolicy([grant, { ...grant, surface: "mcp" }], r)).toThrow();
});

test("local stdio has no network authority", () => {
  const r = registry({
    ...base,
    hosts: [],
    mcp: { transport: "stdio", command: "docs", binSource: "bundled" },
  });
  const p = compileIntegrationPolicy([grant], r);
  expect(p.network.allow_hosts).toEqual([]);
  expect(p.gates).toBeUndefined();
  expect(compileMcpIntegrations([grant], r).bundles).toEqual(["integrations-cli"]);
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

test("built-in tools stay on their endpoint and respect the connection surface", () => {
  const registry = connectorRegistry();
  for (const surface of ["cli", "mcp", "both"] as const) {
    const dd = [{ ...grant, provider: "datadog", operation: "profiling:read", surface }];
    expect(compileIntegrationPolicy(dd, registry).mcp_injects).toHaveLength(24);
    expect(compileMcpIntegrations(dd, registry).servers).toHaveLength(surface === "cli" ? 0 : 1);
    const linear = [{ ...grant, provider: "linear", operation: "issues:read", surface }];
    const policy = compileIntegrationPolicy(linear, registry);
    expect(policy.injects.length > 0).toBe(surface !== "mcp");
    for (const inject of policy.injects) expect(inject.hosts).toEqual(["api.linear.app"]);
    const remote = policy.mcp_injects ?? [];
    expect(remote.length > 0).toBe(surface !== "cli");
    for (const inject of remote) {
      expect(inject.hosts).toEqual(["mcp.linear.app"]);
      expect(inject.path_globs).toEqual(["/mcp"]);
      expect(["list_issues", "get_issue", "list_comments"]).toContain(inject.mcp_tool ?? "");
      expect(inject.header_name).toBe("Authorization");
    }
  }
});
