/** The internal credential broker: a host asks it for the token of a session's connection. */

import { makeBindingStore } from "../db/integration-bindings.ts";
import { Hono } from "hono";
import { eq } from "drizzle-orm";
import { timingSafeEqual } from "node:crypto";
import { ConnectError, Code } from "@connectrpc/connect";

import { config } from "../config.ts";
import { getDb } from "../db/client.ts";
import {
  task,
  taskSession,
  type IntegrationConnectionSnapshot,
  type ProfileIntegrationGrant,
} from "../db/schema.ts";
import { errorMessage, log as rootLog } from "../log.ts";
import { connectorExtension } from "../connectors/extensions.ts";
import { connectionSettings, connectorRegistry, resolveConnectorFederated } from "../connectors/registry.ts";
import type { FederatedSpec } from "../integrations/federated-exchange.ts";
import { integrationSnapshotHash } from "../integrations/grants.ts";
import { makeFederatedMinter, type FederatedMinter } from "../integrations/federated-mint.ts";
import { sessions as controlPlaneSessions } from "../control-plane/client.ts";

/**
 * The identity a credential acts as, for the audit record: the one the
 * provider's extension names, else the client id, else the audience.
 */
function auditIdentity(
  connection: IntegrationConnectionSnapshot | undefined,
  federated: FederatedSpec | null,
): string | undefined {
  if (!connection) return undefined;
  return (
    connectorExtension(connection.provider)?.auditIdentity(connection.config) ??
    federated?.clientId ??
    federated?.audience
  );
}

/**
 * The exchange a connection mints with. A snapshot holds it, except for a
 * built-in connector with an extension: that exchange comes from the
 * connector and the snapshot's own config, so it also does not follow a later
 * change of the connection row. Throws when that config does not resolve.
 */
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
  accessToken: string;
  expiresAt: Date;
}

export interface CredentialBrokerSession {
  userId: string | null;
  principalId: string | null;
  profileId: string | null;
  integrationGrants: ProfileIntegrationGrant[] | null;
  integrationConnections: IntegrationConnectionSnapshot[] | null;
}

export interface CredentialBrokerSessionStore {
  get(sessionId: string): Promise<CredentialBrokerSession | null>;
}

/**
 * Live-session gate (O6): `task_session` rows outlive their session, so the
 * snapshot alone must NOT authorize minting forever. Returns the control-plane
 * session status, or null when the session no longer exists. A lookup FAILURE
 * must throw — the caller then refuses to mint (fail closed, retryable).
 */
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
  const sessions = deps.sessions ?? {
    async get(sessionId: string): Promise<CredentialBrokerSession | null> {
      const rows = await db.select({
        userId: task.createdByUserId,
        principalId: taskSession.integrationPrincipalId,
        profileId: taskSession.profileId,
        integrationGrants: taskSession.integrationGrants,
        integrationConnections: taskSession.integrationConnections,
      }).from(taskSession).innerJoin(task, eq(taskSession.taskId, task.id)).where(
        eq(taskSession.sessionId, sessionId),
      ).limit(1);
      return rows[0] ?? null;
    },
  };
  const sessionStatus = deps.sessionStatus ?? defaultSessionStatus();
  const federatedMinter = deps.federated ?? makeFederatedMinter({ baseUrl: deps.baseUrl });
  const cache = new Map<string, CachedToken>();
  let nextSweepAt = 0;

  function evictSession(sessionId: string): void {
    for (const key of cache.keys()) {
      if (key.startsWith(`${sessionId}:`)) cache.delete(key);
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
    if (!request.sessionId || !request.connectionId) {
      return c.json({ error: "sessionId and connectionId are required" }, 400);
    }
    const purpose = request.purpose ?? "api";
    if (!CREDENTIAL_PURPOSE_RE.test(purpose)) {
      return c.json({ error: "unsupported credential purpose" }, 400);
    }

    const session = await sessions.get(request.sessionId);
    const grants = (session?.integrationGrants ?? []) as ProfileIntegrationGrant[];
    const connections = (session?.integrationConnections ?? []) as IntegrationConnectionSnapshot[];
    const connection = connections.find((candidate) => candidate.id === request.connectionId);
    let federated = connection?.federated ?? null;
    const principalId = session?.principalId ?? session?.userId ?? "automation";
    const profileSnapshotId = session === null ? "none" : integrationSnapshotHash({
      profileId: session.profileId,
      integrationGrants: grants,
      integrationConnections: connections,
    });

    let outcome = "denied";
    try {
      if (!session || !connection) {
        return c.json({ error: "forbidden" }, 403);
      }
      federated = snapshotExchange(connection);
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
      // O6: the snapshot row outlives the session. Authorization is bounded by
      // the session's LIFETIME — a session the control plane no longer knows,
      // or one in a terminal state, never mints again.
      const status = await sessionStatus(request.sessionId);
      if (status === null || ENDED_SESSION_STATUSES.has(status)) {
        evictSession(request.sessionId);
        return c.json({ error: "forbidden" }, 403);
      }
      const cacheKey = `${request.sessionId}:${request.connectionId}:${purpose}`;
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
        token = { accessToken: minted.token, expiresAt: minted.expiresAt };
        cache.set(cacheKey, token);
      }
      outcome = "allowed";
      return c.json({
        kind: "bearer",
        token: token.accessToken,
        expiresAt: token.expiresAt.toISOString(),
      });
    } catch (error) {
      outcome = "error";
      log.warn({
        userId: principalId,
        sessionId: request.sessionId,
        profileSnapshotId,
        connectionId: request.connectionId,
        identity: auditIdentity(connection, federated),
        purpose,
        outcome,
        error: errorMessage(error),
      }, "connection credential mint failed");
      return c.json({ error: "connection credential mint failed" }, 502);
    } finally {
      if (outcome !== "error") {
        log.info({
          userId: principalId,
          sessionId: request.sessionId,
          profileSnapshotId,
          connectionId: request.connectionId,
          identity: auditIdentity(connection, federated),
          purpose,
          outcome,
        }, "connection credential mint");
      }
    }
  });

  return app;
}
