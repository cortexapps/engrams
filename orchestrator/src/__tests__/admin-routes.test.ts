import { describe, expect, test } from "bun:test";
import { Code, ConnectError, createClient, createRouterTransport } from "@connectrpc/connect";
import { makeAdminRoute } from "../routes/admin.ts";
import { registerPassthrough } from "../rpc/passthrough.ts";
import { SURFACE } from "../rpc/surface.ts";
import { SessionService } from "../gen/engram/app/v1/session_pb.ts";

for (const operation of ["pause", "resume"] as const) {
  describe(`admin ${operation}`, () => {
    function fixture(role: string | null, failure?: ConnectError) {
      const calls: Array<{ method: string; sessionId: string }> = [];
      const app = makeAdminRoute({
        getSession: async () => role === null ? null : { user: { id: "u1", role } },
        sessions: {
          pauseSession: async ({ sessionId }) => {
            calls.push({ method: "pause", sessionId });
            if (failure) throw failure;
            return { sessionId, note: "paused" };
          },
          resumeSession: async ({ sessionId }) => {
            calls.push({ method: "resume", sessionId });
            if (failure) throw failure;
            return { sessionId, note: "resumed" };
          },
        },
      });
      return {
        calls,
        request: (id = "s1") => app.request(`/api/v1/admin/sessions/${id}/${operation}`, {
          method: "POST",
        }),
      };
    }

    for (const [role, status] of [[null, 401], ["user", 403]] as const) {
      test(`rejects ${role ?? "anonymous"} before calling upstream`, async () => {
        const f = fixture(role);
        expect((await f.request()).status).toBe(status);
        expect(f.calls).toEqual([]);
      });
    }

    test("uses the in-place RPC and preserves the browser JSON shape", async () => {
      const f = fixture("admin");
      const response = await f.request();
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        session_id: "s1",
        note: operation === "pause" ? "paused" : "resumed",
      });
      expect(f.calls).toEqual([{ method: operation, sessionId: "s1" }]);
    });

    test("passes encoded input as data", async () => {
      const f = fixture("admin", new ConnectError("invalid session_id", Code.InvalidArgument));
      expect((await f.request("bad%2Fid%3Fquery")).status).toBe(400);
      expect(f.calls).toEqual([{ method: operation, sessionId: "bad/id?query" }]);
    });

    for (const [code, status, slug] of [
      [Code.InvalidArgument, 400, "bad_request"],
      [Code.FailedPrecondition, 409, "conflict"],
      [Code.Internal, 500, "internal"],
      [Code.Unavailable, 503, "unavailable"],
      [Code.Unimplemented, 501, "unsupported"],
    ] as const) {
      test(`maps ${Code[code]} to HTTP ${status}`, async () => {
        const f = fixture("admin", new ConnectError("failure", code));
        const response = await f.request();
        expect(response.status).toBe(status);
        expect(await response.json()).toEqual({ error: slug, message: "failure" });
        expect(f.calls).toHaveLength(1);
      });
    }
  });
}

for (const method of ["pauseSession", "resumeSession"] as const) {
  for (const role of [null, "user", "admin"] as const) {
    test(`direct ${method} RPC gate for ${role ?? "anonymous"}`, async () => {
      const calls: string[] = [];
      const upstream = createRouterTransport((router) => {
        router.service(SessionService, {
          pauseSession: ({ sessionId }) => {
            calls.push("pauseSession");
            return { sessionId, note: "paused" };
          },
          resumeSession: ({ sessionId }) => {
            calls.push("resumeSession");
            return { sessionId, note: "resumed" };
          },
        });
      });
      const transport = createRouterTransport((router) => {
        registerPassthrough(router, SURFACE, upstream,
          async () => role === null ? null : { user: { id: "u1", role } },
          async () => "u1");
      });
      const client = createClient(SessionService, transport);
      if (role === "admin") {
        const result = await client[method]({ sessionId: "s1" });
        expect(result.sessionId).toBe("s1");
        expect(result.note).toBe(method === "pauseSession" ? "paused" : "resumed");
        expect(calls).toEqual([method]);
      } else {
        await expect(client[method]({ sessionId: "s1" })).rejects.toMatchObject({
          code: role === null ? Code.Unauthenticated : Code.PermissionDenied,
        });
        expect(calls).toEqual([]);
      }
    });
  }
}
