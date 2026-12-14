import { z } from "zod";
import type { Connector, IntegrationGrantSelection, Operation } from "./registry.ts";

const literal = z
  .string()
  .max(4096)
  .regex(/^[^\0\r\n]*$/);
const key = z
  .string()
  .regex(/^(?!(?:ENGRAM|CODEX|ANTHROPIC|CLAUDE|OPENAI|AWS_BEDROCK)_)[A-Za-z_][A-Za-z_0-9]*$/);
const environment = z.record(key, literal);
export const facetSchema = z.discriminatedUnion("transport", [
  z
    .strictObject({
      transport: z.literal("http"),
      endpoint: z
        .string()
        .regex(/^\/(?!\/)[^\\#*\s\p{Cc}]*$/u)
        .refine((path) => {
          const url = new URL(path, "https://example.test");
          return url.pathname + url.search === path && !url.pathname.includes("//");
        }),
      host: z.string().regex(/^[a-z0-9][a-z0-9.-]*$/),
      doc: literal.optional(),
    })
    .partial({ host: true }),
  z.strictObject({
    transport: z.literal("stdio"),
    command: z
      .string()
      .regex(/^(?:\/)?[A-Za-z0-9_-][A-Za-z0-9._-]*(?:\/[A-Za-z0-9_-][A-Za-z0-9._-]*)*$/),
    args: z.array(literal).max(128).optional(),
    binSource: z.enum(["image", "bundled", "uploaded"]),
    bundle: z
      .string()
      .regex(/^[a-z0-9_-]{1,64}$/)
      .optional(),
    dummyEnv: environment.optional(),
    env: environment.optional(),
    doc: literal.optional(),
  }),
]);
export const toolSchema = z.strictObject({
  mcpTool: z
    .string()
    .regex(/^[^\s\p{Cc}]+$/u)
    .refine((name) => Buffer.byteLength(name) <= 128),
  access: z.enum(["read", "write"]).optional(),
});

export type McpFacet = z.infer<typeof facetSchema>;
export type McpToolMatch = z.infer<typeof toolSchema>;
export type Surface = "cli" | "mcp" | "both";

export function isTool(match: Operation["match"]): match is McpToolMatch {
  return !!match && "mcpTool" in match;
}

export function checkFacet(connector: Connector) {
  const { provider, mcp, operations, credential, hosts, cli } = connector;
  const tools = operations.filter((op) => isTool(op.match));
  if (!mcp) {
    if (tools.length || cli?.usesMcp) throw new Error("MCP operations require an MCP server");
    return;
  }
  for (const setting of connector.settings ?? []) {
    if (setting.env) key.parse(setting.env);
  }
  for (const name of Object.keys(cli?.dummyEnv ?? {})) key.parse(name);
  if (provider === "engrams" || provider.includes("__"))
    throw new Error("Reserved MCP server name");
  if (tools.some((op) => op.asset && isTool(op.match) && op.match.mcpTool.includes("*")))
    throw new Error("An MCP asset needs an exact tool name");
  if (mcp.transport === "http") {
    if (!tools.length) throw new Error("HTTP MCP requires a tool operation");
    if (mcp.host && !hosts.includes(mcp.host)) throw new Error("MCP host must be a connector host");
    if (!mcp.host && hosts.length > 1) throw new Error("Specify the MCP host");
    return;
  }
  if (cli?.usesMcp) throw new Error("CLI-backed MCP powers require HTTP");
  if ((mcp.binSource === "uploaded") !== !!mcp.bundle)
    throw new Error("Only uploaded MCP binaries require a bundle");
  if (mcp.binSource !== "image" && mcp.command.includes("/"))
    throw new Error("Use a bare command for bundle binaries");
  if (credential.source !== "none" && !operations.some((op) => op.match && !isTool(op.match)))
    throw new Error("Authenticated stdio needs outbound API operations");
  if (tools.some((op) => op.asset)) throw new Error("Stdio tools cannot emit proxy assets");
}

export function surfaces(c: Connector): Surface[] {
  if (!c.mcp) return ["cli"];
  return c.cli ? ["cli", "mcp", "both"] : ["mcp"];
}

export function operationsFor(c: Connector, power: string, surface: Surface) {
  const ops = c.operations.filter((op) => op.grants.includes(power));
  if (!c.mcp || surface === "both") return ops;
  if (surface === "mcp")
    return c.mcp.transport === "stdio" ? ops : ops.filter((op) => isTool(op.match));
  const api = ops.filter((op) => !isTool(op.match));
  return api.length || !c.cli?.usesMcp ? api : ops;
}

export function resolveSurfaces(
  grants: readonly IntegrationGrantSelection[],
  registry: Map<string, Connector>,
) {
  const selected = new Map<string, Surface>();
  const owners = new Map<string, string>();
  const needsTool = new Set<string>();
  const hasTool = new Set<string>();
  for (const grant of grants) {
    const c = registry.get(grant.provider);
    if (!c) continue;
    const options = surfaces(c);
    const surface = grant.surface ?? options[0]!;
    if (
      !options.includes(surface) ||
      (c.mcp && !operationsFor(c, grant.operation, surface).length)
    ) {
      throw new Error(`Unsupported surface for ${c.provider} ${grant.operation}`);
    }
    if (surface !== "cli" && c.mcp) {
      const owner = owners.get(c.provider);
      if (owner && owner !== grant.connectionId) throw new Error("Duplicate MCP server name");
      owners.set(c.provider, grant.connectionId);
      if (c.mcp.transport === "http") {
        needsTool.add(grant.connectionId);
        if (operationsFor(c, grant.operation, surface).some((op) => isTool(op.match)))
          hasTool.add(grant.connectionId);
      }
    }
    const prior = selected.get(grant.connectionId);
    if (prior && prior !== surface) throw new Error("Choose one surface for each connection");
    selected.set(grant.connectionId, surface);
  }
  for (const id of needsTool) {
    if (!hasTool.has(id)) throw new Error("Select at least one MCP tool for this connection");
  }
  return selected;
}

export function remoteHost(mcp: Extract<McpFacet, { transport: "http" }>, hosts: string[]) {
  const host = mcp.host ?? (hosts.length === 1 ? hosts[0] : undefined);
  if (!host || !hosts.includes(host) || !/^[a-z0-9][a-z0-9.-]*$/.test(host))
    throw new Error("MCP requires an exact configured host");
  return host;
}
