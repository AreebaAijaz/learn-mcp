import { env } from "cloudflare:workers";

/**
 * Sealed confirmations for destructive or costly tools (clear_draft and
 * submit_draft here; step 16 uses the same pattern more widely).
 *
 * The server is stateless, so it can't remember "this user was asked to
 * confirm". Instead it hands the client a short code, and checks it when the
 * client comes back:
 *   - with elicitation: the code is the `requestState` of an input_required
 *     result, and the client sends it back with the user's answer;
 *   - without elicitation (the two-call fallback): the code is a
 *     confirmation_code the model passes on its second call, after the user
 *     said yes in the chat.
 *
 * The code passes through the client, so it is attacker-controlled on the way
 * back (spec: multi round-trip requests, server requirements). It is an
 * HMAC-SHA256 over the company, the user, the tool, the thing being confirmed
 * (the draft's id and version) and an expiry. A code made for one user,
 * company, tool or draft version is refused for any other.
 *
 * Why it looks like "LQ9ZK3T-7F2M…" and not like a token: the code carries
 * only the expiry and the MAC. Everything else it is bound to, the server
 * already knows when the code comes back (from the verified tenant and the
 * draft), so it recomputes the MAC instead of reading those values from the
 * code. That keeps it short, reveals no IDs, and avoids the JWT shape
 * (base64 "eyJ..." parts joined by dots) that ChatGPT's safety checks took for
 * a credential and blocked.
 */

/** How long a confirmation stays valid. */
export const CONFIRMATION_TTL_SECONDS = 600;

export interface ConfirmationScope {
  tool: string;
  orgId: string;
  userId: string;
  /** What exactly is confirmed, e.g. "<draftId>:<version>". */
  subject: string;
}

/** The MAC is cut to 128 bits: plenty for a code that lives 10 minutes and fits one draft version. */
const MAC_BYTES = 16;
/** Crockford's base32: digits and capitals without I, L, O or U, so a code is easy to read back. */
const BASE32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/** 26 base32 characters hold the 128-bit MAC. */
const MAC_CHARS = Math.ceil((MAC_BYTES * 8) / 5);
/** <expiry in base36>-<MAC in base32>, all capitals and digits. */
const CODE_SHAPE = new RegExp(`^([0-9A-Z]{1,10})-([${BASE32}]{${MAC_CHARS}})$`);

const encoder = new TextEncoder();

function base32(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

/**
 * The signing key: derived from BETTER_AUTH_SECRET with HKDF and its own
 * label, so it is never the same key Better Auth uses, and no new secret is
 * needed. Rotating BETTER_AUTH_SECRET invalidates open confirmations, which is fine.
 */
async function signingKey(): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey("raw", encoder.encode(env.BETTER_AUTH_SECRET), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: encoder.encode("learn-mcp-step-12"), info: encoder.encode("stockroom.confirmation.v2") },
    base,
    { name: "HMAC", hash: "SHA-256", length: 256 },
    false,
    ["sign"],
  );
}

/** The MAC over everything the code is bound to. A JSON array keeps the fields unambiguous. */
async function macFor(scope: ConfirmationScope, exp: number): Promise<string> {
  const message = JSON.stringify([scope.tool, scope.orgId, scope.userId, scope.subject, exp]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", await signingKey(), encoder.encode(message)));
  return base32(mac.slice(0, MAC_BYTES));
}

/** Makes the code for what the user is being asked to confirm. */
export async function sealConfirmation(scope: ConfirmationScope, now = Date.now()): Promise<string> {
  const exp = Math.floor(now / 1000) + CONFIRMATION_TTL_SECONDS;
  return `${exp.toString(36).toUpperCase()}-${await macFor(scope, exp)}`;
}

/**
 * True only if `code` was made by this server for exactly `expected`, and
 * hasn't expired. The MACs are compared in constant time.
 */
export async function confirmationMatches(code: unknown, expected: ConfirmationScope, now = Date.now()): Promise<boolean> {
  if (typeof code !== "string") return false;
  const match = CODE_SHAPE.exec(code.trim().toUpperCase());
  if (!match) return false;
  const exp = parseInt(match[1]!, 36);
  const nowSeconds = Math.floor(now / 1000);
  // Not expired, and not dated further ahead than this server ever issues.
  if (!(exp > nowSeconds && exp <= nowSeconds + CONFIRMATION_TTL_SECONDS)) return false;
  const want = encoder.encode(await macFor(expected, exp));
  const got = encoder.encode(match[2]!);
  return want.length === got.length && crypto.subtle.timingSafeEqual(want, got);
}
