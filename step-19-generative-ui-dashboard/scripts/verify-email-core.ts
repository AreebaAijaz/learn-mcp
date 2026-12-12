// The logic behind `npm run admin:verify-email`, kept free of Node-only APIs so
// the tests run the exact SQL the script runs.
//
// WHY THIS EXISTS: an invitation may be accepted only by a signed-in user whose
// email matches it AND is verified (organization({ requireEmailVerificationOnInvitation })
// in src/auth.ts). This server sends no email yet, so nobody who signs up with
// email and password is ever verified. Until an email sender is added, the
// operator confirms an invitee's address out of band (a call, the client's
// HR list) and marks it verified with this script. TENANCY.md records the limit.

/** A plain address: no quotes, spaces, semicolons or backslashes can reach the SQL. */
const EMAIL = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,190}\.[A-Za-z]{2,24}$/;

/**
 * The one statement the script runs. `wrangler d1 execute --command` takes no
 * parameters, so the address is checked against EMAIL first and then quoted;
 * the pattern alone already rules out a quote.
 */
export function verifyEmailSql(email: string): string {
  const normalized = email.trim().toLowerCase();
  if (!EMAIL.test(normalized)) throw new Error(`"${email}" is not a plain email address.`);
  return `UPDATE "user" SET "emailVerified" = 1, "updatedAt" = CURRENT_TIMESTAMP WHERE lower("email") = '${normalized}'`;
}
