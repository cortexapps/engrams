/**
 * Base URLs for the API (`/api/v1`) and Connect (`/rpc`) routes.
 *
 * By default the SPA calls the API on its own origin. A split-host
 * deployment puts an authenticating proxy in front of the SPA and serves the
 * API from a second hostname, because such proxies break WebSocket upgrades
 * and limit SSE lifetimes. It injects that origin through
 * `/engram-config.js` (the web chart's `web.apiBaseUrl`). Then every URL
 * here is absolute and requests carry credentials cross-origin: the
 * orchestrator must list the SPA origin in TRUSTED_ORIGINS, and the session
 * cookie must be scoped to the shared parent domain
 * (ORCHESTRATOR_SESSION_COOKIE_DOMAIN).
 */

declare global {
  interface Window {
    /** Injected by /engram-config.js before the bundle loads. */
    __ENGRAM_API_ORIGIN__?: string;
  }
}

/** The api host's origin (`https://api.example.com`), or "" for
 * same-origin deployments. Trailing slashes are tolerated in the
 * injected value. */
export const API_ORIGIN: string =
  typeof window !== "undefined" && window.__ENGRAM_API_ORIGIN__
    ? window.__ENGRAM_API_ORIGIN__.replace(/\/+$/, "")
    : "";

export const API_BASE = `${API_ORIGIN}/api/v1`;

/** Base for the Connect transport (App.tsx). */
export const RPC_BASE = `${API_ORIGIN}/rpc`;

/** Credentials mode for fetch()/EventSource against API_BASE. Cookies are
 * not attached cross-origin under the default "same-origin" mode, so a
 * split-host deployment needs "include" (and the server echoes
 * Access-Control-Allow-Credentials). Same-origin deployments use "same-origin". */
export const API_CREDENTIALS: RequestCredentials = API_ORIGIN ? "include" : "same-origin";

/** Build a WebSocket URL for a path under `/api/v1`. Handles the
 * ws/wss scheme for both the same-origin and split-host layouts. */
export function apiWsUrl(pathUnderApiBase: string): string {
  if (API_ORIGIN) {
    return `${API_ORIGIN.replace(/^http/, "ws")}/api/v1${pathUnderApiBase}`;
  }
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${window.location.host}/api/v1${pathUnderApiBase}`;
}
