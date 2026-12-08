import { describe, expect, test } from "bun:test";
import { Code, ConnectError } from "@connectrpc/connect";
import { makeAdminRoute } from "../routes/admin.ts";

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
            return { sessionId: "s-upstream", note: "paused" };
          },
          resumeSession: async ({ sessionId }) => {
            calls.push({ method: "resume", sessionId });
            if (failure) throw failure;
            return { sessionId: "s-upstream", note: "resumed" };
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
        session_id: "s-upstream",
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
      [Code.Unauthenticated, 401, "unauthorized"],
      [Code.PermissionDenied, 403, "forbidden"],
      [Code.NotFound, 404, "not_found"],
      [Code.FailedPrecondition, 409, "conflict"],
      [Code.Internal, 500, "internal"],
      [Code.Unknown, 500, "internal"],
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

    test("preserves the upstream error slug and message", async () => {
      const failure = new ConnectError("sandbox operation failed", Code.Internal, {
        "engram-error-slug": "sandbox_operation_failed",
      });
      const f = fixture("admin", failure);
      const response = await f.request();
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({
        error: "sandbox_operation_failed",
        message: "sandbox operation failed",
      });
      expect(f.calls).toEqual([{ method: operation, sessionId: "s1" }]);
    });
  });
}
