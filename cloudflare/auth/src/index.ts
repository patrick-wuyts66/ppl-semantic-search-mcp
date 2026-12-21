// Version 2, phase 3: the OAuth authorization server (requirements-v2.md §7).
//
// Its job: let Claude (the OAuth "client") obtain an access token for the MCP
// server, after the person has (1) approved on our consent page and (2) proved
// with Google who they are, and (3) is on our allowlist.
//
// Most of OAuth is done by Cloudflare's library (OAuthAuthorizationServer):
// discovery metadata, client lookup (CIMD), PKCE, the token endpoint, storing
// grants and tokens (hashed) in KV. What is ours, because it is specific to
// this application: the /authorize page, the Google sign-in, the allowlist.
//
// Routes:
//   GET  /.well-known/oauth-authorization-server   library: "here are my endpoints"
//   GET  /authorize                                ours: consent page
//   POST /authorize                                ours: Allow -> redirect to Google
//   GET  /callback                                 ours: back from Google -> check -> code for Claude
//   POST /oauth/token                              library: code + PKCE verifier -> tokens
//   validateToken() over RPC                       library: the MCP Worker asks "is this token valid?"

import { WorkerEntrypoint } from "cloudflare:workers";
import {
  AuthorizationError,
  CimdFetchError,
  GrantType,
  OAuthAuthorizationServer,
  OAuthError,
  authorizationErrorRedirect,
  type ConsentDescription,
} from "@cloudflare/workers-oauth-provider";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { SEARCH_SCOPE, type AuthProps } from "../../shared/auth.js";

// Google's OpenID Connect endpoints (from https://accounts.google.com/.well-known/openid-configuration).
const GOOGLE_AUTHORIZE = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN = "https://oauth2.googleapis.com/token";
// Google's public keys, to check the signature of its ID tokens. Fetched on
// first use and cached by jose.
const GOOGLE_KEYS = createRemoteJWKSet(new URL("https://www.googleapis.com/oauth2/v3/certs"));
const GOOGLE_ISSUERS = ["https://accounts.google.com", "accounts.google.com"];

/** What we keep between "redirect to Google" and "back from Google" (encrypted by the library). */
interface UpstreamData {
  verifier: string; // our PKCE verifier towards Google
  nonce: string; // must come back inside Google's ID token
}

// One authorization server object per configuration. The URLs come from the
// settings: localhost with `wrangler dev`, the real domains once deployed.
let cached: { key: string; server: OAuthAuthorizationServer<Env> } | undefined;
function authorizationServer(env: Env): OAuthAuthorizationServer<Env> {
  const key = `${env.ISSUER} ${env.MCP_RESOURCE}`;
  if (cached?.key !== key) {
    cached = {
      key,
      server: new OAuthAuthorizationServer<Env>({
        issuer: env.ISSUER,
        resources: [env.MCP_RESOURCE], // the only thing we issue tokens for
        scopesSupported: [SEARCH_SCOPE],
        // How Claude gets a client_id: it gives the URL of a document that
        // describes it (CIMD). Dynamic registration (DCR, /oauth/register) is
        // off: anyone could register clients, each one a KV write, and the
        // free plan allows 1,000 writes a day (security-review.md, M1).
        // Claude Code and claude.ai both use CIMD.
        clientIdMetadataDocumentEnabled: true,
        accessTokenTTL: 60 * 60, // 1 hour; then Claude uses its refresh token
        refreshTokenTTL: 30 * 24 * 60 * 60, // 30 days; then log in again
        // Called at each token request. On a refresh, check the allowlist
        // again: "invalid_grant" makes the library revoke the whole grant, so
        // a removed person's client must log in (and is refused there),
        // instead of getting new access tokens that validateToken() refuses.
        tokenExchangeCallback: ({ grantType, props, env }) => {
          const email = (props as AuthProps).email;
          if (grantType === GrantType.REFRESH_TOKEN && !allowedEmails(env).has(email)) {
            console.log(`refresh refused, grant revoked: ${email} is no longer on the allowlist`);
            throw new OAuthError("invalid_grant", { description: "This account is no longer allowed" });
          }
        },
      }),
    };
  }
  return cached.server;
}

// CIMD documents we accept: only Claude's, on claude.ai
//   https://claude.ai/oauth/claude-code-client-metadata   (Claude Code)
//   https://claude.ai/oauth/mcp-oauth-client-metadata     (claude.ai, desktop, mobile)
// Any other https client_id is refused BEFORE the library sees it, so it
// never fetches a stranger's document or caches it in KV (security-review.md, M1).
const CIMD_ALLOWED_HOSTS = new Set(["claude.ai"]);

/** The client_id of a request, if it names a CIMD document on a host we do not accept. */
async function refusedClientId(request: Request): Promise<string | undefined> {
  const ids: (string | null)[] = [new URL(request.url).searchParams.get("client_id")];
  // Token and revocation requests carry client_id in a form body, or in a Basic header.
  const auth = request.headers.get("Authorization");
  if (auth?.toLowerCase().startsWith("basic ")) {
    try {
      ids.push(decodeURIComponent(atob(auth.slice(6).trim()).split(":")[0] ?? ""));
    } catch {
      // not valid Basic: the library refuses it
    }
  }
  if (request.method === "POST" && request.headers.get("Content-Type")?.toLowerCase().includes("application/x-www-form-urlencoded")) {
    try {
      const form = await request.clone().formData(); // clone: the body stays readable for the library
      ids.push(...form.getAll("client_id").map(String));
    } catch {
      // malformed body: the library refuses it
    }
  }
  return ids.find((id): id is string => {
    if (!id) return false;
    try {
      const u = new URL(id);
      return u.protocol === "https:" && !CIMD_ALLOWED_HOSTS.has(u.hostname);
    } catch {
      return false; // not a URL: an ordinary client_id, looked up in KV (a read, not a write)
    }
  });
}

export default class AuthServer extends WorkerEntrypoint<Env> {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const refused = await refusedClientId(request);
    if (refused) {
      console.log(`client refused: ${new URL(refused).hostname} is not an accepted CIMD host`);
      return Response.json(
        { error: "invalid_client", error_description: "This client is not accepted by this server" },
        { status: 401, headers: { "Cache-Control": "no-store" } },
      );
    }
    try {
      if (url.pathname === "/authorize" && request.method === "GET") return await showConsent(request, this.env);
      if (url.pathname === "/authorize" && request.method === "POST") return await answerConsent(request, this.env);
      if (url.pathname === "/callback" && request.method === "GET") return await backFromGoogle(request, this.env);
    } catch (error) {
      return renderError(error);
    }
    // Everything else (metadata, registration, token) is the library's.
    return authorizationServer(this.env).fetch(request, this.env, this.ctx);
  }

  /**
   * Called by the MCP Worker over its Service Binding (RPC), never from the
   * internet: "is this token valid for this resource, and whose is it?"
   */
  async validateToken(resource: string, token: string) {
    const result = await authorizationServer(this.env).validateToken<AuthProps>(resource, token, this.env);
    // The allowlist is checked again on every request, not only at login:
    // removing someone from ALLOWED_EMAILS cuts them off at once, instead of
    // when their grant expires (up to 30 days with refresh tokens).
    if (result && !allowedEmails(this.env).has(result.props.email)) {
      console.log(`token refused: ${result.props.email} is no longer on the allowlist`);
      return null;
    }
    return result;
  }
}

// ---------------------------------------------------------------------------
// GET /authorize: Claude sent the person's browser here. The library checks
// the request (known client, exact redirect URI, PKCE challenge, resource),
// then we ask the person whether this client may search on their behalf.
// Consent comes BEFORE Google, as the MCP security guidance requires.
async function showConsent(request: Request, env: Env): Promise<Response> {
  const oauth = authorizationServer(env).getOAuthApi(env);
  const authRequest = await oauth.parseAuthRequest(request);
  const details = await oauth.describeConsent(authRequest);
  const consent = await oauth.beginConsent(authRequest); // handle + browser-binding cookie + no-framing headers
  consent.headers.set("Content-Type", "text/html; charset=utf-8");
  return new Response(consentPage(details, consent.handle), { headers: consent.headers });
}

// POST /authorize: the person clicked Allow or Deny.
async function answerConsent(request: Request, env: Env): Promise<Response> {
  const oauth = authorizationServer(env).getOAuthApi(env);
  const form = await request.formData();
  const handle = String(form.get("handle") ?? "");

  if (form.get("decision") !== "approve") {
    const denied = await oauth.denyConsent(request, handle); // -> Claude gets error=access_denied
    return new Response(null, { status: 302, headers: denied.headers });
  }

  const approved = await oauth.approveConsent(request, handle, { scope: [SEARCH_SCOPE] });

  // Now send the person to Google. We are Google's OAuth client here, and we
  // use PKCE towards Google too: the verifier stays with us (encrypted in KV),
  // only its hash (the challenge) goes to Google.
  const data: UpstreamData = { verifier: randomString(), nonce: randomString() };
  const { state, headers } = await oauth.beginUpstream(approved.request, { data, headers: approved.headers });

  const google = new URL(GOOGLE_AUTHORIZE);
  google.search = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    redirect_uri: `${env.ISSUER}/callback`, // must be one of the URIs registered at Google
    response_type: "code",
    scope: "openid email", // who you are + your email address, nothing else
    state, // ties Google's answer to this browser and this request
    nonce: data.nonce, // ties Google's ID token to this request
    code_challenge: await sha256Base64Url(data.verifier),
    code_challenge_method: "S256",
    prompt: "select_account", // let the person choose which Google account
  }).toString();
  headers.set("Location", google.toString());
  return new Response(null, { status: 302, headers });
}

// GET /callback: Google sent the person back here with a one-time code.
async function backFromGoogle(request: Request, env: Env): Promise<Response> {
  const oauth = authorizationServer(env).getOAuthApi(env);
  // Recovers the original request from `state`; refused if the binding cookie
  // does not match (another browser) or if it was already used.
  const { request: original, data, headers } = await oauth.finishUpstream<UpstreamData>(request);
  const params = new URL(request.url).searchParams;

  const refuse = (description: string) => {
    headers.set("Location", authorizationErrorRedirect(original, "access_denied", description));
    return new Response(null, { status: 302, headers });
  };

  const code = params.get("code");
  if (params.get("error") || !code) return refuse("Google sign-in was cancelled or failed");

  // Server to server: swap Google's code for an ID token. Our client secret
  // and PKCE verifier prove that we are the one who started this sign-in.
  const tokenResponse = await fetch(GOOGLE_TOKEN, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      redirect_uri: `${env.ISSUER}/callback`,
      code_verifier: data.verifier,
    }),
  });
  if (!tokenResponse.ok) {
    console.log(`Google token exchange failed: HTTP ${tokenResponse.status}`);
    return refuse("Google sign-in could not be completed");
  }
  const { id_token: idToken } = (await tokenResponse.json()) as { id_token?: string };
  if (!idToken) return refuse("Google returned no ID token");

  // The ID token is a JWT signed by Google. Check: signature (Google's public
  // keys), issuer (Google), audience (OUR client ID: a token made for another
  // app is refused), expiry. Then our own checks: nonce, verified email.
  const { payload } = await jwtVerify(idToken, GOOGLE_KEYS, {
    issuer: GOOGLE_ISSUERS,
    audience: env.GOOGLE_CLIENT_ID,
  });
  if (payload.nonce !== data.nonce) return refuse("Google sign-in did not match this request");
  const email = typeof payload.email === "string" ? payload.email.toLowerCase() : "";
  if (!email || payload.email_verified !== true || !payload.sub) return refuse("No verified email address");

  // The allowlist: a valid Google account is not enough.
  if (!allowedEmails(env).has(email)) {
    console.log(`refused: ${email} is not on the allowlist`);
    return refuse("This Google account is not allowed to use this server");
  }

  // Issue OUR authorization code to Claude. Claude will swap it at
  // /oauth/token, with its own PKCE verifier, for our access token. Google's
  // tokens are not kept: we only needed to know who it is.
  const props: AuthProps = { email };
  const { redirectTo } = await oauth.completeAuthorization({
    request: original,
    userId: payload.sub, // Google's stable account id
    metadata: {},
    scope: [SEARCH_SCOPE],
    props,
  });
  console.log(`authorized: ${email}`);
  headers.set("Location", redirectTo);
  return new Response(null, { status: 302, headers });
}

// ---------------------------------------------------------------------------
// Helpers

function allowedEmails(env: Env): Set<string> {
  return new Set(
    env.ALLOWED_EMAILS.split(",")
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean),
  );
}

/** 32 random bytes, base64url: unguessable. */
function randomString(): string {
  return base64Url(crypto.getRandomValues(new Uint8Array(32)));
}

async function sha256Base64Url(text: string): Promise<string> {
  return base64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))));
}

function base64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Everything from the client (its name...) is chosen by whoever registered it: escape it. */
const escape = (value: string) => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function consentPage(d: ConsentDescription, handle: string): string {
  const name = escape(d.clientName);
  const origin = d.clientDomain
    ? `Published by <strong>${escape(d.clientDomain)}</strong>.`
    : "This app registered itself: its name is not verified.";
  const loopback = d.redirectIsLoopback
    ? `<p class="warn">Access will be sent to an app on <strong>this computer</strong>. Continue only if you just started the sign-in from it (for example Claude Code).</p>`
    : "";
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Allow ${name}?</title>
<style>
  body { font-family: system-ui, sans-serif; max-width: 34rem; margin: 3rem auto; padding: 0 1rem; line-height: 1.5; color: #222; }
  .warn { background: #fff4d6; border-left: 4px solid #e0a800; padding: .5rem .8rem; }
  button { font-size: 1rem; padding: .5rem 1.2rem; margin-right: .5rem; cursor: pointer; }
  small { color: #666; }
</style></head><body>
<h1>PPL question bank</h1>
<p><strong>${name}</strong> wants to <strong>search the PPL question bank</strong> on your behalf.</p>
<p>${origin} Access will be sent to <strong>${escape(d.redirectHost)}</strong>.</p>
${loopback}
<form method="post">
  <input type="hidden" name="handle" value="${escape(handle)}">
  <button name="decision" value="approve">Allow, then sign in with Google</button>
  <button name="decision" value="deny">Deny</button>
</form>
<p><small>Only invited Google accounts can use this server.</small></p>
</body></html>`;
}

function renderError(error: unknown): Response {
  // A redirect back to the client only when the library validated it.
  if (error instanceof AuthorizationError && error.redirectTo) return Response.redirect(error.redirectTo, 302);
  if (error instanceof AuthorizationError || error instanceof CimdFetchError) {
    const message =
      error instanceof AuthorizationError
        ? error.description
        : "This app could not be verified.";
    return new Response(`Sign-in error: ${message}\nPlease start the sign-in again from Claude.`, {
      status: 400,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }
  console.log(`sign-in failed: ${error instanceof Error ? error.message : String(error)}`);
  return new Response("Sign-in failed. Please start again from Claude.", {
    status: 500,
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
}
