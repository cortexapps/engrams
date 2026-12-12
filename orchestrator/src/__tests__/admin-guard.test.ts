import { describe, expect, test } from "bun:test";
import { requireAdmin, type GetSession } from "../routes/guard.ts";
import { makeAdminRoute } from "../routes/admin.ts";
import { makeIntegrationOpRoute } from "../routes/integration-op.ts";
import { makeIntegrationOauthRoute } from "../routes/integration-oauth.ts";
import { makeOidcKeyAdminRoute } from "../routes/oidc-key-admin.ts";

describe("HTTP admin guard", () => {
  test("returns the admin identity and forwards the headers", async () => {
    const headers = new Headers({ authorization: "Bearer test" });
    expect(await requireAdmin(headers, async (actual) => {
      expect(actual).toBe(headers);
      return { user: { id: "admin-1", role: "admin" } };
    })).toEqual({ id: "admin-1", role: "admin" });
  });

  test.each([undefined, null, "user", "Admin", "unknown"])(
    "rejects role %p",
    async (role) => {
      await expect(requireAdmin(new Headers(), async () => ({ user: { id: "user-1", role } })))
        .rejects.toMatchObject({ status: 403, message: "admin required" });
    },
  );

  const routes = [
    { make: makeAdminRoute, path: "/api/v1/admin/sessions/session-1/pause", method: "POST" },
    { make: makeAdminRoute, path: "/api/v1/admin/sessions/session-1/resume", method: "POST" },
    { make: makeIntegrationOpRoute, path: "/api/v1/integrations/example/run-op", method: "POST" },
    { make: makeIntegrationOauthRoute, path: "/api/v1/integrations/example/oauth/authorize", method: "GET" },
    { make: makeIntegrationOauthRoute, path: "/api/v1/integrations/example/oauth/grant", method: "POST" },
    { make: makeOidcKeyAdminRoute, path: "/api/v1/admin/integrations/oidc/rotate", method: "POST" },
  ];
  for (const { make, path, method } of routes) {
    test(`${method} ${path} requires an admin before work starts`, async () => {
      const anonymous: GetSession = async () => null;
      const member: GetSession = async () => ({ user: { id: "user-1", role: "user" } });
      for (const [getSession, status, message] of [
        [anonymous, 401, "unauthenticated"],
        [member, 403, "admin required"],
      ] as const) {
        const response = await make({ getSession }).request(path, { method });
        expect(response.status).toBe(status);
        expect(await response.text()).toBe(message);
      }
    });
  }
});
