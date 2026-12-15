import { expect, test } from "bun:test";
import {
  compileIntegrationPolicy,
  compileSessionIntegrations,
  compileMcpIntegrations,
  connectorStatus,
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

test("extra authority stays out of native descriptors", () => {
  const r = registry({
    ...base,
    operations: [...base.operations, { grants: ["docs:extra"], match: { mcpTool: "extra" } }],
  });
  const { policy, mcp } = compileSessionIntegrations(
    [
      { ...grant, visible: true },
      { ...grant, operation: "docs:extra", visible: false },
    ],
    r,
    {},
    false,
  );
  expect(policy.gates?.map((rule) => rule.mcp_tool)).toEqual(["find", "extra"]);
  expect(mcp.servers[0]?.allowedTools).toEqual(["find"]);
});

test("two named connections cannot silently share CLI settings", () => {
  const r = registry({
    ...base,
    cli: { bins: ["docs"], doc: "Read docs" },
    operations: base.operations.map((op) => ({ ...op, surfaces: ["cli", "mcp"] })),
  });
  const first = { ...grant, visible: true };
  expect(() =>
    compileSessionIntegrations([first, { ...first, connectionId: "secondary" }], r, {}, false),
  ).toThrow("same CLI");
});
