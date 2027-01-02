import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { Connector, Operation } from "./schema.ts";

const envValue = z.string().regex(/^[^\0\r\n]*$/);
const literal = envValue.max(4096);
const key = z
  .string()
  .regex(/^(?!(?:ENGRAM|CODEX|ANTHROPIC|CLAUDE|OPENAI|AWS_BEDROCK)_)[A-Za-z_][A-Za-z_0-9]*$/);
const environment = z.record(key, literal);
const endpoint = z
  .string()
  .regex(/^\/(?!\/)[^\\#*\s\p{Cc}]*$/u)
  .refine((path) => {
    const url = URL.parse(path, "https://example.test");
    return !!url && url.pathname + url.search === path && !url.pathname.includes("//");
  });
const hostSchema = z.string().regex(/^[a-z0-9][a-z0-9.-]*$/);
const command = z
  .string()
  .regex(/^(?:\/)?[A-Za-z0-9_-][A-Za-z0-9._-]*(?:\/[A-Za-z0-9_-][A-Za-z0-9._-]*)*$/);
const args = z.array(literal).max(128);

export const clientAuthentication = z.strictObject({
  method: z.enum(["client_secret_post", "client_secret_basic", "private_key_jwt"]),
  secretRef: z.string().regex(/^mcp\.[a-zA-Z0-9_.-]{1,120}$/),
  keyId: literal.max(256).optional(),
  tokenEndpoint: z
    .string()
    .url()
    .refine((value) => {
      const url = new URL(value);
      return url.protocol === "https:" && !url.username && !url.password && !url.hash && !url.port;
    }),
});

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
          clientId: literal
            .min(1)
            .refine((value) => value === value.trim())
            .optional(),
          authentication: clientAuthentication.optional(),
          allowRegistration: z.boolean().optional(),
        })
        .refine(
          (auth) => !auth.authentication || (!!auth.clientId && !auth.allowRegistration),
          "A confidential client requires manual registration",
        )
        .optional(),
      endpoint,
      host: hostSchema,
      doc: literal.optional(),
    })
    .partial({ host: true }),
  z.strictObject({
    transport: z.literal("stdio"),
    command,
    args: args.optional(),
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

function isUnreservedName(name: string) {
  return name !== "engrams" && !name.includes("__") && !name.endsWith("_");
}

const selection = {
  name: z.string().regex(/^[a-z0-9][a-z0-9_-]*$/).refine(isUnreservedName),
  allowedTools: z.array(toolSchema.shape.mcpTool),
  writeTools: z.array(toolSchema.shape.mcpTool),
};

const compiledHost = hostSchema.refine((host) => {
  const labels = host.split(".");
  return (
    labels.length >= 2 &&
    labels.every((label) => label.length > 0 && !label.startsWith("-") && !label.endsWith("-"))
  );
});

const compiledServer = z
  .discriminatedUnion("transport", [
    z.strictObject({
      ...selection,
      transport: z.literal("http"),
      url: z.string().refine((raw) => {
        // The URL parser rewrites some numeric hosts. The compiler keeps their spelling.
        const parts = /^https:\/\/([^/]+)(\/.*)$/s.exec(raw);
        if (!parts || !URL.canParse(raw)) return false;
        const [, host, path] = parts;
        return compiledHost.safeParse(host).success && endpoint.safeParse(path).success;
      }),
    }),
    z.strictObject({
      ...selection,
      transport: z.literal("stdio"),
      command,
      args,
      // A list of hosts from a setting can exceed the connector literal limit.
      env: z.record(key, envValue),
    }),
  ])
  .refine(({ transport, allowedTools, writeTools }) => {
    if (!allowedTools.length)
      return transport === "stdio" && writeTools.length === 1 && writeTools[0] === "*";
    const allowed = new Set(allowedTools);
    return writeTools.every((name) => allowed.has(name));
  });

const savedServer = z.transform((input, ctx) => {
  const result = compiledServer.safeParse(input);
  // Zod can omit an own __proto__ key even in a strict object.
  if (!result.success || !isDeepStrictEqual(result.data, input)) {
    ctx.addIssue({ code: "custom", message: "Invalid saved MCP server" });
    return z.NEVER;
  }
  return result.data;
});

export const compiledMcpServers = z
  .array(savedServer)
  .refine((servers) => new Set(servers.map((server) => server.name)).size === servers.length);
export type CompiledMcpServer = z.infer<typeof compiledMcpServers>[number];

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
  if (!isUnreservedName(provider)) throw new Error("Reserved MCP server name");
  if (tools.some((op) => op.asset && isTool(op.match) && op.match.mcpTool.includes("*")))
    throw new Error("An MCP asset needs an exact tool name");
  if (mcp.transport === "http") {
    if (!tools.length && !(mcp.authorization && !operations.length && credential.source === "none"))
      throw new Error("HTTP MCP requires a tool operation");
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

export type CredentialKind = "native" | "public" | "legacy";

export function requirements(connector: Connector, surface: Surface, operations: Operation[]) {
  const legacy = connector.credential.source === "none" ? "public" : "legacy";
  const remote = connector.mcp?.transport === "http" && operations.some((op) => isTool(op.match));
  const api = operations.some((op) => !isTool(op.match));
  const mcp: CredentialKind | undefined = remote
    ? nativeAuthorization(connector)
      ? "native"
      : legacy
    : undefined;
  const needsLegacy = (api && legacy === "legacy") || mcp === "legacy";
  const authority =
    remote || (connector.mcp && surface !== "cli") || legacy === "public"
      ? [surface, connector.mcp?.transport ?? "api", api ? legacy : "-", mcp ?? "-"].join(":")
      : undefined;
  return {
    mcp,
    needsLegacy,
    authority,
    personal: !!connector.userCredential || (!needsLegacy && mcp === "native"),
  };
}

export function remoteHost(mcp: Extract<McpFacet, { transport: "http" }>, hosts: string[]) {
  const host = mcp.host ?? (hosts.length === 1 ? hosts[0] : undefined);
  if (!host || !hosts.includes(host) || !hostSchema.safeParse(host).success)
    throw new Error("MCP requires an exact configured host");
  return host;
}

export function nativeAuthorization(c: Connector | undefined) {
  return c?.mcp?.transport === "http" ? c.mcp.authorization : undefined;
}
