import { expect, test } from "bun:test";
import type { IntegrationConnectionSnapshot, ProfileIntegrationGrant } from "../db/schema.ts";
import { integrationSnapshotHash } from "../integrations/grants.ts";
import {
  decodeWorkerLaunch,
  encodeWorkerSession,
  workerLaunchDigest,
  type WorkerAuthority,
  type WorkerLaunch,
} from "../integrations/worker-launch.ts";
import { policyFor, sessionFor } from "./projections.ts";

const profileNetwork = {
  default: "deny" as const,
  allowHosts: ["one.example.org", "one.example.org", "two.example.org"],
  allowHostPatterns: ["*.example.org"],
};

async function worker(visible = true) {
  const grant: ProfileIntegrationGrant = {
    connectionId: "issues",
    operation: "org:read",
    surface: "both",
    credentialScope: "user",
    resourceConstraints: [],
  };
  const { policy, mcp, bindings } = await sessionFor(
    [{ ...grant, provider: "linear", visible }],
    undefined,
    { userSubjectId: "U1", network: structuredClone(profileNetwork) },
    async () => ({ id: "binding", revision: "r1", ownerKind: "user", method: "authorization_code" }),
  );
  const connection: IntegrationConnectionSnapshot = {
    id: "issues",
    provider: "linear",
    alias: "issues",
    displayName: "Issue tracker",
    config: { options: { labels: ["a", null, 3], enabled: true } },
    ...(visible ? { mcpPowers: mcp.powers.get("issues") } : {}),
    mcpBinding: bindings.get("issues"),
  };
  const authority: WorkerAuthority = {
    taskId: "task",
    sessionId: "worker",
    profileId: "profile",
    integrationPrincipalId: "U1",
    integrationGrants: [grant],
    integrationConnections: [connection],
    integrationSnapshotHash: "",
    capabilities: ["linear:org:read"],
    route: {
      version: 1,
      kind: "native",
      operation: "session",
      harness: "agent",
      policyRevision: "session:v1",
      modelId: null,
    },
  };
  const launch: WorkerLaunch = {
    version: 1,
    audience: "human",
    execution: "interactive",
    profileNetwork: structuredClone(profileNetwork),
    imageUri: "image:1",
    effort: null,
    includeUserTokens: true,
    envVars: { MODE: "build" },
    skills: ["base", "search"],
    integrationEnv: { EXAMPLE: "value" },
    surfacedCapabilities: visible ? [...authority.capabilities] : [],
    mcpServers: mcp.servers,
    policy,
  };
  return { authority, launch };
}

async function apiWorker(audience: WorkerLaunch["audience"]) {
  const { authority, launch } = await worker();
  const connection = authority.integrationConnections[0];
  delete connection.mcpBinding;
  delete connection.mcpPowers;
  authority.integrationGrants[0].surface = "cli";
  authority.integrationPrincipalId = audience === "human" ? "U1" : "automation";
  launch.audience = audience;
  launch.execution = "unattended";
  launch.includeUserTokens = audience === "human";
  launch.policy = policyFor(
    [{ ...authority.integrationGrants[0], provider: connection.provider }],
    undefined,
    { network: launch.profileNetwork, userSubjectId: audience === "human" ? "U1" : undefined },
  );
  launch.mcpServers = [];
  return { authority, launch };
}

function save(authority: WorkerAuthority, launch: WorkerLaunch) {
  authority.integrationSnapshotHash = integrationSnapshotHash(authority);
  return { ...launch, digest: workerLaunchDigest(authority, launch) };
}

test("the row contains the exact worker and no aliases", async () => {
  for (const { authority, launch } of [
    await worker(),
    await worker(false),
    await apiWorker("programmatic"),
  ]) {
    authority.integrationSnapshotHash = integrationSnapshotHash(authority);
    const original = structuredClone({ authority, launch });
    const digest = workerLaunchDigest(authority, launch);
    const row = encodeWorkerSession(authority, launch, "reviewer");

    authority.integrationConnections[0].config.changed = true;
    authority.route.modelId = "other";
    launch.policy.network.allow_hosts.push("other.example.org");
    launch.envVars.MODE = "changed";
    launch.integrationEnv.EXAMPLE = "changed";

    const { role, sessionRoute, workerLaunch, ...columns } = row;
    expect(role).toBe("reviewer");
    expect(row).not.toHaveProperty("route");
    expect(workerLaunch.digest).toBe(digest);
    expect(
      await decodeWorkerLaunch({ ...columns, route: sessionRoute }, workerLaunch),
    ).toStrictEqual(original);
  }
});

function reordered(value: unknown) {
  return JSON.parse(JSON.stringify(value, (_, entry) =>
    entry && typeof entry === "object" && !Array.isArray(entry)
      ? Object.fromEntries(Object.entries(entry).reverse())
      : entry,
  ));
}

test("a worker keeps its own principal and effective grants", async () => {
  const { authority, launch } = await worker();
  const saved = save(authority, launch);
  expect(authority.integrationSnapshotHash).toBe(
    "sha256:87b3b8471c950ee915c4f1186e9ad950489ee5716dde8801c3aa868200df2423",
  );
  expect(launch.policy.network.allow_hosts).toContain("api.linear.app");
  expect(launch.profileNetwork.allowHosts).not.toContain("api.linear.app");
  expect(launch.policy.injects[0].mint_source).toHaveProperty("oauth_user");
  expect(launch.policy.mcp_injects?.[0].mint_source).toHaveProperty("oauth_binding");
  expect(await decodeWorkerLaunch(reordered(authority), reordered(saved))).toStrictEqual({
    authority, launch,
  });
});

test("a hidden power can use a native binding without a published server", async () => {
  const { authority, launch } = await worker(false);
  expect(launch.mcpServers).toEqual([]);
  expect(launch.policy.mcp_injects?.length).toBeGreaterThan(0);
  expect(await decodeWorkerLaunch(authority, save(authority, launch))).toEqual({ authority, launch });
});

test("an MCP power needs one complete visible grant on its own connection", async () => {
  const { authority, launch } = await worker();
  const grant = authority.integrationGrants[0];
  delete grant.surface;
  grant.resourceConstraints = ["first", "second"];
  authority.integrationGrants.push({ ...grant, resourceConstraints: ["third"] });
  authority.capabilities = ["linear:org:read@first", "linear:org:read@second", "linear:org:read@third"];
  launch.surfacedCapabilities = ["linear:org:read@third"];
  expect(await decodeWorkerLaunch(authority, save(authority, launch))).toEqual({ authority, launch });

  launch.surfacedCapabilities = ["linear:org:read@first"];
  await invalid(authority, save(authority, launch));
  authority.integrationGrants[1].connectionId = "other";
  authority.integrationConnections.push({
    id: "other", alias: "other", provider: "linear", displayName: "Other", config: {},
  });
  launch.surfacedCapabilities = ["linear:org:read@third"];
  await invalid(authority, save(authority, launch));
});

test("a public stdio server has no account binding", async () => {
  const { authority, launch } = await worker();
  const connection = authority.integrationConnections[0];
  connection.provider = "catalog";
  delete connection.mcpBinding;
  authority.integrationGrants[0].credentialScope = "org";
  authority.integrationGrants[0].surface = "mcp";
  authority.capabilities = ["catalog:org:read"];
  launch.surfacedCapabilities = [...authority.capabilities];
  launch.policy = policyFor([], undefined, { network: launch.profileNetwork });
  launch.mcpServers = [{
    name: "catalog", transport: "stdio", command: "catalog", args: [], env: {},
    allowedTools: [], writeTools: ["*"],
  }];
  expect(await decodeWorkerLaunch(authority, save(authority, launch))).toEqual({ authority, launch });
});

test("an unattended human can use a personal API credential beside organization grants", async () => {
  const { authority, launch } = await apiWorker("human");
  authority.integrationConnections.push({
    id: "docs", alias: "docs", provider: "docs", displayName: "Docs", config: {},
    genericOidcIssuer: true,
    federated: {
      exchange: "client_assertion", tokenUrl: "https://AUTH.example.org:443/token",
      clientId: "client name", audience: "project name", subjectScope: "session", scopes: [],
    },
  });
  for (const operation of ["read", "list"]) {
    authority.integrationGrants.push({ connectionId: "docs", operation, resourceConstraints: [] });
    authority.capabilities.push(`docs:${operation}`);
  }
  authority.integrationGrants[2].credentialScope = "org";
  launch.policy.tunnels.push({
    id: "docs", connector: "stream", config_json: "{}",
    mint_source: { federated: { provider: "docs", connection_id: "docs" } },
  });
  expect(launch.policy.injects[0].mint_source).toHaveProperty("oauth_user");
  expect(await decodeWorkerLaunch(authority, save(authority, launch))).toEqual({ authority, launch });
  authority.capabilities.reverse();
  await invalid(authority, save(authority, launch));
  authority.capabilities.reverse();
  authority.integrationGrants[0].credentialScope = "org";
  await invalid(authority, save(authority, launch));
  authority.integrationGrants[0].credentialScope = "user";
  launch.audience = "programmatic";
  await invalid(authority, save(authority, launch));
  launch.audience = "human";
  launch.policy.tunnels[0].mint_source = { connection: { provider: "linear", connection_id: "docs" } };
  await invalid(authority, save(authority, launch));
});

test("an automation can use organization credentials or have no grants or principal", async () => {
  const { authority, launch } = await apiWorker("programmatic");
  expect(launch.policy.injects[0].mint_source).toHaveProperty("oauth_connector");
  expect(await decodeWorkerLaunch(authority, save(authority, launch))).toEqual({ authority, launch });
  authority.integrationPrincipalId = null;
  authority.integrationGrants = [];
  authority.integrationConnections = [];
  authority.capabilities = [];
  launch.surfacedCapabilities = [];
  launch.policy = policyFor([], undefined, { network: launch.profileNetwork });
  expect(await decodeWorkerLaunch(authority, save(authority, launch))).toEqual({ authority, launch });
  launch.execution = "interactive";
  await invalid(authority, save(authority, launch));
});

async function invalid(authority: unknown, saved: unknown) {
  const error = await decodeWorkerLaunch(authority, saved).then(() => null, (e: unknown) => e);
  expect(error).toBeInstanceOf(Error);
  expect(error).toMatchObject({ message: "Saved worker launch is invalid" });
  expect(error).not.toHaveProperty("cause");
}

test("reject a changed, incomplete or inconsistent record", async () => {
  const { authority, launch } = await worker();
  const saved = save(authority, launch);
  for (const change of [
    { taskId: "other" }, { sessionId: "other" }, { profileId: "other" },
    { integrationPrincipalId: "other" }, { capabilities: [] },
    { route: { ...authority.route, modelId: "other" } },
    { integrationGrants: [{ ...authority.integrationGrants[0], authority: "other" }] },
    { integrationConnections: [{ ...authority.integrationConnections[0], config: {} }] },
  ]) await invalid({ ...authority, ...change }, saved);
  for (const change of [
    { imageUri: "other" }, { effort: "high" }, { includeUserTokens: false },
    { skills: [] }, { envVars: {} }, { integrationEnv: {} }, { surfacedCapabilities: [] },
    { policy: { ...launch.policy, guest_services: ["other"] } }, { mcpServers: [] },
  ]) await invalid(authority, { ...saved, ...change });
  authority.integrationSnapshotHash = "sha256:" + "0".repeat(64);
  await invalid(authority, { ...launch, digest: workerLaunchDigest(authority, launch) });
});

const malformed: Record<string, (a: WorkerAuthority, l: WorkerLaunch) => void> = {
  "missing human": (a) => { a.integrationPrincipalId = null; },
  "different owner": (a) => { a.integrationPrincipalId = "U2"; },
  "programmatic personal credentials": (_, l) => {
    l.audience = "programmatic";
    l.execution = "unattended";
  },
  "unattended personal MCP": (_, l) => { l.execution = "unattended"; },
  "personal MCP client credentials": (a) => {
    a.integrationConnections[0].mcpBinding!.method = "client_credentials";
  },
  "conflicting personal and default scopes": (a) => {
    a.integrationGrants.push({ connectionId: "issues", operation: "list", resourceConstraints: [] });
    a.capabilities.push("linear:list");
  },
  "conflicting explicit scopes": (a) => {
    a.integrationGrants.unshift({ ...a.integrationGrants[0], credentialScope: "org" });
  },
  "wrong scope": (a) => { a.integrationGrants[0].credentialScope = "org"; },
  "malformed operation": (a, l) => {
    a.integrationGrants[0].operation = "marker!";
    a.integrationConnections[0].mcpPowers = ["marker!"];
    a.capabilities = ["linear:marker!"];
    l.surfacedCapabilities = [...a.capabilities];
  },
  "duplicate connection": (a) => { a.integrationConnections.push(a.integrationConnections[0]); },
  "missing connection": (a) => { a.integrationConnections = []; },
  "extra connection": (a) => {
    a.integrationConnections.push({ ...a.integrationConnections[0], id: "extra" });
  },
  "credentials in a federated token URL": (a) => {
    a.integrationConnections[0].federated = {
      exchange: "token_exchange", tokenUrl: "https://user:marker@auth.example.org/token",
      audience: "docs", subjectScope: "profile", scopes: [],
    };
  },
  "missing exchange scopes": (a) => {
    a.integrationConnections[0].federated = {
      exchange: "token_exchange", tokenUrl: "https://auth.example.org/token",
      audience: "docs", subjectScope: "profile", scopes: [],
    };
    Reflect.deleteProperty(a.integrationConnections[0].federated, "scopes");
  },
  "non-JSON config": (a) => { a.integrationConnections[0].config = { setting: new Date(0) }; },
  "missing binding": (a) => { delete a.integrationConnections[0].mcpBinding; },
  "wrong revision": (a) => { a.integrationConnections[0].mcpBinding!.revision = "other"; },
  "bad method": (a) => { Object.assign(a.integrationConnections[0].mcpBinding!, { method: "marker" }); },
  "bad connection": (a) => { Object.assign(a.integrationConnections[0], { extra: "marker" }); },
  "bad grant": (a) => { Object.assign(a.integrationGrants[0], { extra: "marker" }); },
  "unknown version": (_, l) => { Object.assign(l, { version: 2 }); },
  "unknown route": (a) => { Object.assign(a.route, { kind: "other" }); },
  "wrong launch shape": (_, l) => { Object.assign(l, { extra: "marker" }); },
  "prototype key": (a) => { a.integrationConnections[0].config = JSON.parse('{"__proto__":"marker"}'); },
  "wrong mint": (_, l) => {
    l.policy.injects[0].mint_source = { connection: { provider: "other", connection_id: "issues" } };
  },
  "wrong binding provider": (_, l) => {
    l.policy.mcp_injects![0].mint_source = {
      oauth_binding: { revision: "r1", provider: "other", endpoint: "https://other.example.org" },
    };
  },
  "binding without personal grant": (a, l) => {
    a.integrationGrants[0].credentialScope = "org";
    l.policy.injects = [];
  },
  "missing policy field": (_, l) => { Reflect.deleteProperty(l.policy, "injects"); },
  "unrecorded MCP provider": (a) => { delete a.integrationConnections[0].mcpPowers; },
  "missing published server": (_, l) => { l.mcpServers = []; },
  "duplicate MCP power": (a) => { a.integrationConnections[0].mcpPowers = ["org:read", "org:read"]; },
  "two connections publishing one server": (a) => {
    a.integrationGrants.push({ ...a.integrationGrants[0], connectionId: "other" });
    a.integrationConnections.push({
      id: "other", alias: "other", provider: "linear", displayName: "Other", config: {},
      mcpPowers: ["org:read"],
    });
  },
  "ungranted MCP power": (a) => { a.integrationConnections[0].mcpPowers = ["other:write"]; },
  "hidden MCP power": (_, l) => { l.surfacedCapabilities = []; },
  "CLI-only MCP power": (a) => { a.integrationGrants[0].surface = "cli"; },
  "empty MCP powers": (a) => { a.integrationConnections[0].mcpPowers = []; },
  "unrelated published server": (_, l) => { l.mcpServers[0].name = "other"; },
  "missing tools": (_, l) => { Reflect.deleteProperty(l.mcpServers[0], "allowedTools"); },
  "extra authority field": (a) => { Object.assign(a, { role: "other" }); },
  "wrong posture": (_, l) => { l.profileNetwork.default = "allow"; },
  "wrong patterns": (_, l) => { l.profileNetwork.allowHostPatterns = []; },
  "wrong hosts": (_, l) => { l.profileNetwork.allowHosts.reverse(); },
  "missing capability": (a) => { a.capabilities = []; },
  "duplicate visible power": (_, l) => { l.surfacedCapabilities.push("linear:org:read"); },
  "extra visible power": (_, l) => { l.surfacedCapabilities.push("other:write"); },
  "router secret": (_, l) => {
    l.policy.secrets.push({
      secret_ref: "marker", env_var: "ENGRAM_MODEL_ROUTER_API_KEY",
      mode: "broker", allow_hosts: [], allow_host_patterns: [],
    });
  },
};
for (const [name, change] of Object.entries(malformed)) {
  test(`reject ${name} even with new hashes`, async () => {
    const { authority, launch } = await worker();
    change(authority, launch);
    await invalid(authority, save(authority, launch));
  });
}

for (const key of ["ENGRAM_MCP_SERVERS", "ENGRAM_MODEL_ROUTER_ID"]) {
  test(`reject ${key} in both environments`, async () => {
    for (const field of ["envVars", "integrationEnv"] as const) {
      const { authority, launch } = await worker();
      launch[field][key] = "marker";
      await invalid(authority, save(authority, launch));
    }
  });
}
