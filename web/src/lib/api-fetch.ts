/** Shared REST requests and HTTP errors. */

import { API_BASE, API_CREDENTIALS } from "./base";

/** A longer detail is a proxy's error page, not a message for a person. */
const MAX_DETAIL_LENGTH = 300;

export class ApiRequestError extends Error {
  constructor(
    readonly path: string,
    readonly status: number,
    detail?: string,
    /** The parsed JSON body, when the handler answered with one. A refusal
     *  that carries its own state (the publish gate) is read from here. */
    readonly body?: unknown,
  ) {
    const shown = detail?.trim();
    super(shown && shown.length <= MAX_DETAIL_LENGTH ? shown : `${path} → ${status}`);
    this.name = "ApiRequestError";
  }
}

/** Preserve every HeadersInit shape and allow explicit credential overrides. */
export function apiFetch(input: string | URL, init?: RequestInit): Promise<Response> {
  const headers = new Headers(init?.headers);
  if (!headers.has("Accept")) headers.set("Accept", "application/json");
  return fetch(input, {
    ...init,
    credentials: init?.credentials ?? API_CREDENTIALS,
    headers,
  });
}

export async function apiRequest<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await apiFetch(`${API_BASE}${path}`, init);
  if (!response.ok) {
    const failure = await errorDetail(response);
    throw new ApiRequestError(path, response.status, failure.detail, failure.body);
  }
  if (response.status === 204) return undefined as T;
  return response.json() as Promise<T>;
}

/** Hono's HTTPException answers with plain text; a handler may answer JSON. */
async function errorDetail(response: Response): Promise<{ detail: string; body?: unknown }> {
  let raw: string;
  try {
    raw = await response.text();
  } catch {
    return { detail: "" };
  }
  try {
    const body: unknown = JSON.parse(raw);
    if (typeof body === "object" && body !== null) {
      const named = body as { message?: unknown; error?: unknown };
      const detail = typeof named.message === "string" ? named.message : undefined;
      const fallback = typeof named.error === "string" ? named.error : raw;
      return { detail: detail ?? fallback, body };
    }
  } catch {
    // Plain text is the normal shape.
  }
  return { detail: raw };
}
