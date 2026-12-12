/**
 * HTTPS requests to operator-supplied URLs (ADR 0127).
 *
 * A token endpoint or a probe URL comes from connector configuration, so it
 * can name a host that resolves inside the deployment's network. Every such
 * request goes through the client of `makeGuardedHttps`, which dials public
 * addresses only.
 */

import dns from "node:dns";
import https from "node:https";
import { isIP, type LookupFunction } from "node:net";

export class GuardedHttpsError extends Error {}

export interface GuardedRequest {
  url: string;
  method: string;
  headers?: Record<string, string>;
  body?: string;
}

export interface GuardedResponse {
  status: number;
  /** The `content-type` header, when the server sent one. */
  contentType?: string;
  /** Decoded as UTF-8. */
  body: string;
}

/** Never follows a redirect: a 3xx comes back as its status. */
export type HttpsClient = (request: GuardedRequest) => Promise<GuardedResponse>;

type ResolveAll = (
  hostname: string,
  options: dns.LookupAllOptions,
  callback: (error: NodeJS.ErrnoException | null, addresses: dns.LookupAddress[]) => void,
) => void;

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RESPONSE_BYTES = 1024 * 1024;

function ipv4Bytes(address: string): number[] {
  return address.split(".").map(Number);
}

/** `address` is a valid IPv6 literal without a zone id. */
function ipv6Bytes(address: string): number[] {
  const words = (part: string): number[] =>
    part === ""
      ? []
      : part.split(":").flatMap((group) => {
          if (!group.includes(".")) return [parseInt(group, 16)];
          const [a, b, c, d] = ipv4Bytes(group) as [number, number, number, number];
          return [(a << 8) | b, (c << 8) | d];
        });
  const [head, tail] = address.split("::") as [string, string | undefined];
  const left = words(head);
  const right = tail === undefined ? [] : words(tail);
  const all =
    tail === undefined
      ? left
      : [...left, ...new Array<number>(8 - left.length - right.length).fill(0), ...right];
  return all.flatMap((word) => [word >> 8, word & 0xff]);
}

function hasPrefix(bytes: readonly number[], prefix: readonly number[], bits: number): boolean {
  for (let i = 0; i < bits; i += 8) {
    const width = Math.min(8, bits - i);
    const mask = (0xff << (8 - width)) & 0xff;
    if ((bytes[i / 8]! & mask) !== ((prefix[i / 8] ?? 0) & mask)) return false;
  }
  return true;
}

/** IPv4 ranges that are not globally routable unicast (IANA special-purpose registry). */
const NON_PUBLIC_IPV4: ReadonlyArray<readonly [number[], number]> = [
  [[0], 8], // "this network", unspecified
  [[10], 8], // private
  [[100, 64], 10], // carrier-grade NAT
  [[127], 8], // loopback
  [[169, 254], 16], // link-local, cloud metadata
  [[172, 16], 12], // private
  [[192, 0, 0], 24], // IETF protocol assignments
  [[192, 0, 2], 24], // documentation
  [[192, 88, 99], 24], // 6to4 relay anycast
  [[192, 168], 16], // private
  [[198, 18], 15], // benchmarking
  [[198, 51, 100], 24], // documentation
  [[203, 0, 113], 24], // documentation
  [[224], 4], // multicast
  [[240], 4], // reserved, broadcast
];

const NON_PUBLIC_IPV6: ReadonlyArray<readonly [number[], number]> = [
  [[0x00, 0x64, 0xff, 0x9b, 0x00, 0x01], 48], // local-use NAT64
  [[0x01, 0x00, 0, 0, 0, 0, 0, 0], 64], // discard-only
  [[0x20, 0x01, 0x00], 23], // IETF protocol assignments, Teredo
  [[0x20, 0x01, 0x0d, 0xb8], 32], // documentation
  [[0x3f, 0xff], 20], // documentation
  [[0xfc], 7], // unique local
  [[0xfe, 0x80], 10], // link-local
  [[0xfe, 0xc0], 10], // site-local
  [[0xff], 8], // multicast
];

/** IPv6 forms that carry an IPv4 address: [prefix, prefix bits, offset of the IPv4 bytes]. */
const IPV4_IN_IPV6: ReadonlyArray<readonly [number[], number, number]> = [
  [[0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff], 96, 12], // IPv4-mapped
  [[0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, 0, 0], 96, 12], // IPv4-translated
  [[], 96, 12], // IPv4-compatible; also `::` and `::1`
  [[0x00, 0x64, 0xff, 0x9b, 0, 0, 0, 0, 0, 0, 0, 0], 96, 12], // NAT64
  [[0x20, 0x02], 16, 2], // 6to4
];

function isPublicIpv4(bytes: readonly number[]): boolean {
  return !NON_PUBLIC_IPV4.some(([prefix, bits]) => hasPrefix(bytes, prefix, bits));
}

/** True only for a literal IP address that is globally routable unicast. */
export function isPublicAddress(address: string): boolean {
  const literal = address.split("%", 1)[0]!;
  switch (isIP(literal)) {
    case 4:
      return isPublicIpv4(ipv4Bytes(literal));
    case 6: {
      const bytes = ipv6Bytes(literal);
      for (const [prefix, bits, offset] of IPV4_IN_IPV6) {
        if (hasPrefix(bytes, prefix, bits)) return isPublicIpv4(bytes.slice(offset, offset + 4));
      }
      return !NON_PUBLIC_IPV6.some(([prefix, bits]) => hasPrefix(bytes, prefix, bits));
    }
    default:
      return false;
  }
}

/**
 * Parse a URL that the guarded client accepts. A literal-IP host is checked here,
 * because the resolver is not consulted for one.
 */
export function assertGuardedUrl(raw: string): URL {
  // The WHATWG parser strips tabs and newlines; reject them before it does.
  if (/[\s\u0000-\u001f\u007f]/.test(raw)) {
    throw new GuardedHttpsError("URL contains whitespace or control characters");
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new GuardedHttpsError("URL is invalid");
  }
  if (url.protocol !== "https:") throw new GuardedHttpsError("URL must use https");
  if (url.username || url.password) throw new GuardedHttpsError("URL must not carry credentials");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (!host) throw new GuardedHttpsError("URL has no host");
  // `example.com.` is `example.com` to a resolver, and a different string to a
  // host comparison.
  if (host.endsWith(".")) throw new GuardedHttpsError("host must not end with a dot");
  if (isIP(host) !== 0 && !isPublicAddress(host)) {
    throw new GuardedHttpsError(`host "${host}" is not a public address`);
  }
  return url;
}

/**
 * The resolver the socket uses. The addresses it returns are the addresses
 * the socket dials, so a name cannot pass the check and then resolve again to
 * a private address. One non-public address rejects the whole answer.
 */
function guardedLookup(resolveAll: ResolveAll): LookupFunction {
  return (hostname, options, callback) => {
    resolveAll(hostname, { ...options, all: true }, (error, addresses) => {
      if (error) {
        callback(error, []);
        return;
      }
      if (addresses.length === 0 || addresses.some((entry) => !isPublicAddress(entry.address))) {
        callback(new GuardedHttpsError(`host "${hostname}" does not resolve to a public address`), []);
        return;
      }
      if (options.all) callback(null, addresses);
      else callback(null, addresses[0]!.address, addresses[0]!.family);
    });
  };
}

export function makeGuardedHttps(deps: {
  resolveAll?: ResolveAll;
  timeoutMs?: number;
  maxResponseBytes?: number;
} = {}): HttpsClient {
  const lookup = guardedLookup(deps.resolveAll ?? dns.lookup);
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxResponseBytes = deps.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;

  return (request) =>
    new Promise<GuardedResponse>((resolve, reject) => {
      let url: URL;
      try {
        url = assertGuardedUrl(request.url);
      } catch (error) {
        reject(error);
        return;
      }
      const req = https.request(
        {
          protocol: "https:",
          hostname: url.hostname.replace(/^\[|\]$/g, ""),
          port: url.port || 443,
          path: `${url.pathname}${url.search}`,
          method: request.method,
          headers: {
            ...request.headers,
            ...(request.body === undefined
              ? {}
              : { "content-length": String(Buffer.byteLength(request.body)) }),
          },
          lookup,
        },
        (response) => {
          const chunks: Buffer[] = [];
          let size = 0;
          response.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > maxResponseBytes) {
              fail(new GuardedHttpsError("response is too large"));
              return;
            }
            chunks.push(chunk);
          });
          response.on("error", fail);
          response.on("aborted", () => fail(new GuardedHttpsError("response was cut short")));
          response.on("end", () => {
            clearTimeout(deadline);
            resolve({
              status: response.statusCode ?? 0,
              ...(response.headers["content-type"] !== undefined
                ? { contentType: response.headers["content-type"] }
                : {}),
              body: Buffer.concat(chunks).toString("utf8"),
            });
          });
        },
      );
      // Rejects here, not through an event of the destroyed request: which
      // event a destroy emits depends on how far the exchange got. A settled
      // promise ignores the later calls.
      const fail = (error: Error): void => {
        clearTimeout(deadline);
        reject(error);
        req.destroy();
      };
      const deadline = setTimeout(() => fail(new GuardedHttpsError("request timed out")), timeoutMs);
      req.on("error", fail);
      req.end(request.body);
    });
}
