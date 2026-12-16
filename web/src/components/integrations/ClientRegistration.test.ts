import { test, expect } from "vitest";
import { emptyClient, registrationConfig } from "./ClientRegistration";

test("only a confidential registration sends a secret reference", () => {
  const draft = {
    ...emptyClient,
    registration: true,
    registeredId: "demo",
    clientMethod: "client_secret_basic",
    clientSecretRef: "mcp.example",
    tokenEndpoint: "https://example.org/token",
    signingKeyId: "unused",
  };
  expect(registrationConfig(draft)).toEqual({
    clientId: "demo",
    authentication: {
      method: "client_secret_basic",
      secretRef: "mcp.example",
      tokenEndpoint: draft.tokenEndpoint,
    },
  });
  expect(registrationConfig({ ...draft, clientMethod: "" })).toEqual({ clientId: "demo" });
  expect(registrationConfig({ ...draft, registeredId: "" })).toEqual({ allowRegistration: true });
});
