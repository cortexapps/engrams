/**
 * Whether two compiled inject entries can match the same request. The egress
 * proxy applies every entry that matches a request. Two entries with the same
 * header and different values make it refuse the request; two with different
 * headers put both credentials on it.
 */

import type { IntegrationInjectJson } from "./registry.ts";

const SEGMENT_PATH = "segment-path:";
const SEGMENT = "segment:";

/** What a `*` can stand for: any character, none of `/`, or none of `/` and `?`. */
type Star = "any" | "segment" | "path";
type Token = { lit: string } | { star: Star };

function tokens(glob: string, star: Star): Token[] {
  return [...glob].map((ch) => (ch === "*" ? { star } : { lit: ch }));
}

/**
 * The proxy's three glob forms, as token lists that together match the same
 * request targets. A plain glob matches the whole target and its `*` crosses
 * `/`. A `segment:` glob is the same with a `*` that stops at `/`. A
 * `segment-path:` glob matches the path and ignores the query string.
 */
function forms(glob: string): Token[][] {
  if (glob.startsWith(SEGMENT_PATH)) {
    const path = tokens(glob.slice(SEGMENT_PATH.length), "path");
    return [path, [...path, { lit: "?" }, { star: "any" }]];
  }
  if (glob.startsWith(SEGMENT)) return [tokens(glob.slice(SEGMENT.length), "segment")];
  return [tokens(glob, "any")];
}

/** A character that no glob names: it stands for every other character. */
const OTHER = "\u0000";

function accepts(token: Token, ch: string): boolean {
  if ("lit" in token) return token.lit === ch;
  if (token.star === "any") return true;
  return ch !== "/" && (token.star === "segment" || ch !== "?");
}

/** Can the two token lists match a common string? */
function tokensIntersect(a: readonly Token[], b: readonly Token[]): boolean {
  const alphabet = new Set(["/", "?", OTHER]);
  for (const token of [...a, ...b]) if ("lit" in token) alphabet.add(token.lit);
  const seen = new Set<number>();
  const pending: Array<[number, number]> = [[0, 0]];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const [i, j] = next;
    const key = i * (b.length + 1) + j;
    if (seen.has(key)) continue;
    seen.add(key);
    if (i === a.length && j === b.length) return true;
    const tokenA = a[i];
    const tokenB = b[j];
    // A star can match nothing.
    if (tokenA && "star" in tokenA) pending.push([i + 1, j]);
    if (tokenB && "star" in tokenB) pending.push([i, j + 1]);
    if (!tokenA || !tokenB) continue;
    // Both lists read the same next character. A star stays in place.
    if ([...alphabet].some((ch) => accepts(tokenA, ch) && accepts(tokenB, ch))) {
      const stepA = "star" in tokenA ? [i, i + 1] : [i + 1];
      const stepB = "star" in tokenB ? [j, j + 1] : [j + 1];
      for (const nextI of stepA) for (const nextJ of stepB) pending.push([nextI, nextJ]);
    }
  }
  return false;
}

function pathGlobsIntersect(a: string, b: string): boolean {
  return forms(a).some((left) => forms(b).some((right) => tokensIntersect(left, right)));
}

/**
 * Whether two host patterns (exact, or `*.suffix`) cover a common hostname.
 * The `*` of a pattern stands for exactly one label.
 */
export function hostPatternsOverlap(a: string, b: string): boolean {
  if (a === b) return true;
  const covers = (pattern: string, host: string): boolean => {
    if (!pattern.startsWith("*.") || host.startsWith("*.")) return false;
    const suffix = pattern.slice(1);
    const label = host.endsWith(suffix) ? host.slice(0, -suffix.length) : "";
    return label !== "" && !label.includes(".");
  };
  return covers(a, b) || covers(b, a);
}

/** True when some request (method, path) satisfies both entries. Hosts are not compared. */
export function matchersOverlap(a: IntegrationInjectJson, b: IntegrationInjectJson): boolean {
  const methodsOverlap =
    a.methods.length === 0 ||
    b.methods.length === 0 ||
    a.methods.some((method) => b.methods.includes(method));
  if (!methodsOverlap) return false;
  // Empty means every path.
  if (a.path_globs.length === 0 || b.path_globs.length === 0) return true;
  return a.path_globs.some((pathA) => b.path_globs.some((pathB) => pathGlobsIntersect(pathA, pathB)));
}
