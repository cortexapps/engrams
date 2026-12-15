import { z } from "zod";

// Only hydrate fields the form can round-trip. Other definitions stay in the JSON editor.
const optional = z.string().optional();
const env = z.record(z.string(), z.string()).optional();
const auth = z.strictObject({
  issuer: z.string(),
  scopes: z.array(z.string()),
  allowRegistration: z.boolean().optional(),
  clientId: optional,
  authentication: z
    .strictObject({
      method: z.string(),
      secretRef: z.string(),
      tokenEndpoint: z.string(),
      keyId: optional,
    })
    .optional(),
});
const definition = z.strictObject({
  provider: z.string(),
  protocol: z.literal("http"),
  connectionModel: z.literal("named").optional(),
  display: z
    .looseObject({
      name: optional,
      category: optional,
      icon: z.strictObject({ mono: optional, color: optional }).optional(),
    })
    .optional(),
  hosts: z.array(z.string()),
  credential: z.strictObject({
    source: z.enum(["inject", "none"]),
    injects: z
      .array(z.strictObject({ header: z.string(), template: optional, secretRef: z.string() }))
      .optional(),
  }),
  mcp: z
    .strictObject({
      transport: z.enum(["http", "stdio"]),
      host: optional,
      endpoint: optional,
      authorization: auth.optional(),
      command: optional,
      args: z.array(z.string()).optional(),
      binSource: z.enum(["image", "uploaded"]).optional(),
      bundle: optional,
      env,
      dummyEnv: env,
    })
    .optional(),
  graphqlEndpoint: optional,
  operations: z.array(
    z.strictObject({
      grants: z.array(z.string()).length(1),
      match: z.union([
        z.strictObject({ mcpTool: z.string(), access: z.enum(["read", "write"]).optional() }),
        z.strictObject({ method: z.string(), path: z.string() }),
        z.strictObject({ field: z.string(), operation: z.string() }),
      ]),
    }),
  ),
  cli: z
    .strictObject({
      bins: z.array(z.string()),
      binSource: z.enum(["uploaded", "bundled"]),
      doc: z.string(),
      bundle: optional,
      dummyEnv: env,
    })
    .optional(),
});
export function editableConnector(json: string) {
  const parsed = definition.safeParse(JSON.parse(json));
  if (!parsed.success) return;
  const c = parsed.data;
  if (c.mcp?.authorization && c.credential.source !== "none") return;
  if (c.connectionModel === "named" && !c.mcp?.authorization) return;
  return c;
}
