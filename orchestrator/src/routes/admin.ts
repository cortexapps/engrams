/**
 * Admin HTTP routes for in-place pause and resume. Each route requires the
 * admin role (CASL 'manage all') and forwards to the coordinator REST API with
 * CONTROL_PLANE_BEARER, which the coordinator's ENGRAM_AUTH_TOKENS must
 * include. These routes move to SessionService.PauseSession / ResumeSession
 * after every coordinator serves those methods.
 */

import { Hono } from "hono";
import { requireAdmin, type GetSession } from "./guard.ts";
import { config } from "../config.ts";

export function makeAdminRoute(
  deps: { httpUrl?: string; bearer?: string; getSession?: GetSession } = {},
): Hono {
  const app = new Hono();
  const httpBase = (deps.httpUrl ?? config.controlPlaneHttpUrl).replace(/\/$/, "");
  const bearer = deps.bearer ?? config.controlPlaneBearer;

  /** Forward a POST to the coordinator REST API. */
  async function forwardPost(
    path: string,
    body: unknown,
  ): Promise<Response> {
    const res = await fetch(`${httpBase}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${bearer}`,
      },
      body: JSON.stringify(body),
    });
    return res;
  }

  // POST /api/v1/admin/sessions/:id/pause — freeze the session's microVM in place.
  // Admin-only. The session stays `active`; the guest vCPUs stop until resumed.
  app.post("/api/v1/admin/sessions/:id/pause", async (c) => {
    await requireAdmin(c.req.raw.headers, deps.getSession);
    const id = c.req.param("id");
    const upstream = await forwardPost(`/api/v1/admin/sessions/${encodeURIComponent(id)}/pause`, {});
    const body = upstream.status === 204 ? null : await upstream.text();
    return new Response(body, {
      status: upstream.status,
      headers: { "Content-Type": "application/json" },
    });
  });

  // POST /api/v1/admin/sessions/:id/resume — unfreeze the session's microVM.
  // Admin-only. Counterpart to /pause; the in-place unfreeze, NOT the
  // idle-rehydrate at /sessions/:id/resume (which is SessionService.Resume).
  app.post("/api/v1/admin/sessions/:id/resume", async (c) => {
    await requireAdmin(c.req.raw.headers, deps.getSession);
    const id = c.req.param("id");
    const upstream = await forwardPost(`/api/v1/admin/sessions/${encodeURIComponent(id)}/resume`, {});
    const body = upstream.status === 204 ? null : await upstream.text();
    return new Response(body, {
      status: upstream.status,
      headers: { "Content-Type": "application/json" },
    });
  });

  return app;
}

export default makeAdminRoute();
