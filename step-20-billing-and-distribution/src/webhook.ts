import { env } from "cloudflare:workers";

// WEBHOOK DELIVERY for the MCP Events extension (step 15), following the
// extension's webhook rules (Standard Webhooks profile):
//
//   - the URL must be https, on the default port, with no user name or
//     password in it, and its host must NOT be a private, local or reserved
//     address: checked by name, as a literal IP, and by resolving the name
//     (DNS over HTTPS) and checking every address it returns. Checked when a
//     subscription is made AND before every delivery (a name can be pointed
//     somewhere else later). We check it ourselves rather than relying on the
//     platform to block internal addresses;
//   - redirects are never followed (redirect: "manual"; a 3xx is a failure);
//   - every request has a short timeout (5 seconds);
//   - every delivery is signed: webhook-signature: v1,<base64 HMAC-SHA256 of
//     "<webhook-id>.<webhook-timestamp>.<body>"> with the secret shared at
//     subscription ("whsec_" + base64 of 24 to 64 random bytes), so the
//     receiver can check it came from this server and wasn't changed;
//   - before the first delivery, the endpoint must prove it wants the events:
//     the server POSTs {"type":"verification","challenge":"<nonce>"} and the
//     endpoint answers 2xx with {"challenge":"<nonce>"}.
//
// The network calls go through a Transport (fetch + DNS), so tests can stand
// in for the outside world without opening real connections.

export const WEBHOOK_TIMEOUT_MS = 5_000;
/** A delivery body is a few hundred bytes; refuse to sign anything huge. */
const MAX_BODY_BYTES = 256 * 1024;

export interface Transport {
  fetch(url: string, init: RequestInit): Promise<Response>;
  /** Every A and AAAA address the host name resolves to (empty if none). */
  resolve(host: string): Promise<string[]>;
}

/** Why a URL or a delivery was refused, in the extension's lastError words where they fit. */
export type DeliveryError = "connection_refused" | "timeout" | "tls_error" | "http_4xx" | "http_5xx" | "challenge_failed" | "redirect" | "blocked_address";

// --- The URL guard -------------------------------------------------------------------

const BLOCKED_NAMES = /(^|\.)(localhost|local|localdomain|internal|intranet|lan|home|corp|private|home\.arpa|invalid|test|example|onion)$/i;

function ipv4Parts(host: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  return parts.every((p) => p <= 255) ? parts : null;
}

/** True for IPv4 addresses that are not globally routable (IANA special-purpose registry). */
function isPrivateIpv4([a, b, c]: number[]): boolean {
  return (
    a === 0 || // "this network"
    a === 10 || // private
    (a === 100 && b! >= 64 && b! <= 127) || // carrier-grade NAT
    a === 127 || // loopback
    (a === 169 && b === 254) || // link-local (cloud metadata lives here)
    (a === 172 && b! >= 16 && b! <= 31) || // private
    (a === 192 && b === 0 && (c === 0 || c === 2)) || // IETF protocol, documentation
    (a === 192 && b === 88 && c === 99) || // 6to4 relay
    (a === 192 && b === 168) || // private
    (a === 198 && (b === 18 || b === 19)) || // benchmarking
    (a === 198 && b === 51 && c === 100) || // documentation
    (a === 203 && b === 0 && c === 113) || // documentation
    a! >= 224 // multicast, reserved, broadcast
  );
}

/** Expands an IPv6 address to its 8 groups, or null if it isn't one. */
function ipv6Groups(host: string): number[] | null {
  let h = host.replace(/^\[|\]$/g, "").toLowerCase();
  if (!h.includes(":")) return null;
  // An embedded IPv4 tail (::ffff:10.0.0.1) becomes two groups.
  const v4 = /(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(h);
  if (v4) {
    const p = ipv4Parts(v4[1]!);
    if (!p) return null;
    h = h.slice(0, -v4[1]!.length) + `${((p[0]! << 8) | p[1]!).toString(16)}:${((p[2]! << 8) | p[3]!).toString(16)}`;
  }
  const halves = h.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const groups = [...head, ...Array(halves.length === 2 ? missing : 0).fill("0"), ...tail];
  if (groups.length !== 8 || !groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.map((g) => parseInt(g, 16));
}

function isPrivateIpv6(g: number[]): boolean {
  const allZeroUntil = (n: number) => g.slice(0, n).every((x) => x === 0);
  if (allZeroUntil(7) && (g[7] === 0 || g[7] === 1)) return true; // :: and ::1
  if (allZeroUntil(5) && g[5] === 0xffff) return isPrivateIpv4([g[6]! >> 8, g[6]! & 255, g[7]! >> 8, g[7]! & 255]); // IPv4-mapped
  if (g[0] === 0x64 && g[1] === 0xff9b) return true; // NAT64
  if ((g[0]! & 0xfe00) === 0xfc00) return true; // unique local
  if ((g[0]! & 0xffc0) === 0xfe80) return true; // link-local
  if ((g[0]! & 0xff00) === 0xff00) return true; // multicast
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // documentation
  if (g[0] === 0x2001 && g[1]! < 0x0200) return true; // IETF protocol assignments (Teredo etc.)
  if (g[0] === 0x2002) return true; // 6to4
  if (g[0] === 0x0100 && allZeroUntil(0) && g[1] === 0 && g[2] === 0 && g[3] === 0) return true; // discard-only
  return false;
}

/** True if `address` (an IPv4 or IPv6 literal) is not a public, globally routable address. */
export function isPrivateAddress(address: string): boolean {
  const v4 = ipv4Parts(address);
  if (v4) return isPrivateIpv4(v4);
  const v6 = ipv6Groups(address);
  if (v6) return isPrivateIpv6(v6);
  return true; // not an address we can read: refuse
}

export type UrlCheck = { ok: true; url: URL } | { ok: false; reason: string };

/** The checks that need no network: scheme, port, credentials, host name, literal IPs. */
export function checkWebhookUrlShape(raw: string): UrlCheck {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: "The webhook URL is not a valid URL." };
  }
  if (url.protocol !== "https:") return { ok: false, reason: "The webhook URL must start with https://." };
  if (url.username || url.password) return { ok: false, reason: "The webhook URL must not contain a user name or password." };
  if (url.port !== "") return { ok: false, reason: "The webhook URL must use the default https port (443)." };
  if (raw.length > 500) return { ok: false, reason: "The webhook URL is longer than 500 characters." };
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (ipv4Parts(host) || host.startsWith("[")) {
    return isPrivateAddress(host) ? { ok: false, reason: "The webhook URL points to a private, local or reserved address." } : { ok: true, url };
  }
  // A bare number or hex host (http://2130706433/ is 127.0.0.1) is not a name.
  if (/^[0-9.]+$/.test(host) || /^0x/i.test(host)) return { ok: false, reason: "The webhook URL's host is not a valid name." };
  if (!host.includes(".") || BLOCKED_NAMES.test(host)) return { ok: false, reason: "The webhook URL's host is a local or reserved name." };
  return { ok: true, url };
}

/** All the checks, including resolving the name and checking every address. */
export async function checkWebhookUrl(raw: string, transport: Transport = defaultTransport()): Promise<UrlCheck> {
  const shape = checkWebhookUrlShape(raw);
  if (!shape.ok) return shape;
  const host = shape.url.hostname.toLowerCase();
  if (ipv4Parts(host) || host.startsWith("[")) return shape;
  let addresses: string[];
  try {
    addresses = await transport.resolve(host);
  } catch {
    return { ok: false, reason: "The webhook URL's host name could not be resolved." };
  }
  if (addresses.length === 0) return { ok: false, reason: "The webhook URL's host name could not be resolved." };
  if (addresses.some(isPrivateAddress)) return { ok: false, reason: "The webhook URL's host resolves to a private, local or reserved address." };
  return shape;
}

// --- Signing (Standard Webhooks) -------------------------------------------------------

const encoder = new TextEncoder();
/** "whsec_" + base64 of 24 to 64 bytes (extension spec). */
const SECRET_SHAPE = /^whsec_([A-Za-z0-9+/]+={0,2})$/;

function fromBase64(b64: string): Uint8Array {
  const bin = atob(b64);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

function toBase64(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

/** The secret's key bytes, or null if it isn't a valid whsec_ secret. */
export function secretBytes(secret: string): Uint8Array | null {
  const m = SECRET_SHAPE.exec(secret);
  if (!m) return null;
  try {
    const bytes = fromBase64(m[1]!);
    return bytes.length >= 24 && bytes.length <= 64 ? bytes : null;
  } catch {
    return null;
  }
}

/** A new random signing secret (32 bytes), for the plain subscribe tool. */
export function newWebhookSecret(): string {
  return `whsec_${toBase64(crypto.getRandomValues(new Uint8Array(32)))}`;
}

async function hmac(secret: string, content: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", secretBytes(secret)!, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return toBase64(new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(content))));
}

/** The three Standard Webhooks headers for one delivery. */
export async function signDelivery(secret: string, messageId: string, body: string, nowSeconds = Math.floor(Date.now() / 1000)): Promise<Record<string, string>> {
  const timestamp = String(nowSeconds);
  return {
    "webhook-id": messageId,
    "webhook-timestamp": timestamp,
    "webhook-signature": `v1,${await hmac(secret, `${messageId}.${timestamp}.${body}`)}`,
  };
}

/**
 * The RECEIVER's side, for anyone writing an endpoint (and for the tests):
 * true only if one of the signatures in `webhook-signature` matches the raw
 * body, and the timestamp is within five minutes. Compare in constant time.
 */
export async function verifyDelivery(secret: string, headers: Record<string, string | null | undefined>, rawBody: string, nowSeconds = Math.floor(Date.now() / 1000)): Promise<boolean> {
  const id = headers["webhook-id"];
  const ts = headers["webhook-timestamp"];
  const sigs = headers["webhook-signature"];
  if (!id || !ts || !sigs || !secretBytes(secret)) return false;
  const t = Number(ts);
  if (!Number.isInteger(t) || Math.abs(nowSeconds - t) > 300) return false;
  const want = encoder.encode(await hmac(secret, `${id}.${ts}.${rawBody}`));
  for (const part of sigs.split(" ")) {
    const [version, sig] = part.split(",", 2);
    if (version !== "v1" || !sig) continue;
    const got = encoder.encode(sig);
    if (got.length === want.length && crypto.subtle.timingSafeEqual(got, want)) return true;
  }
  return false;
}

// --- Sending -------------------------------------------------------------------------

export type SendResult = { ok: true; status: number; body: string } | { ok: false; error: DeliveryError; status?: number };

/** One POST with the guards: re-checked URL, no redirects, a timeout. */
async function post(url: string, body: string, headers: Record<string, string>, transport: Transport): Promise<SendResult> {
  if (encoder.encode(body).length > MAX_BODY_BYTES) return { ok: false, error: "http_4xx" };
  const checked = await checkWebhookUrl(url, transport);
  if (!checked.ok) return { ok: false, error: "blocked_address" };
  let response: Response;
  try {
    response = await transport.fetch(checked.url.toString(), {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": "stockroom-events/1", ...headers },
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
    });
  } catch (err) {
    const name = err instanceof Error ? err.name : "";
    return { ok: false, error: name === "TimeoutError" || name === "AbortError" ? "timeout" : "connection_refused" };
  }
  if (response.status >= 300 && response.status < 400) return { ok: false, error: "redirect", status: response.status };
  if (response.status >= 400) return { ok: false, error: response.status >= 500 ? "http_5xx" : "http_4xx", status: response.status };
  // Read at most a little of the answer: only the challenge reply matters.
  const text = (await response.text().catch(() => "")).slice(0, 2000);
  return { ok: true, status: response.status, body: text };
}

/**
 * The verification handshake, before a subscription's first delivery. The
 * endpoint must echo the single-use challenge. Signed like a delivery, so a
 * careful receiver can check it too.
 */
export async function verifyEndpoint(url: string, secret: string, transport: Transport = defaultTransport()): Promise<{ ok: true } | { ok: false; error: DeliveryError }> {
  const challenge = crypto.randomUUID();
  const body = JSON.stringify({ type: "verification", challenge });
  const headers = await signDelivery(secret, `msg_verification_${challenge.replaceAll("-", "").slice(0, 16)}`, body);
  const sent = await post(url, body, headers, transport);
  if (!sent.ok) return sent;
  let echoed: unknown;
  try {
    echoed = (JSON.parse(sent.body) as { challenge?: unknown }).challenge;
  } catch {
    return { ok: false, error: "challenge_failed" };
  }
  const a = encoder.encode(String(echoed ?? ""));
  const b = encoder.encode(challenge);
  return a.length === b.length && crypto.subtle.timingSafeEqual(a, b) ? { ok: true } : { ok: false, error: "challenge_failed" };
}

/** Delivers one signed envelope (an EventOccurrence, or a gap/terminated control envelope). */
export async function deliver(
  url: string,
  secret: string,
  messageId: string,
  subscriptionId: string,
  envelope: Record<string, unknown>,
  transport: Transport = defaultTransport(),
): Promise<SendResult> {
  const body = JSON.stringify(envelope);
  const headers = { ...(await signDelivery(secret, messageId, body)), "X-MCP-Subscription-Id": subscriptionId };
  return post(url, body, headers, transport);
}

// --- Transports ------------------------------------------------------------------------

/** Resolves A and AAAA records with Cloudflare's DNS over HTTPS (JSON API). */
async function resolveWithDoh(host: string): Promise<string[]> {
  const out: string[] = [];
  for (const type of ["A", "AAAA"]) {
    const response = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=${type}`, {
      headers: { accept: "application/dns-json" },
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`DNS lookup failed (${response.status})`);
    const json = (await response.json()) as { Answer?: Array<{ type: number; data: string }> };
    for (const a of json.Answer ?? []) if (a.type === 1 || a.type === 28) out.push(a.data);
  }
  return out;
}

const realTransport: Transport = { fetch: (url, init) => fetch(url, init), resolve: resolveWithDoh };

/**
 * TESTS ONLY (WEBHOOK_TRANSPORT = "test", set by vitest.config.ts and never in
 * wrangler.jsonc): a pretend Internet, so the tests open no real connections.
 * Hosts: anything.example.net resolves to a public address, except
 * internal.example.net (10.0.0.5). Paths on any host:
 *   /ok        echoes the challenge, accepts deliveries (200)
 *   /no-echo   answers 200 without the challenge
 *   /fail      echoes the challenge, answers deliveries with 500
 *   /slow      echoes the challenge, never answers deliveries in time
 *   /redirect  answers everything with 302
 */
export const testTransport: Transport = {
  async resolve(host) {
    if (host === "internal.example.net") return ["10.0.0.5"];
    if (host === "v6-internal.example.net") return ["fd00::1"];
    if (host.endsWith(".example.net")) return ["93.184.215.14"];
    return [];
  },
  async fetch(url, init) {
    const { pathname } = new URL(url);
    const body = JSON.parse(String(init.body ?? "{}")) as { type?: string; challenge?: string };
    const echo = () => Response.json({ challenge: body.challenge });
    if (pathname === "/redirect") return new Response(null, { status: 302, headers: { location: "https://169.254.169.254/" } });
    if (body.type === "verification") return pathname === "/no-echo" ? new Response("ok") : echo();
    if (pathname === "/fail") return new Response("boom", { status: 500 });
    if (pathname === "/slow") {
      // Wait for the caller's timeout to abort us.
      return new Promise<Response>((_, reject) => {
        init.signal?.addEventListener("abort", () => reject(Object.assign(new Error("timed out"), { name: "TimeoutError" })));
      });
    }
    return new Response("ok");
  },
};

export function defaultTransport(): Transport {
  return env.WEBHOOK_TRANSPORT === "test" ? testTransport : realTransport;
}
