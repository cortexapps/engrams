import { afterEach, describe, expect, it, vi } from "vitest";
import { apiFetch, apiRequest, ApiRequestError } from "./api-fetch";
import { API_BASE, API_CREDENTIALS } from "./base";

const fetchMock = vi.fn<typeof fetch>();
afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
  vi.resetModules();
});

describe("API requests", () => {
  it.each<HeadersInit>([
    { "Content-Type": "application/json" },
    new Headers({ "Content-Type": "application/json" }),
    [["Content-Type", "application/json"]],
  ])("preserves Accept with caller headers: %j", async (headers) => {
    vi.stubGlobal("fetch", fetchMock.mockResolvedValue(Response.json({ ok: true })));
    await expect(apiRequest("/example", { method: "POST", headers, body: "{}" })).resolves.toEqual({
      ok: true,
    });
    expect(fetchMock).toHaveBeenCalledWith(
      `${API_BASE}/example`,
      expect.objectContaining({ credentials: API_CREDENTIALS, method: "POST", body: "{}" }),
    );
    const sent = new Headers(fetchMock.mock.calls[0]?.[1]?.headers);
    expect(sent.get("Accept")).toBe("application/json");
    expect(sent.get("Content-Type")).toBe("application/json");
  });

  it("allows explicit Accept and credential overrides without mutating headers", async () => {
    vi.stubGlobal("fetch", fetchMock.mockResolvedValue(Response.json({})));
    const headers = new Headers({ accept: "text/plain" });
    await apiFetch("/example", { headers, credentials: "omit" });
    expect(fetchMock.mock.calls[0]?.[1]?.credentials).toBe("omit");
    expect(new Headers(fetchMock.mock.calls[0]?.[1]?.headers).get("Accept")).toBe("text/plain");
    expect([...headers]).toEqual([["accept", "text/plain"]]);
  });

  it("includes cookies in split-host deployments", async () => {
    window.__ENGRAM_API_ORIGIN__ = "https://api.example.com/";
    try {
      vi.resetModules();
      const { apiRequest: splitRequest } = await import("./api-fetch");
      vi.stubGlobal("fetch", fetchMock.mockResolvedValue(Response.json({})));
      await splitRequest("/example");
      expect(fetchMock).toHaveBeenCalledWith(
        "https://api.example.com/api/v1/example",
        expect.objectContaining({ credentials: "include" }),
      );
    } finally {
      delete window.__ENGRAM_API_ORIGIN__;
    }
  });

  it("preserves structured HTTP errors for the publish gate", async () => {
    const body = { message: "Cannot publish", missing: ["summary"] };
    vi.stubGlobal("fetch", fetchMock.mockResolvedValue(Response.json(body, { status: 409 })));
    const failure = apiRequest("/specs/example/publish");
    await expect(failure).rejects.toBeInstanceOf(ApiRequestError);
    await expect(failure).rejects.toMatchObject({ status: 409, message: "Cannot publish", body });
  });

  it("accepts empty successful deletes and reports plain-text failures", async () => {
    vi.stubGlobal(
      "fetch",
      fetchMock
        .mockResolvedValueOnce(new Response(null, { status: 204 }))
        .mockResolvedValueOnce(new Response("Access denied", { status: 403 })),
    );
    await expect(apiRequest<void>("/example", { method: "DELETE" })).resolves.toBeUndefined();
    await expect(apiRequest("/example")).rejects.toMatchObject({
      message: "Access denied",
      status: 403,
    });
  });

  it("shows the status line instead of an empty or page-sized error body", async () => {
    vi.stubGlobal(
      "fetch",
      fetchMock
        .mockResolvedValueOnce(new Response("  \n", { status: 500 }))
        .mockResolvedValueOnce(new Response(`<html>${"x".repeat(400)}</html>`, { status: 502 })),
    );
    await expect(apiRequest("/example")).rejects.toMatchObject({ message: "/example → 500" });
    await expect(apiRequest("/example")).rejects.toMatchObject({ message: "/example → 502" });
  });
});
