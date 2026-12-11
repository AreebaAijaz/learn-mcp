/**
 * Step 16: our own second check of the access token's claims (defence in
 * depth, book lesson 18.4). requireMcpAuth has already verified the signature,
 * issuer, audience and expiry; this repeats the three claim checks with our own
 * code, so a library update or a changed option can't silently let through a
 * token issued for another server, by another issuer, or one that expired.
 *
 * It never logs or returns the token or its claims, only a fixed reason.
 */
export interface ExpectedToken {
  /** This server's issuer: <origin>/api/auth. */
  issuer: string;
  /** This server's /mcp URL, exactly. A token for any other URL (step 15's, another server's) is refused. */
  audience: string;
  /** Seconds since the epoch; a parameter so tests can move the clock. */
  nowSeconds?: number;
}

export type TokenCheck = { ok: true } | { ok: false; reason: "issuer" | "audience" | "expired" };

export function checkTokenClaims(claims: Record<string, unknown>, expected: ExpectedToken): TokenCheck {
  const now = expected.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (claims.iss !== expected.issuer) return { ok: false, reason: "issuer" };
  // RFC 7519: aud is a string or an array of strings. It must name this
  // server's /mcp, and anything else it names must be on this same origin
  // (Better Auth may add its own userinfo URL), so a token that is also valid
  // for another server is refused.
  const aud = claims.aud;
  const audiences = typeof aud === "string" ? [aud] : Array.isArray(aud) ? aud : [];
  const origin = new URL(expected.audience).origin;
  const sameOrigin = (a: unknown) => typeof a === "string" && URL.canParse(a) && new URL(a).origin === origin;
  if (!audiences.includes(expected.audience) || !audiences.every(sameOrigin)) return { ok: false, reason: "audience" };
  if (typeof claims.exp !== "number" || claims.exp <= now) return { ok: false, reason: "expired" };
  return { ok: true };
}

/** The words a client and its user see for each refusal. Never the claim values. */
export const TOKEN_REFUSALS: Record<"issuer" | "audience" | "expired", string> = {
  issuer: "The access token was not issued by this server's sign-in service. Connect again.",
  audience: "The access token was issued for another server, not this one. Connect again to get a token for this server.",
  expired: "The access token has expired. Connect again or refresh it.",
};
