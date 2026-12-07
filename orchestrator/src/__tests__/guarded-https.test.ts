import { describe, expect, test } from "bun:test";
import type dns from "node:dns";

import {
  GuardedHttpsError,
  assertGuardedUrl,
  isPublicAddress,
  makeGuardedHttps,
} from "../integrations/guarded-https.ts";

describe("public address check", () => {
  test.each([
    "8.8.8.8",
    "142.250.72.14",
    "100.63.255.255", // just below carrier-grade NAT
    "100.128.0.0", // just above carrier-grade NAT
    "172.15.255.255",
    "172.32.0.0",
    "169.253.255.255",
    "223.255.255.255",
    "2606:4700:10::ac42:93f3",
    "2a00:1450:4001:81b::200e",
    "::ffff:8.8.8.8",
    "64:ff9b::8.8.8.8",
  ])("%s is public", (address) => {
    expect(isPublicAddress(address)).toBe(true);
  });

  test.each([
    // IPv4
    "0.0.0.0",
    "0.1.2.3",
    "10.0.0.1",
    "10.255.255.255",
    "100.64.0.1",
    "100.127.255.255",
    "127.0.0.1",
    "127.255.255.254",
    "169.254.169.254", // cloud metadata
    "169.254.0.1",
    "172.16.0.1",
    "172.31.255.255",
    "192.0.0.1",
    "192.0.2.1",
    "192.168.1.1",
    "198.18.0.1",
    "198.19.255.255",
    "198.51.100.1",
    "203.0.113.1",
    "224.0.0.1",
    "239.255.255.255",
    "240.0.0.1",
    "255.255.255.255",
    // IPv6
    "::",
    "::1",
    "fc00::1",
    "fd00:ec2::254", // cloud metadata over IPv6
    "fdff:ffff::1",
    "fe80::1",
    "fe80::1%eth0",
    "febf::1",
    "fec0::1",
    "ff02::1",
    "2001:db8::1",
    "2001::1", // Teredo
    "64:ff9b:1::1",
    // An IPv4 address inside an IPv6 one
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "::ffff:169.254.169.254",
    "::ffff:10.0.0.1",
    "::ffff:a9fe:a9fe",
    "::127.0.0.1",
    "::10.0.0.1",
    "64:ff9b::127.0.0.1",
    "64:ff9b::a9fe:a9fe",
    "2002:7f00:1::",
    "2002:a9fe:a9fe::1",
    "2002:c0a8:101::1",
    "::ffff:0:127.0.0.1",
    "::ffff:0:a9fe:a9fe",
    "100::1",
    "3fff::1",
    "192.88.99.1",
    // Not an address
    "",
    "localhost",
    "example.com",
    "1.2.3",
    "999.1.1.1",
  ])("%s is not public", (address) => {
    expect(isPublicAddress(address)).toBe(false);
  });
});

describe("guarded URL", () => {
  test("accepts an https URL with a host name or a public literal address", () => {
    expect(assertGuardedUrl("https://login.example.com/oauth2/token?x=1").hostname)
      .toBe("login.example.com");
    expect(() => assertGuardedUrl("https://8.8.8.8:8443/token")).not.toThrow();
    expect(() => assertGuardedUrl("https://[2606:4700:10::ac42:93f3]/token")).not.toThrow();
  });

  test.each([
    ["http://login.example.com/token", /must use https/],
    ["ftp://login.example.com/token", /must use https/],
    ["https://user:pass@login.example.com/token", /must not carry credentials/],
    ["https://user@login.example.com/token", /must not carry credentials/],
    ["https://login.example.com/to ken", /whitespace or control/],
    ["https://login.example.com/token\n", /whitespace or control/],
    ["https://login.exa\tmple.com/token", /whitespace or control/],
    [" https://login.example.com/token", /whitespace or control/],
    ["https://login.example.com/\u0000", /whitespace or control/],
    ["not a url", /whitespace or control/],
    ["nonsense", /invalid/],
    ["https://127.0.0.1/token", /not a public address/],
    ["https://169.254.169.254/latest/meta-data", /not a public address/],
    ["https://[::1]/token", /not a public address/],
    ["https://[::ffff:127.0.0.1]/token", /not a public address/],
    ["https://[fd00:ec2::254]/token", /not a public address/],
    // The URL parser normalises these to 127.0.0.1 before the check.
    ["https://2130706433/token", /not a public address/],
    ["https://0x7f.0.0.1/token", /not a public address/],
    ["https://127.1/token", /not a public address/],
  ])("rejects %s", (url, expected) => {
    expect(() => assertGuardedUrl(url)).toThrow(expected);
    expect(() => assertGuardedUrl(url)).toThrow(GuardedHttpsError);
  });
});

describe("guarded request", () => {
  type Answer = dns.LookupAddress[] | NodeJS.ErrnoException;

  /** A resolver that records each call and gives a fixed answer. */
  function resolver(answer: Answer) {
    const calls: Array<{ hostname: string; all: boolean }> = [];
    return {
      calls,
      resolveAll: (
        hostname: string,
        options: dns.LookupAllOptions,
        callback: (error: NodeJS.ErrnoException | null, addresses: dns.LookupAddress[]) => void,
      ) => {
        calls.push({ hostname, all: options.all });
        if (Array.isArray(answer)) callback(null, answer);
        else callback(answer, []);
      },
    };
  }

  const request = { url: "https://token.example.test/token", method: "POST" as const, body: "a=b" };

  // These go through the real `node:https` client: the socket consults the
  // guarded resolver, and a rejected answer ends the request before a connect.
  test.each([
    ["loopback", [{ address: "127.0.0.1", family: 4 }]],
    ["metadata", [{ address: "169.254.169.254", family: 4 }]],
    ["private", [{ address: "10.1.2.3", family: 4 }]],
    ["IPv4-mapped loopback", [{ address: "::ffff:127.0.0.1", family: 6 }]],
    ["unique local", [{ address: "fd00:ec2::254", family: 6 }]],
    ["one private among public", [
      { address: "8.8.8.8", family: 4 },
      { address: "10.0.0.5", family: 4 },
    ]],
    ["no address", []],
  ] as Array<[string, dns.LookupAddress[]]>)(
    "a name that resolves to %s is never dialled",
    async (_label, addresses) => {
      const { calls, resolveAll } = resolver(addresses);
      const https = makeGuardedHttps({ resolveAll, timeoutMs: 2000 });
      const failure = await https(request).catch((error: Error) => error);
      expect(failure).toBeInstanceOf(GuardedHttpsError);
      expect((failure as Error).message).toMatch(/does not resolve to a public address/);
      expect(calls).toEqual([{ hostname: "token.example.test", all: true }]);
    },
  );

  test("a resolver failure fails the request", async () => {
    const error = Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" });
    const { calls, resolveAll } = resolver(error);
    const https = makeGuardedHttps({ resolveAll, timeoutMs: 2000 });
    await expect(https(request)).rejects.toThrow(/ENOTFOUND/);
    expect(calls).toHaveLength(1);
  });

  test("a request that makes no progress fails at the deadline", async () => {
    const https = makeGuardedHttps({ resolveAll: () => {}, timeoutMs: 50 });
    const failure = await https(request).catch((error: Error) => error);
    expect(failure).toBeInstanceOf(GuardedHttpsError);
    expect((failure as Error).message).toBe("request timed out");
  });

  test("a rejected URL makes no lookup", async () => {
    const { calls, resolveAll } = resolver([{ address: "8.8.8.8", family: 4 }]);
    const https = makeGuardedHttps({ resolveAll });
    for (const url of [
      "http://token.example.test/token",
      "https://127.0.0.1/token",
      "https://[::ffff:169.254.169.254]/token",
      "https://user:pass@token.example.test/token",
    ]) {
      await expect(https({ url, method: "GET" })).rejects.toThrow(GuardedHttpsError);
    }
    expect(calls).toHaveLength(0);
  });
});
