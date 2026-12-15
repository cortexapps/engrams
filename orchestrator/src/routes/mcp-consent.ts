import { abilityFor } from "../authz/ability.ts";
import { makeProfileStore } from "../db/profiles.ts";
import { resolveIntegrationGrants } from "../integrations/grants.ts";
import { resolveOperations } from "../connectors/mcp.ts";
import { accountRequirements } from "../connectors/plan.ts";
import { resolveBinding } from "../integrations/authorization.ts";
import { log } from "../log.ts";
import { z } from "zod";
import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { extractApiKey } from "../auth/api-key-header.ts";
import { getSessionFromHeaders } from "../auth/session.ts";
import { config } from "../config.ts";
import { loadRegistry, connectionSettings } from "../connectors/registry.ts";
import { oauthCredential } from "../control-plane/client.ts";
import { getDb } from "../db/client.ts";
import { makeConnectorStore } from "../db/connectors.ts";
import { makeIntegrationConnectionStore } from "../db/integration-connections.ts";
import { makeBindingStore } from "../db/integration-bindings.ts";
import {
  integrationBinding as binding,
  integrationConsent as consent,
  integrationRegistration as registration,
} from "../db/schema.ts";
import { credential, revoke, replaceAccount } from "../integrations/mcp-accounts.ts";
import { authorizationTarget, bindingKey } from "../integrations/authorization.ts";
import { requireAdmin } from "./guard.ts";

const app = new Hono();
const root = "/api/v1/mcp";
const base = new URL(config.baseUrl).origin;

async function browser(headers: Headers) {
  if (extractApiKey(headers)) throw new HTTPException(403);
  const session = await getSessionFromHeaders(headers);
  if (!session || !session.session.id) throw new HTTPException(401);
  return session;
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

app.get("/api/v1/mcp/preflight/:profile", async (c) => {
  const { user } = await browser(c.req.raw.headers);
  if (!abilityFor({ id: user.id, role: user.role ?? "user" }).can("read", "Profile"))
    throw new HTTPException(403);
  const profile = await makeProfileStore().getActive(c.req.param("profile"));
  if (!profile || (profile.programmaticOnly && user.role !== "admin")) throw new HTTPException(404);
  const grants = await resolveIntegrationGrants(
    profile.integrationGrants,
    makeIntegrationConnectionStore(),
  );
  const registry = await loadRegistry(makeConnectorStore(getDb()));
  const plan = resolveOperations(
    grants.map(({ grant, connection }) => ({
      ...grant,
      provider: connection.provider,
      settings: connectionSettings(connection),
    })),
    registry,
  );
  const accounts = accountRequirements(plan);
  const results = await Promise.all(
    [...accounts.values()].map(async ({ item, native, legacy }) => {
      const { grant, connector } = item;
      const personal = grant.credentialScope === "user";
      let connected = true;
      if (native) {
        try {
          const account = await resolveBinding(item, user.id);
          connected =
            (await credential(connector.provider, account.revision))?.status === "connected";
        } catch {
          connected = false;
        }
      }
      return {
        id: grant.connectionId,
        provider: connector.provider,
        name: connector.display.name,
        personal,
        native,
        legacy,
        connected,
      };
    }),
  );
  return c.json(results);
});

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
  return c.json({
    method: row?.method,
    hasBinding: !!row,
    revoking: row?.status === "revoking",
    connected:
      row?.status === "active" &&
      row.targetHash === account.fingerprint &&
      (await credential(account.provider, row.revision))?.status === "connected",
    ...(scope === "org" && account.auth.clientId
      ? { redirectUri: urls(account.fingerprint).redirectUri }
      : {}),
    issuer: account.auth.issuer,
    scopes: account.auth.scopes,
  });
});

const machineInput = z.strictObject({
  clientId: z.string().trim().min(1).max(4096),
  keyId: z.string().max(256),
  secretRef: z.string().regex(/^mcp\.[a-zA-Z0-9_.-]{1,120}$/),
  tokenEndpoint: z.string().url(),
  resource: z.string().url(),
  method: z.enum(["client_secret_post", "client_secret_basic", "private_key_jwt"]),
});

app.get("/api/v1/mcp/accounts/:id/org/methods", async (c) => {
  await browser(c.req.raw.headers);
  await requireAdmin(c.req.raw.headers);
  if (process.env.ENGRAM_MCP_ENABLED !== "1") throw new HTTPException(404);
  const { endpoint, auth } = await target(c.req.param("id"));
  const meta = await oauthCredential.discoverMcpAuthorization({
    endpoint,
    approvedIssuer: auth.issuer,
  });
  const methods = meta.grants.includes("client_credentials")
    ? meta.clientAuthMethods.filter((method) => machineInput.shape.method.safeParse(method).success)
    : [];
  return c.json({ methods, resource: meta.resource, tokenEndpoint: meta.tokenEndpoint });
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
    if (row.status !== "pending") await revoke(connection.provider, row.revision);
    // A cleanup worker can finish the same disconnect concurrently.
    if (!(await store.release(key, row)) && (await store.read(key))) throw new HTTPException(409);
    log.info({ caller: session.user.id, connectionId: id, scope }, "MCP account disconnected");
    return c.json({ ok: true });
  }
  if (process.env.ENGRAM_MCP_ENABLED !== "1") throw new HTTPException(404);
  const { provider, endpoint, auth, fingerprint } = await target(id);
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
  const db = getDb();
  const registrationKey = createHash("sha256")
    .update(JSON.stringify([config.deploymentId, auth.issuer, redirectUri]))
    .digest("hex");
  const [registered] = await db
    .select()
    .from(registration)
    .where(eq(registration.fingerprint, registrationKey));
  const flow = await oauthCredential.beginMcpConsent({
    endpoint,
    provider,
    issuer: auth.issuer,
    revision,
    scopes: auth.scopes,
    redirectUri,
    clientMetadataUrl,
    registeredClientId: auth.clientId ?? registered?.clientId ?? "",
    allowRegistration: auth.allowRegistration === true,
  });
  if (
    !flow.state ||
    !flow.resource ||
    !flow.clientId ||
    !flow.sealedFlow.length ||
    new URL(flow.authorizeUrl).protocol !== "https:"
  )
    throw new HTTPException(502);
  if (!registered && !auth.clientId)
    await db
      .insert(registration)
      .values({ fingerprint: registrationKey, clientId: flow.clientId })
      .onConflictDoNothing();
  const slot = await store.reserve({
    ...key,
    issuer: auth.issuer,
    method: "authorization_code",
    resource: flow.resource,
    scopes: auth.scopes,
    targetHash: fingerprint,
  });
  await db.insert(consent).values({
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
  if (fingerprint !== flow.targetHash) throw new HTTPException(409);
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
  return c.redirect(row.ownerKind === "org" ? "/settings/integrations" : "/settings/credentials");
});

export default app;
