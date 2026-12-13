import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";

/**
 * The network transport for Client ID Metadata Documents (CIMD) on Workers.
 *
 * With CIMD, a client such as ChatGPT says "my client_id is
 * https://chatgpt.com/oauth/client.json", and our auth server FETCHES that
 * URL. Anyone can type any URL there, so this fetcher is a classic server-side
 * request forgery (SSRF) risk: an attacker could point it at an internal
 * address and make our server request it. Better Auth only ships a fetcher for
 * Node, so on Workers we supply our own, with these rules:
 *
 *  1. HTTPS only, no user:password in the URL.
 *  2. Refuse local and private hosts: localhost, loopback (127.x, ::1),
 *     private ranges (10.x, 172.16-31.x, 192.168.x, fc00::/7), link-local
 *     (169.254.x, which includes the cloud metadata address, and fe80::/10)
 *     and other special-use ranges. We check the host as written AND every
 *     address its name resolves to, so a public-looking name that points at
 *     127.0.0.1 is refused too.
 *  3. Never follow redirects (301, 302, 303, 307, 308): a redirect could send
 *     the request somewhere rule 2 would have refused. 304 Not Modified is not
 *     a redirect, and Better Auth relies on it when it revalidates a cached
 *     document with If-None-Match, so it is let through.
 *  4. A time limit and a size limit, so a slow or huge answer can't tie us up.
 *
 * Limit to know: Workers can't pin the connection to the address we checked
 * (Node can), so a DNS answer could change between our lookup and the fetch.
 * Workers' outbound fetch also can't reach private networks or the machine's
 * own loopback, which covers that gap in production; the checks here make the
 * rule explicit, testable, and safe under `wrangler dev` too.
 */

/** Resolves a host name to its IP addresses (IPv4 and IPv6). */
export type ResolveHost = (hostname: string) => Promise<string[]>;

export interface CimdFetchOptions {
  /** The fetch to use. Tests pass a fake; production uses the global fetch. */
  fetch?: typeof fetch;
  /** How to resolve a name to addresses. Defaults to DNS over HTTPS (1.1.1.1). */
  resolve?: ResolveHost;
  /** Give up after this many milliseconds. */
  timeoutMs?: number;
  /** Refuse documents larger than this many bytes. */
  maxBytes?: number;
}

/** Thrown for every refused request, with a message that says why. */
export class CimdFetchError extends Error {
  override name = "CimdFetchError";
}

/** Builds the fetcher that cimd({ fetchClientMetadataResource }) calls. */
export function createCimdFetcher(options: CimdFetchOptions = {}): ClientMetadataResourceFetch {
  const doFetch = options.fetch ?? fetch;
  const resolve = options.resolve ?? resolveWithDnsOverHttps(doFetch);
  const timeoutMs = options.timeoutMs ?? 5_000;
  const maxBytes = options.maxBytes ?? 64 * 1024;

  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));

    if (url.protocol !== "https:") throw new CimdFetchError(`Refused ${url.href}: only https URLs are allowed.`);
    if (url.username || url.password) throw new CimdFetchError("Refused: the URL must not contain credentials.");

    // The URL class normalises the host for us: "127.1" and "0x7f.0.0.1" both
    // become "127.0.0.1", and IPv6 hosts come back in [brackets].
    const host = url.hostname.toLowerCase();
    const blockedHost = describeBlockedHost(host);
    if (blockedHost) throw new CimdFetchError(`Refused ${host}: ${blockedHost}.`);

    // A name (not an IP) could still point at a private address, so look it up.
    if (!isIpLiteral(host)) {
      const addresses = await resolve(host);
      if (addresses.length === 0) throw new CimdFetchError(`Refused ${host}: the name does not resolve.`);
      for (const address of addresses) {
        const reason = describeBlockedIp(address);
        if (reason) throw new CimdFetchError(`Refused ${host}: it resolves to ${address}, ${reason}.`);
      }
    }

    const response = await doFetch(url.href, {
      ...init,
      method: "GET",
      // "manual" hands us the 3xx instead of following it.
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });

    // Every 3xx except 304 is refused: 301, 302, 303, 307 and 308, and any odd one.
    if (response.status >= 300 && response.status < 400 && response.status !== 304) {
      throw new CimdFetchError(`Refused ${url.href}: it answered with a redirect (${response.status}), and redirects are never followed.`);
    }

    const declaredLength = Number(response.headers.get("content-length") ?? "0");
    if (declaredLength > maxBytes) {
      throw new CimdFetchError(`Refused ${url.href}: the document is ${declaredLength} bytes, over the ${maxBytes}-byte limit.`);
    }
    if (response.status === 304 || response.body === null) return response;

    // content-length can be missing or wrong, so count the bytes as well.
    const body = await readAtMost(response, maxBytes);
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
  };
}

async function readAtMost(response: Response, maxBytes: number): Promise<Uint8Array> {
  const reader = response.body!.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new CimdFetchError(`Refused: the document is over the ${maxBytes}-byte limit.`);
    }
    chunks.push(value);
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

// --- Host and address checks --------------------------------------------------

/** Why a host (as written in the URL) is refused, or null if it is allowed. */
export function describeBlockedHost(host: string): string | null {
  const name = host.replace(/\.$/, "");
  if (name === "localhost" || name.endsWith(".localhost")) return "localhost is a local address";
  if (name.endsWith(".local") || name.endsWith(".internal") || name.endsWith(".home.arpa")) {
    return "it is a local network name";
  }
  if (isIpLiteral(name)) return describeBlockedIp(name);
  return null;
}

function isIpLiteral(host: string): boolean {
  return host.startsWith("[") || /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":");
}

/** Why an IP address is refused, or null if it is a public address. */
export function describeBlockedIp(address: string): string | null {
  const ip = address.replace(/^\[|\]$/g, "").toLowerCase();
  if (ip.includes(":")) return describeBlockedIpv6(ip);
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) return "it is not a valid IP address";
  const [a, b] = parts as [number, number, number, number];
  if (a === 127) return "a loopback address (127.0.0.0/8)";
  if (a === 10) return "a private address (10.0.0.0/8)";
  if (a === 192 && b === 168) return "a private address (192.168.0.0/16)";
  if (a === 172 && b >= 16 && b <= 31) return "a private address (172.16.0.0/12)";
  if (a === 169 && b === 254) return "a link-local address (169.254.0.0/16), which includes cloud metadata services";
  if (a === 0) return "an unspecified address (0.0.0.0/8)";
  if (a === 100 && b >= 64 && b <= 127) return "a shared carrier-grade NAT address (100.64.0.0/10)";
  if (a === 192 && b === 0 && parts[2] === 0) return "a special-use address (192.0.0.0/24)";
  if (a === 198 && (b === 18 || b === 19)) return "a benchmarking address (198.18.0.0/15)";
  if (a >= 224) return "a multicast or reserved address (224.0.0.0 and above)";
  return null;
}

function describeBlockedIpv6(ip: string): string | null {
  if (ip === "::") return "an unspecified address (::)";
  if (ip === "::1") return "a loopback address (::1)";
  // IPv4-mapped (::ffff:10.0.0.1, or ::ffff:a00:1 after normalising): check the IPv4 part.
  const mapped = ip.match(/^::ffff:(.+)$/);
  if (mapped) {
    const rest = mapped[1]!;
    if (rest.includes(".")) return describeBlockedIp(rest);
    const [hi, lo] = rest.split(":").map((h) => parseInt(h, 16));
    if (hi !== undefined && lo !== undefined && !Number.isNaN(hi) && !Number.isNaN(lo)) {
      return describeBlockedIp(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
    }
    return "an IPv4-mapped address that could not be checked";
  }
  const first = parseInt(ip.split(":")[0] || "0", 16);
  if ((first & 0xfe00) === 0xfc00) return "a private address (fc00::/7)";
  if ((first & 0xffc0) === 0xfe80) return "a link-local address (fe80::/10)";
  if ((first & 0xff00) === 0xff00) return "a multicast address (ff00::/8)";
  return null;
}

// --- DNS over HTTPS -------------------------------------------------------------

interface DohAnswer {
  Answer?: { type: number; data: string }[];
}

/**
 * Looks a name up with Cloudflare's public DNS-over-HTTPS service, because
 * Workers have no DNS API. Asks for A (IPv4) and AAAA (IPv6) records and
 * returns the addresses; CNAME entries are skipped, since the final addresses
 * are what matter.
 */
function resolveWithDnsOverHttps(doFetch: typeof fetch): ResolveHost {
  return async (hostname) => {
    const lookups = (["A", "AAAA"] as const).map(async (type) => {
      const response = await doFetch(
        `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(hostname)}&type=${type}`,
        { headers: { accept: "application/dns-json" }, signal: AbortSignal.timeout(3_000) },
      );
      if (!response.ok) throw new CimdFetchError(`Refused ${hostname}: the DNS lookup failed (${response.status}).`);
      const json = (await response.json()) as DohAnswer;
      return (json.Answer ?? []).filter((a) => a.type === 1 || a.type === 28).map((a) => a.data);
    });
    return (await Promise.all(lookups)).flat();
  };
}
