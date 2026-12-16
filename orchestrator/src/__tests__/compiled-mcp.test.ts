import { expect, test } from "bun:test";
import { compiledMcpServers } from "../connectors/mcp.ts";
import { parseConnector } from "../connectors/registry.ts";
import { serversFor } from "./projections.ts";

const http = {
  name: "docs",
  transport: "http",
  url: "https://docs.example.test/mcp?version=2",
  allowedTools: ["find"],
  writeTools: [],
};
const stdio = {
  name: "local",
  transport: "stdio",
  command: "docs",
  args: [],
  env: {},
  allowedTools: [],
  writeTools: ["*"],
};

test.each(["docs.example.test", "192.0.2.01"])("preserve the host and tool lists for %s", (host) => {
  const base = {
    protocol: "http",
    credential: { source: "none" },
    hosts: [],
    operations: [{ grants: ["docs:read"] }],
    mcp: { transport: "stdio", binSource: "image", command: "docs" },
  };
  const connectors = [
    {
      ...base,
      provider: "docs",
      hosts: [host],
      operations: [
        { grants: ["docs:read"], match: { mcpTool: "find", access: "read" } },
        { grants: ["docs:extra"], match: { mcpTool: "delete" } },
      ],
      mcp: { transport: "http", endpoint: "/mcp?version=2" },
    },
    { ...base, provider: "local" },
    {
      ...base,
      provider: "edit_docs",
      operations: [
        { grants: ["docs:read"], match: { mcpTool: "get_*", access: "read" } },
        { grants: ["docs:read"], match: { mcpTool: "put_*" } },
      ],
      mcp: { ...base.mcp, args: ["$literal"], env: { MODE: "$value" } },
      settings: [{ name: "hosts", kind: "hosts", label: "Hosts", env: "DOC_HOSTS" }],
    },
  ];
  const registry = new Map(connectors.map((c) => [c.provider, parseConnector(c, "fixture")]));
  const domain = `${"a".repeat(60)}.${"b".repeat(60)}.test`;
  const hosts = Array.from({ length: 40 }, (_, i) => `${i}.${domain}`).join(",");
  const grant = (provider: string) => ({
    provider,
    connectionId: provider,
    operation: "docs:read",
    resourceConstraints: [],
  });
  const hidden = { ...grant("docs"), operation: "docs:extra", visible: false };
  const { servers } = serversFor(
    [grant("docs"), hidden, grant("local"), { ...grant("edit_docs"), settings: { hosts } }],
    registry,
  );
  const json = JSON.parse(JSON.stringify(servers));
  expect(json).toStrictEqual([
    { ...http, url: `https://${host}/mcp?version=2` },
    stdio,
    {
      ...stdio,
      name: "edit_docs",
      args: ["$literal"],
      env: { MODE: "$value", DOC_HOSTS: hosts },
      allowedTools: ["get_*", "put_*"],
      writeTools: ["put_*"],
    },
  ]);
  expect(compiledMcpServers.parse(json)).toStrictEqual(json);
  expect(compiledMcpServers.parse(serversFor([hidden], registry).servers)).toStrictEqual([]);
});

function without(server: object, key: string) {
  return Object.fromEntries(Object.entries(server).filter(([name]) => name !== key));
}

const invalid: [string, unknown][] = [
  ["encoded list", JSON.stringify([http])],
  ["null", null],
  ["duplicate name", [http, { ...stdio, name: http.name }]],
  ["HTTP with stdio fields", [{ ...stdio, transport: "http" }]],
  ["stdio with HTTP fields", [{ ...http, transport: "stdio" }]],
  ["header", [{ ...http, headers: { Authorization: "private" } }]],
  ["server prototype", [{ ...http, ["__proto__"]: "private" }]],
  ["environment prototype", [{ ...stdio, env: { ["__proto__"]: "private" } }]],
  ["empty HTTP allowlist", [{ ...http, allowedTools: [], writeTools: ["*"] }]],
  ["unrestricted stdio reads", [{ ...stdio, writeTools: [] }]],
  ["partial stdio writes", [{ ...stdio, writeTools: ["find"] }]],
  ["stdio wildcard outside allowlist", [{ ...stdio, allowedTools: ["find"] }]],
  ["unlisted write", [{ ...http, writeTools: ["put"] }]],
  ["invalid command", [{ ...stdio, command: "../docs" }]],
  ["invalid argument", [{ ...stdio, args: ["bad\0arg"] }]],
  ["invalid environment value", [{ ...stdio, env: { MODE: "bad\0value" } }]],
];
for (const server of [http, stdio]) {
  for (const key of Object.keys(server))
    invalid.push([`${server.transport} without ${key}`, [without(server, key)]]);
}
for (const name of ["", "engrams", "docs__api", "docs_", "Docs", "-docs"])
  invalid.push([`invalid name ${JSON.stringify(name)}`, [{ ...http, name }]]);
for (const url of [
  "http://docs.example.test/mcp",
  "https://user:pass@docs.example.test/mcp",
  "https://docs.example.test:443/mcp",
  "https://999.999.999.999/mcp",
  "https://docs..test/mcp",
  "https://docs-.test/mcp",
  "https://docs.example.test/mcp#",
  "https://docs.example.test/mcp/../other",
  "https://docs.example.test/mcp/%2e%2e/other",
  "https://docs.example.test/mcp//other",
  "https://docs.example.test//mcp",
  "https://docs.example.test//[",
  "https://docs.example.test",
  "https://docs.example.test/mcp\n",
])
  invalid.push([`invalid URL ${JSON.stringify(url)}`, [{ ...http, url }]]);
for (const tool of ["", "a b", "a\n", "ä".repeat(65)])
  invalid.push([`invalid tool ${JSON.stringify(tool)}`, [{ ...http, allowedTools: [tool] }]]);
for (const key of ["ENGRAM_X", "CLAUDE_X", "CODEX_X", "ANTHROPIC_X", "OPENAI_X", "AWS_BEDROCK_X"])
  invalid.push([`reserved variable ${key}`, [{ ...stdio, env: { [key]: "private" } }]]);

test.each(invalid)("reject invalid saved descriptor shapes, %s", (_, value) => {
  expect(compiledMcpServers.safeParse(value).success).toBe(false);
});
