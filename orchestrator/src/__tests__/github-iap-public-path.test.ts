import { describe, expect, test } from "bun:test";

import { isIapPublicPath } from "../auth/iap-bridge.ts";

describe("GitHub webhook IAP exemption", () => {
  test("is exact-path public, including with a query string", () => {
    expect(isIapPublicPath("/api/v1/integrations/github/events")).toBe(true);
    expect(isIapPublicPath("/api/v1/integrations/github/events?delivery=1"))
      .toBe(true);
    expect(isIapPublicPath("/api/v1/integrations/github/events/extra"))
      .toBe(false);
  });

  test("the Linear webhook path is exact-path public", () => {
    // Shipped dark: the route existed and was mounted, but neither this set
    // nor the ingress path list carried it, so every Linear delivery died at
    // the GCLB with "Invalid IAP credentials: empty token".
    expect(isIapPublicPath("/api/v1/integrations/linear/events")).toBe(true);
    expect(isIapPublicPath("/api/v1/integrations/linear/events?x=1")).toBe(true);
    expect(isIapPublicPath("/api/v1/integrations/linear/events", "POST")).toBe(true);
    expect(isIapPublicPath("/api/v1/integrations/linear/events/extra")).toBe(false);
    expect(isIapPublicPath("/api/v1/integrations/linear")).toBe(false);
  });

  test("dynamic hooks require POST plus exactly one valid registration slug", () => {
    expect(isIapPublicPath("/api/v1/hooks/my-hook?delivery=1", "POST")).toBe(true);
    expect(isIapPublicPath("/api/v1/hooks/my-hook", "GET")).toBe(false);
    expect(isIapPublicPath("/api/v1/hooks/my-hook/extra", "POST")).toBe(false);
    expect(isIapPublicPath("/api/v1/hooks/Bad_Slug", "POST")).toBe(false);
  });

  test("publishes only the exact discovery and JWKS paths of the OIDC issuer", () => {
    const issuerPath = "/api/v1/oidc";
    expect(isIapPublicPath(`${issuerPath}/.well-known/openid-configuration`)).toBe(true);
    expect(isIapPublicPath(`${issuerPath}/jwks`)).toBe(true);
    expect(isIapPublicPath(`${issuerPath}/jwks`, "POST")).toBe(false);
    expect(isIapPublicPath(`${issuerPath}/token`)).toBe(false);
    expect(isIapPublicPath(`${issuerPath}/jwks/extra`)).toBe(false);
    expect(isIapPublicPath(issuerPath)).toBe(false);
  });

  test("the old Google Cloud issuer paths are not public", () => {
    const oldPath = "/api/v1/integrations/google-cloud/oidc";
    expect(isIapPublicPath(`${oldPath}/.well-known/openid-configuration`)).toBe(false);
    expect(isIapPublicPath(`${oldPath}/jwks`)).toBe(false);
  });
});
