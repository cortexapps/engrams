import { describe, expect, test } from "bun:test";

import {
  exchangeClientAssertion,
  exchangeTokenExchange,
} from "../integrations/federated-exchange.ts";
import type { HttpsClient, GuardedRequest } from "../integrations/guarded-https.ts";

const NOW = () => new Date("2026-07-31T12:00:00.000Z");

function endpoint(status: number, body: unknown) {
  const requests: GuardedRequest[] = [];
  const https: HttpsClient = async (request) => {
    requests.push(request);
    return { status, body: typeof body === "string" ? body : JSON.stringify(body) };
  };
  return { https, requests };
}

const ENTRA = {
  tokenUrl: "https://login.microsoftonline.com/tenant-id/oauth2/v2.0/token",
  clientId: "client-id",
  assertion: "signed.jwt.value",
  scopes: ["https://graph.microsoft.com/.default"],
};

const STS = {
  tokenUrl: "https://sts.example.com/v1/token",
  audience: "//iam.example.com/pools/one",
  assertion: "signed.jwt.value",
  scopes: [],
};

describe("client_assertion exchange (RFC 7523)", () => {
  test("posts the client-credentials form and reads the token", async () => {
    const { https, requests } = endpoint(200, {
      access_token: "access-1",
      expires_in: 3599,
      token_type: "Bearer",
    });
    const token = await exchangeClientAssertion(https, ENTRA, NOW);

    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      url: ENTRA.tokenUrl,
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
    });
    expect(Object.fromEntries(new URLSearchParams(requests[0]!.body))).toEqual({
      grant_type: "client_credentials",
      client_id: "client-id",
      client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
      client_assertion: "signed.jwt.value",
      scope: "https://graph.microsoft.com/.default",
    });
    expect(token).toEqual({
      accessToken: "access-1",
      expiresAt: new Date("2026-07-31T12:59:59.000Z"),
    });
  });

  test("joins scopes with a space and omits the parameter when there are none", async () => {
    const many = endpoint(200, { access_token: "a" });
    await exchangeClientAssertion(many.https, { ...ENTRA, scopes: ["one", "two"] }, NOW);
    expect(new URLSearchParams(many.requests[0]!.body).get("scope")).toBe("one two");

    const none = endpoint(200, { access_token: "a" });
    await exchangeClientAssertion(none.https, { ...ENTRA, scopes: [] }, NOW);
    expect(new URLSearchParams(none.requests[0]!.body).has("scope")).toBe(false);
  });
});

describe("token exchange (RFC 8693)", () => {
  test("posts the subject token and defaults to an access token", async () => {
    const { https, requests } = endpoint(200, { access_token: "federated-1", expires_in: "600" });
    const token = await exchangeTokenExchange(https, STS, NOW);

    expect(Object.fromEntries(new URLSearchParams(requests[0]!.body))).toEqual({
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      audience: "//iam.example.com/pools/one",
      subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
      subject_token: "signed.jwt.value",
      requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
    });
    // Some token endpoints send `expires_in` as a string.
    expect(token.expiresAt).toEqual(new Date("2026-07-31T12:10:00.000Z"));
  });

  test("sends a requested token type and scopes when given", async () => {
    const { https, requests } = endpoint(200, { access_token: "a", token_type: "N_A" });
    await exchangeTokenExchange(https, {
      ...STS,
      scopes: ["read"],
      requestedTokenType: "urn:ietf:params:oauth:token-type:id_token",
    }, NOW);
    const form = new URLSearchParams(requests[0]!.body);
    expect(form.get("requested_token_type")).toBe("urn:ietf:params:oauth:token-type:id_token");
    expect(form.get("scope")).toBe("read");
  });
});

describe("token endpoint responses", () => {
  test("a token without expires_in has no expiry", async () => {
    const { https } = endpoint(200, { access_token: "a" });
    expect((await exchangeTokenExchange(https, STS, NOW)).expiresAt).toBeNull();
  });

  test.each([
    [0], [-5], ["soon"], [null], [true], [[3600]], ["1e3"], [1e300], [Number.MAX_SAFE_INTEGER],
  ])("expires_in %p is not an expiry", async (expiresIn) => {
    const { https } = endpoint(200, { access_token: "a", expires_in: expiresIn });
    expect((await exchangeTokenExchange(https, STS, NOW)).expiresAt).toBeNull();
  });

  test("an error status reports the status and the OAuth error code only", async () => {
    const { https } = endpoint(400, {
      error: "invalid_client",
      error_description: "AADSTS70021: secret-looking detail signed.jwt.value",
    });
    const failure = await exchangeClientAssertion(https, ENTRA, NOW).catch((error: Error) => error);
    expect((failure as Error).message).toBe(
      "token endpoint login.microsoftonline.com returned status 400 (invalid_client)",
    );
  });

  test.each([
    ["not json at all", "returned status 500"],
    [JSON.stringify({ error: "x".repeat(65) }), "returned status 500"],
    [JSON.stringify({ error: "has spaces and\nnewlines" }), "returned status 500"],
    [JSON.stringify({ error: { nested: true } }), "returned status 500"],
  ])("an error body that is not a plain error code is dropped: %s", async (body, expected) => {
    const { https } = endpoint(500, body);
    const failure = await exchangeTokenExchange(https, STS, NOW).catch((error: Error) => error);
    expect((failure as Error).message).toBe(`token endpoint sts.example.com ${expected}`);
  });

  test("a redirect is a failure, never followed", async () => {
    const { https, requests } = endpoint(302, "");
    await expect(exchangeTokenExchange(https, STS, NOW)).rejects.toThrow(/returned status 302/);
    expect(requests).toHaveLength(1);
  });

  test.each([
    ["<html>", /not JSON/],
    [JSON.stringify({ expires_in: 60 }), /no access token/],
    [JSON.stringify({ access_token: "" }), /no access token/],
    [JSON.stringify({ access_token: 7 }), /no access token/],
    [JSON.stringify({ access_token: "a", token_type: "mac" }), /unsupported token type/],
    [JSON.stringify({ access_token: "a", token_type: 12 }), /unsupported token type/],
  ])("a success body %s is rejected", async (body, expected) => {
    const { https } = endpoint(200, body);
    await expect(exchangeClientAssertion(https, ENTRA, NOW)).rejects.toThrow(expected);
  });

  test("a transport failure propagates", async () => {
    const https: HttpsClient = async () => { throw new Error("request timed out"); };
    await expect(exchangeTokenExchange(https, STS, NOW)).rejects.toThrow("request timed out");
  });
});
