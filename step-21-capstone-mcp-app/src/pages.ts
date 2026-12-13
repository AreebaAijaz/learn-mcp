import { AUTH_BASE_PATH, PAGES } from "./auth";

/**
 * The three pages of the OAuth sign-in flow, plus the invitation page, as
 * plain HTML (choice 5).
 * Better Auth is headless: it decides WHEN to show a page and redirects the
 * browser there with a signed query (?client_id=…&sig=…); the page sends that
 * query back as `oauth_query`, so Better Auth can carry on where it left off.
 *
 * The pages are static. Anything from the server (company names, emails,
 * errors) is put in with textContent, never innerHTML, so it can't inject markup.
 */

/**
 * "Not you? Use another account": the URL that restarts the sign-in from the
 * top, for the same AI app.
 *
 * The page's query holds the app's original authorize request (client_id,
 * redirect_uri, state, PKCE challenge, resource) plus Better Auth's signature
 * fields (sig, exp, ba_*). We drop the signature fields and send the original
 * request back to /oauth2/authorize. With nobody signed in any more, Better
 * Auth shows the sign-in page, and the app still gets its code at the end,
 * because its state and PKCE challenge are unchanged.
 *
 * This function runs in the BROWSER: its source is copied into the pages'
 * script below, so it must use nothing but standard web APIs. It's exported
 * so the tests can check the exact code the pages run.
 */
export function restartAuthorizeUrl(search: string, authBasePath: string): string {
  const params = new URLSearchParams(search);
  for (const name of [...params.keys()]) {
    if (name === "sig" || name === "exp" || name.startsWith("ba_")) params.delete(name);
  }
  return authBasePath + "/oauth2/authorize?" + params.toString();
}

const STYLE = `
  :root { color-scheme: light dark; font-family: system-ui, sans-serif; }
  body { max-width: 26rem; margin: 3rem auto; padding: 0 1rem; line-height: 1.5; }
  h1 { font-size: 1.4rem; } label { display: block; margin-top: .8rem; }
  input, button { font: inherit; width: 100%; padding: .55rem; margin-top: .25rem; box-sizing: border-box; }
  button { margin-top: 1rem; cursor: pointer; } .row { display: flex; gap: .5rem; }
  .muted { opacity: .7; font-size: .9rem; } #error { color: #c62828; min-height: 1.5em; }
  code { word-break: break-all; }
`;

/**
 * Shared browser code: send the signed query with every POST, follow the
 * redirect Better Auth answers with, and show errors.
 */
const SCRIPT = `
  const AUTH = ${JSON.stringify(AUTH_BASE_PATH)};
  const oauthQuery = location.search.slice(1);
  const errorBox = () => document.getElementById("error");
  function showError(message) { errorBox().textContent = message; }
  async function call(path, body, method = "POST") {
    const response = await fetch(AUTH + path, {
      method,
      credentials: "same-origin",
      headers: method === "POST" ? { "content-type": "application/json" } : {},
      body: method === "POST" ? JSON.stringify({ ...body, oauth_query: oauthQuery || undefined }) : undefined,
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.message || data.error_description || data.error || "Something went wrong (" + response.status + ").");
    return data;
  }
  function follow(data) {
    const next = data.url || data.redirect_uri || data.redirectURI;
    if (next) { location.href = next; return true; }
    return false;
  }

  // Who is signed in, on the pages that have an #account line, so nobody
  // connects an AI app to the wrong account without noticing.
  const restartAuthorizeUrl = ${restartAuthorizeUrl.toString()};
  async function showAccount() {
    const box = document.getElementById("account");
    if (!box) return;
    const response = await fetch(AUTH + "/get-session", { credentials: "same-origin" });
    const session = await response.json().catch(() => null);
    if (!session || !session.user) return;
    document.getElementById("who").textContent = session.user.email;
    box.hidden = false;
  }
  async function useAnotherAccount(event) {
    event.preventDefault();
    showError("");
    try {
      // Sign out of THIS server only (not Claude or ChatGPT), then start over.
      const response = await fetch(AUTH + "/sign-out", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      if (!response.ok) throw new Error("Could not sign out (" + response.status + "). Try again.");
      location.href = restartAuthorizeUrl(location.search, AUTH);
    } catch (error) { showError(error.message); }
  }
  addEventListener("DOMContentLoaded", () => {
    const link = document.getElementById("switch");
    if (link) link.addEventListener("click", useAnotherAccount);
    showAccount();
  });
`;

/** The "Signed in as … Not you?" line, shown once the page knows who it is. */
const ACCOUNT_LINE = `<p id="account" class="muted" hidden>Signed in as <strong id="who"></strong>.
<a href="#" id="switch">Not you? Use another account</a></p>`;

function page(title: string, body: string, script: string): Response {
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · Stockroom sales</title><style>${STYLE}</style></head>
<body>${body}<p id="error" role="alert"></p>
<script>${SCRIPT}${script}</script></body></html>`;
  return new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      // The pages only talk to our own origin, and nobody may frame them
      // (framing a consent page is how clickjacking tricks people into "Allow").
      "content-security-policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      "x-frame-options": "DENY",
      "referrer-policy": "no-referrer",
      "cache-control": "no-store",
    },
  });
}

function signInPage(): Response {
  return page(
    "Sign in",
    `<h1>Sign in to Stockroom sales</h1>
<p class="muted">An AI app wants to connect to your company's sales data. Sign in, or create an account.</p>
<form id="form">
  <label id="nameRow" hidden>Your name <input name="name" autocomplete="name" maxlength="100"></label>
  <label>Email <input name="email" type="email" autocomplete="email" required maxlength="200"></label>
  <label>Password <input name="password" type="password" autocomplete="current-password" required minlength="10" maxlength="128"></label>
  <button id="submit" type="submit">Sign in</button>
</form>
<p class="muted"><a href="#" id="toggle">New here? Create an account</a></p>`,
    `
  let creating = false;
  document.getElementById("toggle").addEventListener("click", (event) => {
    event.preventDefault();
    creating = !creating;
    document.getElementById("nameRow").hidden = !creating;
    document.getElementById("submit").textContent = creating ? "Create account" : "Sign in";
    event.target.textContent = creating ? "Have an account? Sign in" : "New here? Create an account";
  });
  document.getElementById("form").addEventListener("submit", async (event) => {
    event.preventDefault();
    showError("");
    const form = new FormData(event.target);
    const email = String(form.get("email")), password = String(form.get("password"));
    try {
      const data = creating
        ? await call("/sign-up/email", { name: String(form.get("name") || email.split("@")[0]), email, password })
        : await call("/sign-in/email", { email, password });
      if (!follow(data)) document.body.querySelector("h1").textContent = "You are signed in. You can close this tab.";
    } catch (error) { showError(error.message); }
  });`,
  );
}

function chooseAccountPage(): Response {
  return page(
    "Choose an account",
    `<h1>Continue to Stockroom sales?</h1>
<p id="account" hidden>You are signed in as <strong id="who"></strong>.</p>
<p class="muted">An AI app wants to connect to your company's sales data. Pick the account it should use.</p>
<div class="row"><button id="switch" type="button">Use another account</button><button id="continue" type="button">Continue</button></div>`,
    `
  document.getElementById("continue").addEventListener("click", async () => {
    showError("");
    try { follow(await call("/oauth2/continue", { selected: true })); } catch (error) { showError(error.message); }
  });`,
  );
}

function chooseCompanyPage(): Response {
  return page(
    "Choose a company",
    `${ACCOUNT_LINE}
<h1>Which company are you connecting for?</h1>
<p class="muted">The AI app will only see this company's data. To use another company later, connect again.</p>
<div id="companies">Loading…</div>`,
    `
  (async () => {
    try {
      const companies = await call("/organization/list", undefined, "GET");
      const box = document.getElementById("companies");
      box.textContent = "";
      for (const company of companies) {
        const button = document.createElement("button");
        button.type = "button";
        button.textContent = company.name;
        button.addEventListener("click", async () => {
          showError("");
          try {
            await call("/organization/set-active", { organizationId: company.id });
            follow(await call("/oauth2/continue", { postLogin: true }));
          } catch (error) { showError(error.message); }
        });
        box.appendChild(button);
      }
    } catch (error) { showError(error.message); }
  })();`,
  );
}

function consentPage(): Response {
  return page(
    "Allow access",
    `${ACCOUNT_LINE}
<h1>Allow this app to read your company's sales data?</h1>
<p>App: <code id="client"></code></p>
<p class="muted">Access requested: <span id="scopes"></span></p>
<p class="muted">It will act as you, inside the company you chose, and you can disconnect it at any time.</p>
<div class="row"><button id="deny" type="button">Deny</button><button id="allow" type="button">Allow</button></div>`,
    `
  const params = new URLSearchParams(location.search);
  document.getElementById("client").textContent = params.get("client_id") || "unknown app";
  document.getElementById("scopes").textContent = (params.get("scope") || "").split(" ").filter(Boolean).join(", ") || "basic profile";
  for (const [id, accept] of [["allow", true], ["deny", false]]) {
    document.getElementById(id).addEventListener("click", async () => {
      showError("");
      try { follow(await call("/oauth2/consent", { accept })); } catch (error) { showError(error.message); }
    });
  }`,
  );
}

/**
 * /invitations/<id>: where an invitee accepts an invite_member invitation. Not
 * part of an AI app's sign-in: the person opens the link an admin shared, signs
 * in (or creates an account) in this browser, and accepts. Better Auth's
 * organization plugin then checks, on the server, that the invitation is open,
 * that it was made for the signed-in user's email, and that the email is
 * verified (src/auth.ts), and adds them to the company.
 */
function invitationPage(): Response {
  return page(
    "Accept an invitation",
    `<h1>Join a company on Stockroom sales</h1>
<p id="who" class="muted" hidden></p>
<div id="signin" hidden>
  <p>Sign in with the email address the invitation was sent to, or create an account with it.</p>
  <form id="form">
    <label id="nameRow" hidden>Your name <input name="name" autocomplete="name" maxlength="100"></label>
    <label>Email <input name="email" type="email" autocomplete="email" required maxlength="200"></label>
    <label>Password <input name="password" type="password" autocomplete="current-password" required minlength="10" maxlength="128"></label>
    <button id="submit" type="submit">Sign in</button>
  </form>
  <p class="muted"><a href="#" id="toggle">New here? Create an account</a></p>
</div>
<div id="invite" hidden>
  <p>You are invited to join <strong id="company"></strong> as <strong id="role"></strong>.</p>
  <button id="accept" type="button">Accept invitation</button>
  <p class="muted"><a href="#" id="signout">Not you? Sign out</a></p>
</div>
<p id="done" hidden>You have joined the company. To use it from Claude or ChatGPT, disconnect the app and connect again, then choose this company.</p>`,
    `
  const invitationId = location.pathname.split("/").pop();
  let creating = false;
  async function load() {
    const response = await fetch(AUTH + "/get-session", { credentials: "same-origin" });
    const session = await response.json().catch(() => null);
    if (!session || !session.user) { document.getElementById("signin").hidden = false; return; }
    const who = document.getElementById("who");
    who.textContent = "Signed in as " + session.user.email + ".";
    who.hidden = false;
    try {
      const invitation = await call("/organization/get-invitation?id=" + encodeURIComponent(invitationId), undefined, "GET");
      document.getElementById("company").textContent = invitation.organizationName || "the company";
      document.getElementById("role").textContent = invitation.role || "member";
      document.getElementById("invite").hidden = false;
    } catch (error) { showError(error.message + " Ask the admin who invited you to check the address, or to invite you again."); }
  }
  document.getElementById("toggle").addEventListener("click", (event) => {
    event.preventDefault();
    creating = !creating;
    document.getElementById("nameRow").hidden = !creating;
    document.getElementById("submit").textContent = creating ? "Create account" : "Sign in";
    event.target.textContent = creating ? "Have an account? Sign in" : "New here? Create an account";
  });
  document.getElementById("form").addEventListener("submit", async (event) => {
    event.preventDefault();
    showError("");
    const form = new FormData(event.target);
    const email = String(form.get("email")), password = String(form.get("password"));
    try {
      if (creating) await call("/sign-up/email", { name: String(form.get("name") || email.split("@")[0]), email, password });
      else await call("/sign-in/email", { email, password });
      document.getElementById("signin").hidden = true;
      await load();
    } catch (error) { showError(error.message); }
  });
  document.getElementById("accept").addEventListener("click", async () => {
    showError("");
    try {
      await call("/organization/accept-invitation", { invitationId });
      document.getElementById("invite").hidden = true;
      document.getElementById("done").hidden = false;
    } catch (error) { showError(error.message); }
  });
  document.getElementById("signout").addEventListener("click", async (event) => {
    event.preventDefault();
    await call("/sign-out", {});
    location.reload();
  });
  load();`,
  );
}

/** Better Auth IDs: letters, digits, '-' and '_'. */
const INVITATION_PATH = /^\/invitations\/[A-Za-z0-9_-]{1,64}$/;

/** Returns the page for a path, or null if the path isn't one of ours. */
export function renderPage(pathname: string): Response | null {
  if (INVITATION_PATH.test(pathname)) return invitationPage();
  switch (pathname) {
    case PAGES.signIn:
      return signInPage();
    case PAGES.chooseAccount:
      return chooseAccountPage();
    case PAGES.chooseCompany:
      return chooseCompanyPage();
    case PAGES.consent:
      return consentPage();
    default:
      return null;
  }
}
