/** Admin HTTP routes backed by the app-gRPC in-place pause/resume methods. */

import { Code, ConnectError } from "@connectrpc/connect";
import { Hono } from "hono";
import { sessions as defaultSessions } from "../control-plane/client.ts";
import { requireAdmin, type GetSession } from "./guard.ts";

type PauseResume = (request: { sessionId: string }) => Promise<{
  sessionId: string;
  note: string;
}>;

export function makeAdminRoute(
  deps: {
    sessions?: { pauseSession: PauseResume; resumeSession: PauseResume };
    getSession?: GetSession;
  } = {},
): Hono {
  const app = new Hono();
  const client = deps.sessions ?? defaultSessions;

  // Preserve the browser's HTTP response shape while using app-gRPC upstream.
  async function invoke(call: () => ReturnType<PauseResume>): Promise<Response> {
    try {
      const result = await call();
      return Response.json({ session_id: result.sessionId, note: result.note });
    } catch (error) {
      if (!(error instanceof ConnectError)) throw error;
      const [status, slug] = (() => {
        switch (error.code) {
          case Code.InvalidArgument: return [400, "bad_request"] as const;
          case Code.Unauthenticated: return [401, "unauthorized"] as const;
          case Code.PermissionDenied: return [403, "forbidden"] as const;
          case Code.NotFound: return [404, "not_found"] as const;
          case Code.FailedPrecondition: return [409, "conflict"] as const;
          case Code.Unimplemented: return [501, "unsupported"] as const;
          case Code.Unavailable: return [503, "unavailable"] as const;
          default: return [500, "internal"] as const;
        }
      })();
      return Response.json({
        error: error.metadata.get("engram-error-slug") ?? slug,
        message: error.rawMessage,
      }, { status });
    }
  }

  app.post("/api/v1/admin/sessions/:id/pause", async (c) => {
    await requireAdmin(c.req.raw.headers, deps.getSession);
    return invoke(() => client.pauseSession({ sessionId: c.req.param("id") }));
  });

  // ResumeSession unfreezes in place; Resume rehydrates an idle session.
  app.post("/api/v1/admin/sessions/:id/resume", async (c) => {
    await requireAdmin(c.req.raw.headers, deps.getSession);
    return invoke(() => client.resumeSession({ sessionId: c.req.param("id") }));
  });

  return app;
}

export default makeAdminRoute();
