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
      authorization: z
        .strictObject({
          issuer: z
            .string()
            .url()
            .refine((value) => {
              const url = new URL(value);
              return (
                url.protocol === "https:" &&
                !url.username &&
                !url.password &&
                !url.search &&
                !url.hash &&
                !url.port
              );
            }),
          scopes: z.array(z.string().regex(/^[\x21\x23-\x5b\x5d-\x7e]{1,200}$/)).max(50),
          clientId: literal.optional(),
          allowRegistration: z.boolean().optional(),
        })
        .optional(),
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
  for (const op of operations) {
    if (!op.surfaces) continue;
    if (!mcp || !cli) throw new Error("Explicit operation surfaces require a dual connector");
    if (isTool(op.match)) {
      if (
        !op.surfaces.includes("mcp") ||
        (mcp.transport === "stdio" && op.surfaces.includes("cli"))
      )
        throw new Error("Invalid MCP tool surfaces");
    } else if (mcp.transport === "http" && op.surfaces.includes("mcp")) {
      throw new Error("Remote MCP cannot grant API access");
    }
  }
  if (!mcp) {
    if (tools.length) throw new Error("MCP operations require an MCP server");
    return;
  }
  for (const setting of connector.settings ?? []) {
    if (setting.env) key.parse(setting.env);
  }
  for (const name of Object.keys(cli?.dummyEnv ?? {})) key.parse(name);
  if (provider === "engrams" || provider.includes("__") || provider.endsWith("_"))
    throw new Error("Reserved MCP server name");
  if (tools.some((op) => op.asset && isTool(op.match) && op.match.mcpTool.includes("*")))
    throw new Error("An MCP asset needs an exact tool name");
  if (mcp.transport === "http") {
    if (!tools.length && !(mcp.authorization && !operations.length && credential.source === "none")) throw new Error("HTTP MCP requires a tool operation");
    if (mcp.host && !hosts.includes(mcp.host)) throw new Error("MCP host must be a connector host");
    if (!mcp.host && hosts.length > 1) throw new Error("Specify the MCP host");
    return;
  }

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
  return c.operations.filter((op) => {
    if (!op.grants.includes(power)) return false;
    if (!c.mcp || surface === "both") return true;
    if (op.surfaces) return op.surfaces.includes(surface);
    if (isTool(op.match)) return surface === "mcp";
    return surface === "cli" || c.mcp.transport === "stdio";
  });
}

export interface PlannedOperationGrant {
  grant: IntegrationGrantSelection;
  connector: Connector;
  surface: Surface;
  operations: Operation[];
}

export function resolveOperations(
  grants: readonly IntegrationGrantSelection[],
  registry: Map<string, Connector>,
): PlannedOperationGrant[] {
  const plan: PlannedOperationGrant[] = [];
  const selected = new Map<string, Surface>();
  const owners = new Map<string, string>();
  const identities = new Map<string, boolean>();
  const needsTool = new Set<string>();
  const hasTool = new Set<string>();
  for (const grant of grants) {
    const connector = registry.get(grant.provider);
    if (!connector) continue;
    const options = surfaces(connector);
    const surface = grant.surface ?? options[0]!;
    const operations = operationsFor(connector, grant.operation, surface);
    if (!options.includes(surface) || (connector.mcp && !operations.length))
      throw new Error(`Unsupported surface for ${connector.provider} ${grant.operation}`);
    if (nativeAuthorization(connector)) {
      const personal = grant.userScoped === true;
      const priorOwner = identities.get(grant.connectionId);
      if (priorOwner !== undefined && priorOwner !== personal)
        throw new Error("Choose one credential owner per connection");
      identities.set(grant.connectionId, personal);
    }
    const prior = selected.get(grant.connectionId);
    if (prior && prior !== surface) throw new Error("Choose one surface for each connection");
    selected.set(grant.connectionId, surface);
    if (surface !== "cli" && connector.mcp) {
      const owner = owners.get(connector.provider);
      if (owner && owner !== grant.connectionId) throw new Error("Duplicate MCP server name");
      owners.set(connector.provider, grant.connectionId);
      if (connector.mcp.transport === "http") {
        needsTool.add(grant.connectionId);
        if (operations.some((op) => isTool(op.match))) hasTool.add(grant.connectionId);
      }
    }
    plan.push({ grant, connector, surface, operations });
  }
  for (const id of needsTool) {
    if (!hasTool.has(id)) throw new Error("Select at least one MCP tool for this connection");
  }
  return plan;
}

export function remoteHost(mcp: Extract<McpFacet, { transport: "http" }>, hosts: string[]) {
  const host = mcp.host ?? (hosts.length === 1 ? hosts[0] : undefined);
  if (!host || !hosts.includes(host) || !/^[a-z0-9][a-z0-9.-]*$/.test(host))
    throw new Error("MCP requires an exact configured host");
  return host;
}

export function nativeAuthorization(c: Connector | undefined) {
  return c?.mcp?.transport === "http" ? c.mcp.authorization : undefined;
}
