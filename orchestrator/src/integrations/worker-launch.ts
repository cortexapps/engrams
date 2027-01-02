import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

import { decodeCompiledPolicy } from "../connectors/compiled-policy.ts";
import { compiledMcpServers } from "../connectors/mcp.ts";
import type { ProfileNetwork, taskSession } from "../db/schema.ts";
import { sessionRouteBinding, type SessionRouteBinding } from "../db/session-route-binding.ts";
import { isSessionIdentifier } from "../model-routers/registry.ts";
import { isRouterEnv } from "../model-routers/session.ts";
import {
  canonicalHash,
  grantsToCapabilities,
  integrationSnapshotHash,
  resolveIntegrationGrants,
  snapshotConnectionStore,
  validateExtensionGrants,
} from "./grants.ts";
import { assertGuardedUrl } from "./guarded-https.ts";
import { SUBJECT_SCOPES } from "./oidc.ts";

type Session = typeof taskSession.$inferSelect;
type RequiredField =
  | "taskId"
  | "sessionId"
  | "profileId"
  | "capabilities"
  | "integrationGrants"
  | "integrationConnections"
  | "integrationSnapshotHash";

export type WorkerAuthority = {
  [K in RequiredField]: NonNullable<Session[K]>;
} & {
  integrationPrincipalId: Session["integrationPrincipalId"];
  route: SessionRouteBinding;
};

const identifier = z.string().refine(isSessionIdentifier);
const grant = z.strictObject({
  connectionId: identifier,
  operation: identifier,
  resourceConstraints: z.array(z.string()),
  authority: identifier.exactOptional(),
  credentialScope: z.enum(["org", "user"]).exactOptional(),
  surface: z.enum(["cli", "mcp", "both"]).exactOptional(),
});

// These strings include the values of the connection settings at launch.
const exchange = {
  tokenUrl: z.string().transform((raw) => {
    assertGuardedUrl(raw);
    return raw;
  }),
  audience: z.string().min(1),
  scopes: z.array(identifier),
  subjectScope: z.enum(SUBJECT_SCOPES),
};
export const federatedSnapshot = z.discriminatedUnion("exchange", [
  z.strictObject({
    ...exchange,
    exchange: z.literal("client_assertion"),
    clientId: z.string().min(1),
  }),
  z.strictObject({
    ...exchange,
    exchange: z.literal("token_exchange"),
    requestedTokenType: identifier.exactOptional(),
  }),
]);

const binding = z.strictObject({
  id: identifier,
  revision: identifier,
  ownerKind: z.enum(["org", "user"]),
  method: z.enum(["authorization_code", "client_credentials"]),
});
const connection = z.strictObject({
  id: identifier,
  alias: identifier,
  provider: identifier,
  displayName: z.string(),
  config: z.record(z.string(), z.json()),
  genericOidcIssuer: z.boolean().exactOptional(),
  federated: federatedSnapshot.exactOptional(),
  mcpBinding: binding.exactOptional(),
  mcpPowers: z.array(identifier).min(1).exactOptional(),
});
const authoritySchema: z.ZodType<WorkerAuthority> = z.strictObject({
  taskId: identifier,
  sessionId: identifier,
  profileId: identifier,
  capabilities: z.array(z.string()),
  integrationGrants: z.array(grant),
  integrationConnections: z.array(connection),
  integrationPrincipalId: identifier.nullable(),
  integrationSnapshotHash: identifier,
  route: sessionRouteBinding,
});

const environment = z.record(
  z.string().refine((name) => name !== "ENGRAM_MCP_SERVERS" && !isRouterEnv(name)),
  z.string(),
);
const profileNetwork: z.ZodType<ProfileNetwork> = z.strictObject({
  default: z.enum(["deny", "allow"]),
  allowHosts: z.array(z.string()),
  allowHostPatterns: z.array(z.string()),
});
const savedLaunch = z.strictObject({
  version: z.literal(1),
  audience: z.enum(["human", "programmatic"]),
  execution: z.enum(["interactive", "unattended"]),
  profileNetwork,
  imageUri: identifier,
  effort: z.string().nullable(),
  includeUserTokens: z.boolean(),
  envVars: environment,
  skills: z.array(z.string()),
  integrationEnv: environment,
  surfacedCapabilities: z.array(z.string()),
  mcpServers: compiledMcpServers,
  policy: z.transform(decodeCompiledPolicy),
  digest: identifier,
});
export type WorkerLaunch = Omit<z.infer<typeof savedLaunch>, "digest">;

/** Detect inconsistent fields. The caller must check current permissions before use. */
export function workerLaunchDigest(authority: WorkerAuthority, launch: WorkerLaunch): string {
  return canonicalHash({ authority, launch });
}

export function encodeWorkerSession(
  authority: WorkerAuthority,
  launch: WorkerLaunch,
  role: string,
) {
  const { route: sessionRoute, ...columns } = authority;
  return structuredClone({
    ...columns,
    role,
    sessionRoute,
    workerLaunch: { ...launch, digest: workerLaunchDigest(authority, launch) },
  } satisfies typeof taskSession.$inferInsert);
}

function check(valid: boolean): asserts valid {
  if (!valid) throw new Error();
}

async function checkGrants(authority: WorkerAuthority, launch: WorkerLaunch) {
  const { integrationGrants, integrationConnections, capabilities } = authority;
  const resolved = await resolveIntegrationGrants(
    integrationGrants,
    snapshotConnectionStore(authority),
  );
  validateExtensionGrants(resolved);
  check(isDeepStrictEqual(grantsToCapabilities(resolved), capabilities));
  const granted = new Set(capabilities);
  const surfaced = new Set(launch.surfacedCapabilities);
  check(surfaced.size === launch.surfacedCapabilities.length);
  check(launch.surfacedCapabilities.every((name) => granted.has(name)));

  // The compiler publishes a grant with all its resource constraints or hides it.
  const operations = new Map<string, Set<string>>();
  for (const entry of resolved) {
    const { connectionId, operation, surface } = entry.grant;
    const powers = operations.get(connectionId) ?? new Set<string>();
    if (surface !== "cli" && grantsToCapabilities([entry]).every((name) => surfaced.has(name))) {
      powers.add(operation);
    }
    operations.set(connectionId, powers);
  }
  check(operations.size === integrationConnections.length);
  const servers = new Set(launch.mcpServers.map(({ name }) => name));
  for (const { id, provider, mcpPowers } of integrationConnections) {
    const eligible = operations.get(id);
    check(eligible !== undefined);
    operations.delete(id);
    if (!mcpPowers) continue;
    check(servers.delete(provider));
    for (const power of mcpPowers) check(eligible.delete(power));
  }
  check(servers.size === 0);
}

function checkCredentials(authority: WorkerAuthority, launch: WorkerLaunch) {
  const { integrationPrincipalId, integrationConnections, integrationGrants } = authority;
  const { audience, execution, policy } = launch;
  const human = audience === "human";
  check(human ? integrationPrincipalId !== null : execution === "unattended");
  const scopes = new Map<string, "org" | "user">();
  for (const { connectionId, credentialScope = "org" } of integrationGrants) {
    const prior = scopes.get(connectionId);
    check(prior === undefined || prior === credentialScope);
    scopes.set(connectionId, credentialScope);
  }
  const providers = new Map<string, string>();
  const revisions = new Map<string, string>();
  for (const { id, provider, mcpBinding } of integrationConnections) {
    providers.set(id, provider);
    if (!mcpBinding) continue;
    if (mcpBinding.ownerKind === "user") {
      check(execution === "interactive" && scopes.get(id) === "user");
      check(mcpBinding.method === "authorization_code");
    }
    check(!revisions.has(mcpBinding.revision));
    revisions.set(mcpBinding.revision, provider);
  }
  for (const { mint_source: source } of [
    ...policy.injects,
    ...(policy.mcp_injects ?? []),
    ...policy.tunnels,
  ]) {
    if (!source) continue;
    if ("oauth_binding" in source) {
      const { revision, provider } = source.oauth_binding;
      check(revisions.get(revision) === provider);
      continue;
    }
    const identity =
      "connection" in source ? source.connection :
      "oauth_connector" in source ? source.oauth_connector :
      "federated" in source ? source.federated :
      source.oauth_user;
    check(providers.get(identity.connection_id) === identity.provider);
    if ("user_id" in identity) {
      check(human && identity.user_id === integrationPrincipalId);
      check(scopes.get(identity.connection_id) === "user");
    }
  }
}

function checkNetwork({ profileNetwork, policy }: WorkerLaunch) {
  const { network } = policy;
  check(profileNetwork.default === network.default);
  check(isDeepStrictEqual(profileNetwork.allowHostPatterns, network.allow_host_patterns));
  // The compiler adds connector hosts after the unique profile hosts.
  check([...new Set(profileNetwork.allowHosts)].every((host, i) => host === network.allow_hosts[i]));
}

export async function decodeWorkerLaunch(
  input: unknown,
  saved: unknown,
): Promise<{ authority: WorkerAuthority; launch: WorkerLaunch }> {
  try {
    const authority = authoritySchema.parse(input);
    const parsed = savedLaunch.parse(saved);
    // Strict objects can still drop an own __proto__ key from JSON.
    check(isDeepStrictEqual(input, authority) && isDeepStrictEqual(saved, parsed));
    const { digest, ...launch } = parsed;
    check(integrationSnapshotHash(authority) === authority.integrationSnapshotHash);
    check(workerLaunchDigest(authority, launch) === digest);
    check(!launch.policy.secrets.some(({ env_var }) => isRouterEnv(env_var)));
    checkNetwork(launch);
    await checkGrants(authority, launch);
    checkCredentials(authority, launch);
    return { authority, launch };
  } catch {
    throw new Error("Saved worker launch is invalid");
  }
}
