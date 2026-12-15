import { mcpEnabled } from "../integrations/selection.ts";
import { matchesTarget } from "../integrations/authorization.ts";
import { selectedHosts } from "../connectors/resolve.ts";
import { projectMcp } from "../connectors/harness.ts";
import { abilityFor } from "../authz/ability.ts";
import type { ProfileIntegrationGrant } from "../db/schema.ts";
import { makeProfileStore } from "../db/profiles.ts";
import { assessIntegrations } from "../integrations/launch.ts";
import { OauthSubjectKind } from "../gen/engram/app/v1/oauth_pb.ts";
import { log } from "../log.ts";
import { z } from "zod";
import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { requestIdentity } from "../auth/execution.ts";
import { isServiceAccountEmail } from "../rpc/api-key.ts";
import { getSessionFromHeaders } from "../auth/session.ts";
import { config } from "../config.ts";
import { clientAuthentication } from "../connectors/mcp.ts";
import { loadRegistry, connectionSettings } from "../connectors/registry.ts";
import { oauthCredential } from "../control-plane/client.ts";
import { getDb } from "../db/client.ts";
import { makeConnectorStore } from "../db/connectors.ts";
import { makeIntegrationConnectionStore } from "../db/integration-connections.ts";
import { makeBindingStore } from "../db/integration-bindings.ts";
import {
  approvedDestination,
  approveDestination,
  destinationHash,
  previewDestination,
} from "../integrations/mcp-destination.ts";
import { integrationBinding as binding, integrationConsent as consent } from "../db/schema.ts";
import { credential, disconnectAccount, replaceAccount } from "../integrations/mcp-accounts.ts";
import { authorizationTarget, bindingKey } from "../integrations/authorization.ts";
import { requireAdmin } from "./guard.ts";

const app = new Hono();
const root = "/api/v1/mcp";
const base = new URL(config.baseUrl).origin;

async function browser(headers: Headers) {
  const session = await getSessionFromHeaders(headers);
  if (!session || !session.session.id) throw new HTTPException(401);
  const execution = requestIdentity(
    headers,
    session.user.id,
    isServiceAccountEmail(session.user.email ?? ""),
  );
  if (execution.kind !== "interactive") throw new HTTPException(403);
  return { ...session, execution };
}

async function target(id: string) {
  const connection = await makeIntegrationConnectionStore().get(id);
  if (!connection?.enabled) throw new HTTPException(404);
  const connector = (await loadRegistry(makeConnectorStore(getDb()))).get(connection.provider);
  if (!connector) throw new HTTPException(404);
  return {
    provider: connection.provider,
    ...authorizationTarget(connector, connectionSettings(connection)),
  };
}

function urls(hash: string) {
  return {
    redirectUri: `${base}${root}/callback/${hash}`,
    clientMetadataUrl: `${base}${root}/client/${hash}`,
  };
}

app.onError((error, c) => {
  if (error instanceof HTTPException)
    return c.json({ error: "MCP account unavailable" }, error.status);
  return c.json({ error: "Cannot authorize this MCP account" }, 502);
});

app.post("/api/v1/mcp/metadata", async (c) => {
  if (c.req.header("Origin") !== base) throw new HTTPException(403);
  await browser(c.req.raw.headers);
  await requireAdmin(c.req.raw.headers);
  if (!mcpEnabled()) throw new HTTPException(404);
  const url = z.string().max(4096).url().refine((value) => {
    const u = URL.parse(value);
    return u?.protocol === "https:" && !u.username && !u.password && !u.port && !u.hash;
  });
  const input = z.object({ endpoint: url, issuer: url.or(z.literal("")) }).safeParse(await c.req.json());
  if (!input.success) throw new HTTPException(400);
  const { issuer, scopes, grants, registrationEndpoint, supportsClientMetadata } =
    await oauthCredential.discoverMcpAuthorization(
      { endpoint: input.data.endpoint, approvedIssuer: input.data.issuer },
      { timeoutMs: 20000 },
    );
  return c.json({ issuer, scopes, grants, registrationEndpoint, supportsClientMetadata });
});

app.get("/api/v1/mcp/preflight/:profile", async (c) => {
  const { user, execution } = await browser(c.req.raw.headers);
  if (!abilityFor({ id: user.id, role: user.role ?? "user" }).can("read", "Profile"))
    throw new HTTPException(403);
  const profile = await makeProfileStore().getActive(c.req.param("profile"));
  if (!profile || (profile.programmaticOnly && user.role !== "admin")) throw new HTTPException(404);
  return c.json(await previewAccess(profile.integrationGrants, execution, c.req.query("execution") === "automation", profile));
});

const draftGrants = z.array(z.object({
  connectionId: z.string().min(1),
  operation: z.string().min(1),
  resourceConstraints: z.array(z.string()),
  surface: z.enum(["cli", "mcp", "both"]).optional(),
  credentialScope: z.enum(["user", "org"]).optional(),
})).max(512);

app.post("/api/v1/mcp/preview", async (c) => {
  if (c.req.header("Origin") !== base) throw new HTTPException(403);
  const { execution } = await browser(c.req.raw.headers);
  await requireAdmin(c.req.raw.headers);
  const input = draftGrants.safeParse(await c.req.json());
  if (!input.success) throw new HTTPException(400);
  return c.json(await previewAccess(input.data, execution, false));
});

async function previewAccess(
  input: ProfileIntegrationGrant[],
  execution: Awaited<ReturnType<typeof browser>>["execution"],
  unattended: boolean,
  profile?: Pick<import("../db/profiles.ts").ProfileRow, "network" | "secrets">,
) {
  const member = execution.kind === "interactive" && !unattended ? execution.memberId : undefined;
  const { plan, unavailable, omittedIds, projection, activeResolvedGrants } = await assessIntegrations(
    { integrationGrants: input, network: profile?.network ?? { default: "deny", allowHosts: [], allowHostPatterns: [] }, secrets: profile?.secrets ?? [] },
    {
      connections: makeIntegrationConnectionStore(),
      connectors: makeConnectorStore(getDb()),
      oauthSubject: member ? { id: member } : undefined,
      listUserConnectorCredentials: async () => member ? (await oauthCredential.listCredentials({
        subject: { kind: OauthSubjectKind.USER_CONNECTOR, id: member },
      })).credentials : [],
    },
    { execution, programmatic: unattended },
  );
  const names = new Map(activeResolvedGrants.map(({connection}) => [connection.id, connection.displayName]));
  return plan.map((item) => {
      const { connector, native, legacy } = item;
      const personal = item.credentialScope === "user";
      const server = projectMcp([item]).servers[0];
      const method = projection.bindings.get(item.connectionId)?.method;
      const connected = !unavailable.has(item.connectionId) && !omittedIds.has(item.connectionId);
      return {
        id: item.connectionId,
        provider: connector.provider,
        name: names.get(item.connectionId) ?? connector.display.name,
        method,
        surface: item.surface,
        hosts: selectedHosts(item),
        powers: item.powers.map(({grant}) => grant.operation),
        tools: server?.allowedTools,
        writes: server?.writeTools,
        personal,
        native,
        legacy,
        connected,
        blocker: unavailable.get(item.connectionId)?.reason,
      };
    });
}

app.get("/api/v1/mcp/client/:hash", (c) => {
  const hash = c.req.param("hash");
  if (!/^[a-f0-9]{64}$/.test(hash)) throw new HTTPException(404);
  const { clientMetadataUrl, redirectUri } = urls(hash);
  return c.json({
    client_id: clientMetadataUrl,
    client_name: "Engrams",
    redirect_uris: [redirectUri],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  });
});

app.get("/api/v1/mcp/accounts/:id/:scope", async (c) => {
  const session = await browser(c.req.raw.headers);
  const scope = c.req.param("scope");
  if (scope !== "org" && scope !== "user") throw new HTTPException(400);
  if (scope === "org") await requireAdmin(c.req.raw.headers);
  const id = c.req.param("id");
  const account = await target(id);
  const key = bindingKey(id, scope === "user", session.user.id);
  const row = await makeBindingStore().read(key);
  const approved = await approvedDestination(account.fingerprint);
  return c.json({
    canApprove: session.user.role === "admin",
    approved: !!approved,
    machineOnly: !!approved && !approved.authorizationEndpoint,
    method: row?.method,
    hasBinding: !!row,
    revoking: row?.status === "revoking",
    connected:
      row?.status === "active" &&
      matchesTarget(row, account) &&
      (await credential(account.provider, row.revision))?.status === "connected",
    ...(scope === "org" && account.auth.clientId
      ? { redirectUri: urls(account.fingerprint).redirectUri }
      : {}),
    issuer: account.auth.issuer,
    scopes: account.auth.scopes,
  });
});

const machineInput = clientAuthentication.extend({
  clientId: z.string().trim().min(1).max(4096),
  resource: z.string().url(),
});

app.get("/api/v1/mcp/accounts/:id/org/methods", async (c) => {
  await browser(c.req.raw.headers);
  await requireAdmin(c.req.raw.headers);
  if (!mcpEnabled()) throw new HTTPException(404);
  const account = await target(c.req.param("id"));
  const { metadata: meta, destination, hash } = await previewDestination(account);
  const prior = await approvedDestination(account.fingerprint);
  const previous = prior ? destinationHash(account.fingerprint, prior) : "";
  const methods = meta.grants.includes("client_credentials")
    ? meta.clientAuthMethods.filter((method) => machineInput.shape.method.safeParse(method).success)
    : [];
  return c.json({
    destination,
    hash,
    previous,
    prior,
    methods,
    resource: meta.resource,
    tokenEndpoint: meta.tokenEndpoint,
  });
});

app.post("/api/v1/mcp/accounts/:id/:scope/:action", async (c) => {
  if (c.req.header("Origin") !== base) throw new HTTPException(403);
  const session = await browser(c.req.raw.headers);
  const { scope, id, action } = c.req.param();
  if (scope !== "org" && scope !== "user") throw new HTTPException(400);
  if (scope === "org") await requireAdmin(c.req.raw.headers);
  const key = bindingKey(id, scope === "user", session.user.id);
  const store = makeBindingStore();
  if (action === "disconnect") {
    const row = await store.read(key);
    const connection = await makeIntegrationConnectionStore().get(id);
    if (!row || !connection) throw new HTTPException(404);
    if (row.status === "active" && !(await store.revoke(key, row))) throw new HTTPException(409);
    if (row.status !== "pending") await disconnectAccount(connection.provider, row.revision, store);
    // A cleanup worker can finish the same disconnect concurrently.
    if (!(await store.release(key, row)) && (await store.read(key))) throw new HTTPException(409);
    log.info({ caller: session.user.id, connectionId: id, scope }, "MCP account disconnected");
    return c.json({ ok: true });
  }
  if (!mcpEnabled()) throw new HTTPException(404);
  const { provider, endpoint, auth, fingerprint } = await target(id);
  if (action === "approve") {
    if (scope !== "org") throw new HTTPException(403);
    const input = z
      .object({ hash: z.string(), previous: z.string() })
      .safeParse(await c.req.json());
    if (!input.success) throw new HTTPException(400);
    const { destination, hash } = await previewDestination({ endpoint, auth, fingerprint });
    if (
      hash !== input.data.hash ||
      !(await approveDestination(fingerprint, destination, input.data.previous))
    )
      throw new HTTPException(409);
    log.info({ caller: session.user.id, connectionId: id, hash }, "Approved MCP OAuth destination");
    return c.json({ ok: true });
  }
  const approved = await approvedDestination(fingerprint);
  if (!approved) throw new HTTPException(409);
  const approval = destinationHash(fingerprint, approved);
  const revision = crypto.randomUUID();
  if (action === "machine") {
    if (scope !== "org") throw new HTTPException(403);
    const input = machineInput.safeParse(await c.req.json());
    if (!input.success) throw new HTTPException(400);
    const authority = {
      ...key,
      method: "client_credentials" as const,
      issuer: auth.issuer,
      resource: input.data.resource,
      scopes: auth.scopes,
      targetHash: fingerprint,
    };
    const slot = await store.reserve(authority);
    await replaceAccount(authority, provider, revision, slot, () =>
      oauthCredential.grantMcpClient(
        {
          ...input.data,
          approved,
          provider,
          endpoint,
          revision,
          issuer: auth.issuer,
          scopes: auth.scopes,
        },
        { timeoutMs: 60000 },
      ),
    );
    log.info(
      { caller: session.user.id, connectionId: id, scope, method: authority.method },
      "MCP account connected",
    );
    return c.json({ ok: true });
  }
  if (action !== "connect") throw new HTTPException(404);
  const { redirectUri, clientMetadataUrl } = urls(fingerprint);
  const slot = await store.reserve({
    ...key,
    issuer: auth.issuer,
    method: "authorization_code",
    resource: approved.resource,
    scopes: auth.scopes,
    targetHash: fingerprint,
  });
  const registrationKey = createHash("sha256")
    .update(JSON.stringify([config.deploymentId, approval, redirectUri]))
    .digest("hex");
  const registration = auth.clientId
    ? { clientId: auth.clientId, claimUntil: null }
    : await store.claimRegistration(registrationKey, new Date());
  if (!registration)
    throw new HTTPException(409, { message: "Client registration is in progress. Try again." });
  let flow;
  try {
    flow = await oauthCredential.beginMcpConsent(
      {
        endpoint,
        provider,
        issuer: auth.issuer,
        revision,
        scopes: auth.scopes,
        redirectUri,
        clientMetadataUrl,
        approved,
        registeredClientId: registration.clientId ?? "",
        allowRegistration: auth.allowRegistration === true,
        authentication: auth.authentication,
      },
      { timeoutMs: 30000 },
    );
    if (
      (auth.authentication && flow.clientAuthMethod !== auth.authentication.method) ||
      !flow.state ||
      flow.resource !== approved.resource ||
      !flow.clientId ||
      !flow.sealedFlow.length ||
      new URL(flow.authorizeUrl).protocol !== "https:"
    )
      throw new HTTPException(502);
  } catch (error) {
    if (registration.claimUntil)
      await store.finishRegistration(registrationKey, registration.claimUntil, null);
    throw error;
  }
  if (
    registration.claimUntil &&
    !(await store.finishRegistration(registrationKey, registration.claimUntil, flow.clientId))
  )
    throw new HTTPException(409);
  const attached = await store.attachConsent({
    destinationHash: approval,
    state: flow.state,
    userId: session.user.id,
    sessionId: session.session.id,
    bindingId: slot.id,
    previousRevision: slot.revision,
    revision,
    targetHash: fingerprint,
    resource: flow.resource,
    sealedFlow: Buffer.from(flow.sealedFlow).toString("base64"),
    expiresAt: new Date(Date.now() + 600000),
  });
  if (!attached) throw new HTTPException(409);
  return c.json({ authorizeUrl: flow.authorizeUrl });
});

app.get("/api/v1/mcp/callback/:hash", async (c) => {
  const session = await browser(c.req.raw.headers);
  const { state, code, iss } = c.req.query();
  if (!state || !code || ["state", "code", "iss"].some((k) => (c.req.queries(k)?.length ?? 0) > 1))
    throw new HTTPException(400);
  const db = getDb();
  const flow = await makeBindingStore().consumeConsent(
    {
      state,
      sessionId: session.session.id,
      userId: session.user.id,
      targetHash: c.req.param("hash"),
    },
    new Date(),
  );
  if (!flow) throw new HTTPException(400);
  const [row] = await db
    .select()
    .from(binding)
    .where(and(eq(binding.id, flow.bindingId), eq(binding.revision, flow.previousRevision)));
  if (!row || row.status === "revoking") throw new HTTPException(409);
  if (row.ownerKind === "org") await requireAdmin(c.req.raw.headers);
  else if (row.ownerId !== session.user.id) throw new HTTPException(403);
  const { auth, provider, fingerprint } = await target(row.connectionId);
  const approved = await approvedDestination(fingerprint);
  if (
    !approved ||
    destinationHash(fingerprint, approved) !== flow.destinationHash ||
    fingerprint !== flow.targetHash
  )
    throw new HTTPException(409);
  const key = bindingKey(row.connectionId, row.ownerKind === "user", session.user.id);
  await replaceAccount(
    {
      ...key,
      issuer: auth.issuer,
      method: "authorization_code",
      resource: flow.resource,
      scopes: auth.scopes,
      targetHash: fingerprint,
    },
    provider,
    flow.revision,
    row,
    () =>
      oauthCredential.completeMcpConsent(
        {
          state,
          code,
          issuer: iss ?? "",
          sealedFlow: Buffer.from(flow.sealedFlow, "base64"),
        },
        { timeoutMs: 60000 },
      ),
  );
  log.info(
    {
      caller: session.user.id,
      connectionId: row.connectionId,
      scope: row.ownerKind,
      method: "authorization_code",
    },
    "MCP account connected",
  );
  return c.redirect(row.ownerKind === "org" ? "/settings/integrations/" + encodeURIComponent(provider) : "/settings/credentials#account-" + encodeURIComponent(row.connectionId));
});

export default app;
