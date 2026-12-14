import { describe, expect, test } from "bun:test";
import { anonymousIdentity, validateMcpConfig } from "../mcp/config.ts";
import { mcpConfigFromProto, mcpConfigToProto } from "../mcp/contracts.ts";
import { reviewCatalog } from "../mcp/catalog.ts";
import { canonicalDigest } from "../mcp/hash.ts";
import { compileBindings, assertBindingCurrent } from "../mcp/bindings.ts";
import { validateMcpGrant } from "../mcp/types.ts";

const config = {
  endpoint: "https://tools.example.test/mcp",
  zone: "public",
  auth: { kind: "api_key" as const, secretRef: "mcp.service.api-key" },
};
const tool = {
  upstreamName: "Search.Documents",
  description: "Search documents",
  inputSchema: { type: "object" },
  classification: "read" as const,
  enabled: true,
};
const state = {
  configRevision: 1,
  authGeneration: 1,
  credentialIdentity: "account-a",
  catalogRevision: 1,
  revoked: false,
};
const grant = {
  connectionId: "c1",
  operation: "invoke",
  credentialScope: "org" as const,
  resourceConstraints: [],
  mcp: {
    upstreamName: tool.upstreamName,
    automationWrite: false,
    argumentConstraintDocuments: [],
    unrestricted: true,
  },
};

describe("MCP domain", () => {
  test("anonymous access binds an explicit read grant to one connection revision", () => {
    const anonymous = validateMcpConfig({ ...config, auth: { kind: "none" } });
    const request = mcpConfigToProto(anonymous);
    expect(mcpConfigFromProto(request)).toEqual(anonymous);
    for (const patch of [
      { authKind: "" },
      { apiKeySecretRef: "mcp.key" },
      { oauthClientRegistrationId: "client" },
      { shareWithOrgSessions: true },
    ])
      expect(() => mcpConfigFromProto({ ...request, ...patch })).toThrow();
    expect(() =>
      validateMcpConfig({ ...config, auth: { kind: "none", secretRef: "mcp.old" } }),
    ).toThrow();
    const connection = {
      id: "c1",
      alias: "docs",
      enabled: true,
      config: anonymous,
      state: { ...state, credentialIdentity: anonymousIdentity("c1", anonymous, 1, 1) },
      tools: reviewCatalog([tool]),
      grants: [grant],
    };
    expect(compileBindings([connection])[0]?.config.auth.kind).toBe("none");
    for (const invalid of [
      { config },
      { state },
      { state: { ...connection.state, authGeneration: 2 } },
      { state: { ...connection.state, configRevision: 2 } },
      { config: { ...anonymous, endpoint: "https://another.example.test/mcp" } },
      { tools: reviewCatalog([{ ...tool, classification: "write" }]) },
    ])
      expect(() => compileBindings([{ ...connection, ...invalid }])).toThrow();
  });
  test("accepts canonical endpoint and references only", () => {
    expect(validateMcpConfig(config)).toEqual(config);
    expect(
      validateMcpConfig({ ...config, endpoint: "https://tools/mcp", zone: "internal" }).zone,
    ).toBe("internal");
    expect(() =>
      validateMcpConfig({ ...config, endpoint: "https://bad..example.test/mcp" }),
    ).toThrow();
    for (const endpoint of [
      "http://tools.example.test/mcp",
      "https://127.0.0.1/mcp",
      "https://[::1]/mcp",
      "https://u:p@tools.example.test/mcp",
      "https://tools.example.test/mcp?q=1",
      "https://tools.example.test/mcp#x",
      "https://tools.example.test:443/mcp",
    ]) {
      expect(() => validateMcpConfig({ ...config, endpoint })).toThrow();
    }
    expect(() => validateMcpConfig({ ...config, token: "secret" })).toThrow();
    expect(() =>
      validateMcpConfig({
        ...config,
        auth: { kind: "api_key" as const, secretRef: "unrelated.key" },
      }),
    ).toThrow();
  });
  test("requires explicit tool scope and unrestricted selection", () => {
    expect(() => validateMcpGrant(grant)).not.toThrow();
    expect(() => validateMcpGrant({ ...grant, credentialScope: "user" })).toThrow();
    expect(() =>
      validateMcpGrant({ ...grant, mcp: { ...grant.mcp, unrestricted: false } }),
    ).toThrow();
    expect(() => validateMcpGrant({ ...grant, operation: tool.upstreamName })).toThrow();
    expect(() =>
      validateMcpGrant({
        ...grant,
        mcp: { ...grant.mcp, unrestricted: false, argumentConstraintDocuments: [{}] },
      }),
    ).toThrow();
    expect(() =>
      validateMcpGrant({
        ...grant,
        mcp: { ...grant.mcp, argumentConstraintDocuments: [{ type: "object" }] },
      }),
    ).toThrow();
  });
  test("catalog fingerprints bind upstream schema and explicit review", () => {
    const reviewed = reviewCatalog([tool]);
    expect(reviewed[0]!.fingerprint).toBe(canonicalDigest(tool));
    expect(() => reviewCatalog([{ ...tool, classification: undefined }])).toThrow();
    expect(() => reviewCatalog([tool, tool])).toThrow();
    expect(() =>
      reviewCatalog([{ ...tool, inputSchema: { $ref: "https://example.test/schema" } }]),
    ).toThrow();
  });
  test("freezes names and authority and rejects live changes", () => {
    const bindings = compileBindings([
      {
        id: "c1",
        alias: "docs",
        config,
        state,
        enabled: true,
        tools: reviewCatalog([tool]),
        grants: [grant],
      },
    ]);
    expect(bindings[0]!.tools[0]!.name).toMatch(/^mcp_docs_/);
    expect(() => assertBindingCurrent(bindings[0]!, { ...state, enabled: true })).not.toThrow();
    expect(() =>
      assertBindingCurrent(bindings[0]!, { ...state, enabled: true, authGeneration: 2 }),
    ).toThrow();
    expect(() => assertBindingCurrent(bindings[0]!, { ...state, enabled: false })).toThrow();
    const before = bindings[0]!.hash;
    config.auth.secretRef = "mcp.service.replacement";
    expect(bindings[0]!.config.auth).toEqual({
      kind: "api_key" as const,
      secretRef: "mcp.service.api-key",
    });
    expect(bindings[0]!.hash).toBe(before);
    config.auth.secretRef = "mcp.service.api-key";
  });
  test("canonical hash rejects unsupported and non-finite JSON", () => {
    expect(canonicalDigest({ b: 1, a: 2 })).toBe(canonicalDigest({ a: 2, b: 1 }));
    expect(() => canonicalDigest({ n: NaN })).toThrow();
    expect(() => canonicalDigest({ n: undefined })).toThrow();
  });
});

test("MCP child grants intersect constraints and automation permission", async () => {
  const { intersectMcpGrants } = await import("../mcp/bindings.ts");
  const parent = {
    ...grant,
    mcp: {
      ...grant.mcp,
      unrestricted: false,
      argumentConstraintDocuments: [
        { properties: { project: { const: "allowed" } }, required: ["project"] },
      ],
    },
  };
  const child = { ...grant, mcp: { ...grant.mcp, automationWrite: true } };
  const [effective] = intersectMcpGrants([parent], [child]);
  expect(effective!.mcp!.automationWrite).toBe(false);
  expect(effective!.mcp!.argumentConstraintDocuments).toEqual(
    parent.mcp.argumentConstraintDocuments,
  );
  expect(() => intersectMcpGrants([], [child])).toThrow();
});

test("MCP grants cannot become generic guest capabilities", async () => {
  const { grantsToCapabilities } = await import("../integrations/grants.ts");
  const connection = {
    id: "c1",
    alias: "docs",
    provider: "mcp",
    displayName: "Docs",
    config,
    enabled: true,
    isDefault: false,
    genericOidcIssuer: true,
    testedAt: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
  };
  expect(grantsToCapabilities([{ grant, connection }])).toEqual([]);
});

test("grant intersection removes only exact canonical constraint duplicates", async () => {
  const { intersectMcpGrants } = await import("../mcp/bindings.ts");
  const first = { type: "object", properties: { count: { minimum: 1, maximum: 5 } } };
  const duplicate = { properties: { count: { maximum: 5, minimum: 1 } }, type: "object" };
  const distinct = { type: "object", properties: { count: { maximum: 3 } } };
  const constrained = (documents: Record<string, unknown>[]) => ({
    ...grant,
    mcp: { ...grant.mcp, unrestricted: false, argumentConstraintDocuments: documents },
  });
  const [effective] = intersectMcpGrants(
    [constrained([first, first])],
    [constrained([duplicate, distinct, distinct])],
  );
  expect(effective!.mcp!.argumentConstraintDocuments).toEqual([first, distinct]);
});

test("schema keyword checks do not reinterpret ordinary property names or constants", async () => {
  const { assertSchemaShape } = await import("../mcp/catalog.ts");
  expect(() =>
    assertSchemaShape({
      type: "object",
      properties: { $ref: { type: "string" } },
      const: { $schema: "ordinary data" },
    }),
  ).not.toThrow();
  expect(() =>
    assertSchemaShape({ properties: { child: { $ref: "https://example.test/schema" } } }),
  ).toThrow("local");
});

test("child intersections preserve independent local references with colliding definition names", async () => {
  const { intersectMcpGrants } = await import("../mcp/bindings.ts");
  const parentSchema = {
    $schema: "http://json-schema.org/draft-07/schema#",
    $id: "https://schemas.example.test/constraint",
    $defs: { item: { const: "allowed" } },
    type: "object",
    properties: { project: { $ref: "#/$defs/item" } },
    required: ["project"],
  };
  const childSchema = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: "https://schemas.example.test/constraint",
    $defs: { item: { type: "integer", minimum: 1, maximum: 5 } },
    type: "object",
    properties: { count: { $ref: "#/$defs/item" } },
    required: ["count"],
  };
  const parent = {
    ...grant,
    mcp: { ...grant.mcp, unrestricted: false, argumentConstraintDocuments: [parentSchema] },
  };
  const child = {
    ...grant,
    mcp: { ...grant.mcp, unrestricted: false, argumentConstraintDocuments: [childSchema] },
  };
  const [effective] = intersectMcpGrants([parent], [child]);
  expect(effective!.mcp).toHaveProperty("argumentConstraintDocuments", [parentSchema, childSchema]);
  expect(effective!.mcp!.unrestricted).toBe(false);
  const documents = effective!.mcp!.argumentConstraintDocuments;
  const resolve = (document: Record<string, unknown>, pointer: string): unknown =>
    pointer
      .slice(2)
      .split("/")
      .reduce<unknown>((value, key) => {
        if (!value || typeof value !== "object" || Array.isArray(value))
          throw new Error("missing reference target");
        return (value as Record<string, unknown>)[key];
      }, document);
  expect(resolve(documents[0]!, parentSchema.properties.project.$ref)).toEqual({
    const: "allowed",
  });
  expect(resolve(documents[1]!, childSchema.properties.count.$ref)).toEqual({
    type: "integer",
    minimum: 1,
    maximum: 5,
  });
  const [descendant] = intersectMcpGrants([effective!], [grant]);
  expect(descendant!.mcp!.argumentConstraintDocuments).toEqual(documents);
  const [binding] = compileBindings([
    {
      id: "c1",
      alias: "docs",
      config,
      state,
      enabled: true,
      tools: reviewCatalog([tool]),
      grants: [effective!],
    },
  ]);
  expect(binding!.tools[0]!.grant.argumentConstraintDocuments).toEqual(documents);
  parentSchema.$defs.item.const = "changed";
  childSchema.$defs.item.maximum = 100;
  expect(resolve(documents[0]!, "#/$defs/item")).toEqual({ const: "allowed" });
  expect(resolve(documents[1]!, "#/$defs/item")).toEqual({
    type: "integer",
    minimum: 1,
    maximum: 5,
  });
});
test("API-key draft has no reference and cannot produce a ready binding", () => {
  const draft = { ...config, auth: { kind: "api_key" as const, secretRef: "" } };
  expect(validateMcpConfig(draft)).toEqual(draft);
  expect(
    validateMcpConfig({
      ...config,
      auth: { kind: "api_key", secretRef: "mcp-coordinator_generated" },
    }).auth.kind,
  ).toBe("api_key");
  expect(() =>
    compileBindings([
      {
        id: "c1",
        alias: "tools",
        enabled: true,
        state,
        config: draft,
        grants: [grant],
        tools: reviewCatalog([tool]),
      },
    ]),
  ).toThrow("unavailable");
});
