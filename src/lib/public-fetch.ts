import { lookup as dnsLookup } from "node:dns";
import http from "node:http";
import https from "node:https";
import type { LookupFunction } from "node:net";

/**
 * True for addresses a fetch on behalf of the public must never reach: loopback, private networks,
 * link-local (cloud metadata at 169.254.169.254), carrier-grade NAT, multicast and reserved ranges.
 */
export function isBlockedAddress(ip: string) {
  const v4 = ip.replace(/^::ffff:/i, "");
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(v4);
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    return (
      a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0) ||
      (a === 198 && (b === 18 || b === 19))
    );
  }
  const v6 = ip.toLowerCase();
  return v6 === "::" || v6 === "::1" || /^f[cd]/.test(v6) || /^fe[89ab]/.test(v6) || /^ff/.test(v6) || /^64:ff9b:/.test(v6) || /^2001:db8:/.test(v6);
}

/** Resolves the host and refuses blocked addresses, at connect time, so DNS cannot be switched after a check. */
const guardedLookup: LookupFunction = (hostname, options, callback) => {
  dnsLookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err, "", 0);
    const list = addresses as { address: string; family: number }[];
    if (!list.length || list.some((a) => isBlockedAddress(a.address))) {
      return callback(Object.assign(new Error(`${hostname} points to a private address`), { code: "EBLOCKED" }), "", 0);
    }
    if ((options as { all?: boolean }).all) return (callback as unknown as (e: null, a: typeof list) => void)(null, list);
    callback(null, list[0]!.address, list[0]!.family);
  });
};

/**
 * A fetch for URLs that members of the public give us (the free Quick Check). Every connection is
 * checked against isBlockedAddress, redirects are never followed (the caller decides), and bodies are
 * cut off at maxBytes.
 */
export function publicFetch(maxBytes = 3_000_000): typeof fetch {
  return (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    if (url.protocol !== "https:" && url.protocol !== "http:") throw new TypeError("Only http and https are allowed.");
    const lib = url.protocol === "https:" ? https : http;
    return new Promise<Response>((resolve, reject) => {
      const req = lib.request(
        url,
        { method: init.method ?? "GET", headers: init.headers as Record<string, string>, lookup: guardedLookup, timeout: 10_000, ...(url.protocol === "https:" ? { servername: url.hostname } : {}) },
        (res) => {
          const chunks: Buffer[] = [];
          let size = 0;
          res.on("data", (c: Buffer) => {
            size += c.length;
            if (size > maxBytes) {
              res.destroy();
              return;
            }
            chunks.push(c);
          });
          const done = () => {
            const headers = new Headers();
            for (const [k, v] of Object.entries(res.headers)) {
              if (Array.isArray(v)) for (const x of v) headers.append(k, x);
              else if (v != null) headers.set(k, String(v));
            }
            const status = res.statusCode ?? 502;
            const body = status === 204 || status === 304 || init.method === "HEAD" ? null : Buffer.concat(chunks);
            resolve(new Response(body, { status, headers }));
          };
          res.on("end", done);
          res.on("close", done);
          res.on("error", reject);
        },
      );
      req.on("timeout", () => req.destroy(Object.assign(new Error("timed out"), { code: "ETIMEDOUT" })));
      req.on("error", reject);
      init.signal?.addEventListener("abort", () => req.destroy(new Error("aborted")));
      req.end();
    });
  }) as typeof fetch;
}
