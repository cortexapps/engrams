/** The internal broker mints credentials for a session's connections. */

import { Hono } from "hono";
import { timingSafeEqual } from "node:crypto";
import { ConnectError, Code } from "@connectrpc/connect";

import { config } from "../config.ts";
import { getDb } from "../db/client.ts";
import { makeBindingStore } from "../db/integration-bindings.ts";
import type { IntegrationConnectionSnapshot, ProfileIntegrationGrant } from "../db/schema.ts";
import { readBrokerSession } from "../db/session-routes.ts";
import { log as rootLog } from "../log.ts";
import { connectorExtension } from "../connectors/extensions.ts";
import { connectionSettings, connectorRegistry, resolveConnectorFederated } from "../connectors/registry.ts";
import type { FederatedSpec } from "../integrations/federated-exchange.ts";
import { integrationSnapshotHash } from "../integrations/grants.ts";
import { makeFederatedMinter, type FederatedMinter } from "../integrations/federated-mint.ts";
import { sessions as controlPlaneSessions } from "../control-plane/client.ts";

/** The provider identity for the audit record of a successful mint. */
function auditIdentity(connection: IntegrationConnectionSnapshot, federated: FederatedSpec): string {
  return (
    connectorExtension(connection.provider)?.auditIdentity(connection.config) ??
    federated.clientId ??
    federated.audience
  );
}

/** Older snapshots use the connector and the saved settings to resolve the exchange. */
function snapshotExchange(connection: IntegrationConnectionSnapshot): FederatedSpec | null {
  if (connection.federated) return connection.federated;
  if (!connectorExtension(connection.provider)) return null;
  const connector = connectorRegistry().get(connection.provider);
  if (!connector) return null;
  return resolveConnectorFederated(connector, connectionSettings(connection));
}

interface BrokerRequest {
  sessionId: string;
  connectionId: string;
  purpose?: string;
}

const CREDENTIAL_PURPOSE_RE = /^[a-z][a-z0-9_.-]{0,63}$/;

interface CachedToken {
  sessionId: string;
  accessToken: string;
  expiresAt: Date;
}

export interface CredentialBrokerSession {
  taskId?: string;
  /** Only a validated worker launch supplies this hash. */
  integrationSnapshotHash?: string;
  userId: string | null;
  principalId: string | null;
  profileId: string | null;
  integrationGrants: ProfileIntegrationGrant[] | null;
  integrationConnections: IntegrationConnectionSnapshot[] | null;
}

export interface CredentialBrokerSessionStore {
  get(sessionId: string): Promise<CredentialBrokerSession | null>;
}

/** Return null for a missing session. Throw on a lookup failure so the host can retry. */
export type SessionStatusProbe = (sessionId: string) => Promise<string | null>;

/** Control-plane statuses after which a session must never mint again. */
const ENDED_SESSION_STATUSES = new Set(["completed", "failed", "dead", "host_lost"]);

const log = rootLog.child({ component: "connection-credential-broker" });

/** Amortized expiry sweep period for the token cache. */
const CACHE_SWEEP_INTERVAL_MS = 60_000;

export function bearerMatches(header: string | undefined, expected: string): boolean {
  if (expected.length === 0) return false;
  const actual = header?.startsWith("Bearer ") ? header.slice(7) : "";
  const actualBytes = Buffer.from(actual);
  const expectedBytes = Buffer.from(expected);
  return actualBytes.length === expectedBytes.length && timingSafeEqual(actualBytes, expectedBytes);
}

function defaultSessionStatus(): SessionStatusProbe {
  return async (sessionId) => {
    try {
      const response = await controlPlaneSessions.getSession({ sessionId });
      return response.session?.status ?? null;
    } catch (error) {
      if (error instanceof ConnectError && error.code === Code.NotFound) return null;
      throw error;
    }
  };
}

export function makeConnectionCredentialBrokerRoute(deps: {
  db?: ReturnType<typeof getDb>;
  bearer?: string;
  now?: () => Date;
  /** The deployment's public URL. Defaults to the configured one. */
  baseUrl?: string;
  /** Deployment identity emitted as the `engrams_organization` claim. */
  organizationId?: string;
  federated?: FederatedMinter;
  sessions?: CredentialBrokerSessionStore;
  sessionStatus?: SessionStatusProbe;
} = {}): Hono {
  const app = new Hono();
  const db = deps.db ?? getDb();
  // This must match the coordinator's ENGRAM_CONNECTION_BROKER_BEARER.
  const bearer = deps.bearer ?? config.connectionBrokerBearer;
  const now = deps.now ?? (() => new Date());
  const organizationId = deps.organizationId ?? config.deploymentId;
  const sessions: CredentialBrokerSessionStore = deps.sessions ?? {
    get: (sessionId) => readBrokerSession(sessionId, db),
  };
  const sessionStatus = deps.sessionStatus ?? defaultSessionStatus();
  const federatedMinter = deps.federated ?? makeFederatedMinter({ baseUrl: deps.baseUrl });
  const cache = new Map<string, CachedToken>();
  let nextSweepAt = 0;

  function evictSession(sessionId: string): void {
    for (const [key, token] of cache) {
      if (token.sessionId === sessionId) cache.delete(key);
    }
  }

  app.post("/internal/v1/integrations/credentials/authorize", async (c) => {
    if (!bearerMatches(c.req.header("authorization"), bearer)) return c.body(null, 401);
    const body = await c.req.json().catch(() => null);
    if (typeof body?.provider !== "string" || typeof body.revision !== "string")
      return c.body(null, 400);
    if (!(await makeBindingStore(db).eligibleRevision(body.provider, body.revision)))
      return c.body(null, 403);
    return c.body(null, 204);
  });

  app.post("/internal/v1/integrations/credentials/mint", async (c) => {
    if (!bearerMatches(c.req.header("authorization"), bearer)) {
      return c.json({ error: "unauthorized" }, 401);
    }
    let request: BrokerRequest;
    try {
      request = await c.req.json<BrokerRequest>();
    } catch {
      return c.json({ error: "invalid JSON" }, 400);
    }
    if (
      typeof request?.sessionId !== "string" || !request.sessionId ||
      typeof request.connectionId !== "string" || !request.connectionId
    ) {
      return c.json({ error: "sessionId and connectionId are required" }, 400);
    }
    const purpose = request.purpose ?? "api";
    if (typeof purpose !== "string" || !CREDENTIAL_PURPOSE_RE.test(purpose)) {
      return c.json({ error: "unsupported credential purpose" }, 400);
    }

    const audit = { sessionId: request.sessionId, connectionId: request.connectionId, purpose };
    let session;
    try {
      session = await sessions.get(request.sessionId);
    } catch {
      log.warn({ ...audit, outcome: "error" }, "connection credential lookup failed");
      return c.json({ error: "connection credential mint failed" }, 502);
    }
    if (!session) {
      log.info({ ...audit, outcome: "denied" }, "connection credential mint");
      return c.json({ error: "forbidden" }, 403);
    }

    const grants = session.integrationGrants ?? [];
    const connections = session.integrationConnections ?? [];
    const connection = connections.find((candidate) => candidate.id === request.connectionId);
    const principalId = session.principalId ?? session.userId ?? "automation";
    const profileSnapshotId = session.integrationSnapshotHash ?? integrationSnapshotHash({
      profileId: session.profileId,
      integrationGrants: grants,
      integrationConnections: connections,
    });
    const attribution = { ...audit, userId: principalId, profileSnapshotId };

    let outcome = "denied";
    let identity: string | undefined;
    try {
      if (!connection) {
        return c.json({ error: "forbidden" }, 403);
      }
      const federated = snapshotExchange(connection);
      if (!federated) {
        return c.json({ error: "connection provider does not support remote minting" }, 400);
      }
      // An extension names every purpose other than "api".
      const authorizingOperations = purpose === "api"
        ? null
        : connectorExtension(connection.provider)?.credentialPurposes[purpose];
      if (purpose !== "api" && !authorizingOperations) {
        return c.json({ error: "connection provider does not support credential purpose" }, 400);
      }
      const granted = grants.some((grant) =>
        grant.connectionId === request.connectionId &&
        (purpose === "api" || authorizingOperations!.includes(grant.operation))
      );
      if (!granted) {
        return c.json({ error: "forbidden" }, 403);
      }
      // The snapshot outlives the session. Check its status even for a cached token.
      const status = await sessionStatus(request.sessionId);
      if (status === null || ENDED_SESSION_STATUSES.has(status)) {
        evictSession(request.sessionId);
        return c.json({ error: "forbidden" }, 403);
      }
      const cacheKey = JSON.stringify([
        session.taskId, request.sessionId, request.connectionId, purpose, principalId, profileSnapshotId,
      ]);
      const requestTime = now();
      // Amortized upkeep: expire the requested key inline; sweep the rest at
      // most once per interval (session end evicts eagerly above).
      if (requestTime.getTime() >= nextSweepAt) {
        nextSweepAt = requestTime.getTime() + CACHE_SWEEP_INTERVAL_MS;
        cache.forEach((cached, key) => {
          if (cached.expiresAt <= requestTime) cache.delete(key);
        });
      }
      let token = cache.get(cacheKey);
      if (token && token.expiresAt <= requestTime) {
        cache.delete(cacheKey);
        token = undefined;
      }
      if (!token || token.expiresAt.getTime() - requestTime.getTime() < 60_000) {
        const minted = await federatedMinter.mint({ ...connection, federated }, {
          sessionId: request.sessionId,
          organizationId,
          connectionId: request.connectionId,
          provider: connection.provider,
          userId: principalId,
          profileId: session.profileId,
          profileSnapshotId,
        }, purpose);
        token = { sessionId: request.sessionId, accessToken: minted.token, expiresAt: minted.expiresAt };
        cache.set(cacheKey, token);
      }
      identity = auditIdentity(connection, federated);
      outcome = "allowed";
      return c.json({
        kind: "bearer",
        token: token.accessToken,
        expiresAt: token.expiresAt.toISOString(),
      });
    } catch {
      outcome = "error";
      log.warn({ ...attribution, outcome }, "connection credential mint failed");
      return c.json({ error: "connection credential mint failed" }, 502);
    } finally {
      if (outcome !== "error") {
        log.info({ ...attribution, identity, outcome }, "connection credential mint");
      }
    }
  });

  return app;
}
