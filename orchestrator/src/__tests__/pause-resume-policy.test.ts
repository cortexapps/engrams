import { expect, test } from "bun:test";
import { Code, createClient, createRouterTransport } from "@connectrpc/connect";
import { registerPassthrough } from "../rpc/passthrough.ts";
import { SURFACE } from "../rpc/surface.ts";
import { SessionService } from "../gen/engram/app/v1/session_pb.ts";

// In-place pause and resume are admin-only, the same gate as the HTTP admin routes.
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
