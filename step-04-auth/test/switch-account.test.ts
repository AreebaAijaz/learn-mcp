import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { restartAuthorizeUrl } from "../src/pages";
import { Browser, finish, getClientId, nextUrl, queryOf, readClaims, startAuthorize } from "./helpers/oauth";

// "Signed in as … Not you? Use another account" on the consent and
// choose-company pages. The browser part (showing the email, the click) is
// plain page script; these tests check the server side it relies on, using
// the very function the pages run to build the restart URL.

const ORIGIN = "http://localhost:8787";
const AUTH = "/api/auth";
const RESOURCE = `${ORIGIN}/mcp`;

describe("restartAuthorizeUrl (the code the pages run)", () => {
  it("keeps the app's original request and drops Better Auth's signature fields", () => {
    const search =
      "?response_type=code&client_id=https%3A%2F%2Fchatgpt.com%2Foauth%2Fclient.json&redirect_uri=https%3A%2F%2Fchatgpt.com%2Fcb" +
      "&state=s1&code_challenge=abc&code_challenge_method=S256&resource=https%3A%2F%2Fexample.com%2Fmcp" +
      "&exp=123&ba_iat=456&ba_param=ba_iat&ba_param=ba_param&ba_pl=x&sig=SIGNATURE";
    const url = new URL(restartAuthorizeUrl(search, AUTH), ORIGIN);
    expect(url.pathname).toBe("/api/auth/oauth2/authorize");
    expect([...url.searchParams.keys()].sort()).toEqual(
      ["client_id", "code_challenge", "code_challenge_method", "redirect_uri", "resource", "response_type", "state"],
    );
    expect(url.searchParams.get("state")).toBe("s1");
    expect(url.searchParams.get("client_id")).toBe("https://chatgpt.com/oauth/client.json");
  });
});

describe("pages that show who is signed in", () => {
  for (const path of ["/consent", "/choose-company"]) {
    it(`${path} has the account line and the switch link`, async () => {
      const html = await (await exports.default.fetch(`${ORIGIN}${path}`, { headers: { host: "localhost:8787" } })).text();
      expect(html).toContain('id="account"');
      expect(html).toContain("Not you? Use another account");
      // The function's source really made it into the page's script.
      expect(html).toContain("const restartAuthorizeUrl = ");
      expect(html).toContain("/oauth2/authorize?");
    });
  }
});

describe("an app connecting again in a browser that is already signed in (the ChatGPT case)", () => {
  // First connection: sign up and consent, so the consent is remembered.
  async function connectedOnce() {
    const browser = new Browser();
    const client = await getClientId(browser);
    const first = await startAuthorize(client, RESOURCE);
    const toSignIn = await nextUrl(await browser.fetch(first.url));
    const email = `r-${crypto.randomUUID()}@example.com`;
    const signedUp = await browser.post("/sign-up/email", { name: "R", email, password: crypto.randomUUID(), oauth_query: queryOf(toSignIn) });
    const token = await finish(browser, client, signedUp.url, first.verifier, RESOURCE);
    return { browser, client, email, userId: readClaims(token).sub };
  }

  it("is asked who to continue as, instead of going straight through", async () => {
    const { browser, client } = await connectedOnce();
    const again = await startAuthorize(client, RESOURCE);
    const next = await nextUrl(await browser.fetch(again.url));
    // Before the fix this was the app's redirect with a code: no page at all.
    expect(new URL(next, ORIGIN).pathname).toBe("/choose-account");
  });

  it("Continue finishes as the signed-in user", async () => {
    const { browser, client, userId } = await connectedOnce();
    const again = await startAuthorize(client, RESOURCE);
    const next = await nextUrl(await browser.fetch(again.url));
    const afterContinue = (await browser.post("/oauth2/continue", { selected: true, oauth_query: queryOf(next) })).url;
    const token = await finish(browser, client, afterContinue, again.verifier, RESOURCE);
    expect(readClaims(token).sub).toBe(userId);
  });

  it("Use another account signs out and asks to sign in", async () => {
    const { browser, client } = await connectedOnce();
    const again = await startAuthorize(client, RESOURCE);
    const chooser = await nextUrl(await browser.fetch(again.url));
    expect((await browser.post("/sign-out", {})).success).toBe(true);
    const restart = restartAuthorizeUrl(new URL(chooser, ORIGIN).search, AUTH);
    const afterRestart = await nextUrl(await browser.fetch(`${ORIGIN}${restart}`));
    expect(new URL(afterRestart, ORIGIN).pathname).toBe("/sign-in");
  });

  it("the page shows the account and both buttons", async () => {
    const html = await (await exports.default.fetch(`${ORIGIN}/choose-account`, { headers: { host: "localhost:8787" } })).text();
    expect(html).toContain('id="who"');
    expect(html).toContain("Use another account");
    expect(html).toContain("Continue");
  });
});

describe("switching account in the middle of connecting", () => {
  it("signs the first account out and finishes the connection as the second one", async () => {
    const browser = new Browser();
    const client = await getClientId(browser);

    // Account A signs up, and reaches the consent page (like ChatGPT after Claude).
    const { url, verifier } = await startAuthorize(client, RESOURCE);
    const toSignIn = await nextUrl(await browser.fetch(url));
    const emailA = `a-${crypto.randomUUID()}@example.com`;
    const signedUp = await browser.post("/sign-up/email", { name: "A", email: emailA, password: crypto.randomUUID(), oauth_query: queryOf(toSignIn) });
    const consentUrl: string = signedUp.url;
    expect(new URL(consentUrl, ORIGIN).pathname).toBe("/consent");

    // What the page shows: who is signed in.
    const session = await (await browser.fetch(`${ORIGIN}${AUTH}/get-session`)).json<{ user: { email: string; id: string } }>();
    expect(session.user.email).toBe(emailA);

    // "Not you?": sign out, then restart from the app's original request.
    expect((await browser.post("/sign-out", {})).success).toBe(true);
    const restart = restartAuthorizeUrl(new URL(consentUrl, ORIGIN).search, AUTH);
    const afterRestart = await nextUrl(await browser.fetch(`${ORIGIN}${restart}`));
    expect(new URL(afterRestart, ORIGIN).pathname).toBe("/sign-in"); // asked to sign in again

    // Account B signs up and finishes. The app's PKCE verifier still works,
    // because the restart kept its original code_challenge.
    const emailB = `b-${crypto.randomUUID()}@example.com`;
    const signedUpB = await browser.post("/sign-up/email", { name: "B", email: emailB, password: crypto.randomUUID(), oauth_query: queryOf(afterRestart) });
    const token = await finish(browser, client, signedUpB.url, verifier, RESOURCE);
    const claims = readClaims(token);
    expect(claims.sub).not.toBe(session.user.id); // the token is B's, not A's

    const whoNow = await (await browser.fetch(`${ORIGIN}${AUTH}/get-session`)).json<{ user: { email: string } }>();
    expect(whoNow.user.email).toBe(emailB);
  });
});
