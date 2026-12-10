/**
 * Hosted-site runtime (hand-maintained).
 *
 * A hosted site (`<slug>.archastro.app`) page gets a runtime script from the
 * hosting gateway (`/.archastro/runtime/1.1/{gateway,sdk}.js`) that defines
 * `globalThis.archastro.resolveRuntime()`. `PlatformClient.forApp` reads it
 * when no `baseUrl` is given and sends every call through the site's
 * same-origin proxy. This module reads and checks the runtime and holds the
 * browser-only pieces of federated sign-in on `sdk` sites.
 */

/**
 * How a hosted site signs its visitors in.
 *
 * - `"gateway"`: the hosting gateway signs the visitor in before the page
 *   loads and adds their credentials to every proxied call. Page code never
 *   holds a token.
 * - `"sdk"`: the site is public and the page signs users in itself through
 *   this SDK. Platform binds those tokens to the site and gives them the
 *   site's scopes.
 */
export type HostedAuthMode = "gateway" | "sdk";

/** The parts of the gateway runtime the SDK uses. */
export interface HostedSite {
  /** Same-origin path the gateway proxies to Platform, e.g. `/.archastro`. */
  apiBaseUrl: string;
  authMode: HostedAuthMode;
}

/** Options for `startFederatedSignIn` on an `sdk` hosted site. */
export interface HostedFederatedSignInOptions {
  /**
   * Site path Platform returns the browser to. Defaults to `/auth/callback`.
   * Must start with a single "/" (no "//", backslash, scheme, space or
   * control character).
   */
  callbackPath?: string;
}

export type HostedSiteAuthErrorCode =
  | "gateway_sign_in"
  | "federated_sign_in_failed";

/**
 * Thrown by sign-in calls a hosted site page cannot make.
 *
 * - `gateway_sign_in`: the site's auth mode is `gateway`. The gateway signs
 *   visitors in before the page loads, so the page never signs in, refreshes
 *   or holds a token.
 * - `federated_sign_in_failed`: Google, GitHub or Stripe sign-in on an `sdk`
 *   site did not finish. The provider or Platform refused it (`reason`
 *   holds Platform's reason, such as `no_org_access`), or this tab holds no
 *   sign-in it started.
 */
export class HostedSiteAuthError extends Error {
  readonly code: HostedSiteAuthErrorCode;
  /**
   * Platform's reason for a refused federated sign-in, such as
   * `no_org_access`. Set only when the returned value is a plain identifier.
   */
  reason?: string;

  constructor(code: HostedSiteAuthErrorCode, message?: string) {
    super(
      message ??
        (code === "gateway_sign_in"
          ? "This site signs users in through the gateway; page code cannot sign in, refresh tokens or sign out through Platform."
          : "Federated sign-in did not finish."),
    );
    this.name = "HostedSiteAuthError";
    this.code = code;
  }
}

/**
 * The gateway's sign-out route. GET clears the site session cookie and
 * redirects to `/`.
 */
export const HOSTED_GATEWAY_LOGOUT_PATH = "/.archastro/auth/logout";

/**
 * The gateway's federated sign-in start on an `sdk` site:
 * `GET <path>/<provider>?code_challenge=...&callback_path=...` sends the
 * browser to Platform's authorize with the site's own address as the return.
 */
export const HOSTED_FEDERATED_START_PATH = "/.archastro/auth/federated";

/** The URL fragment parameter Platform returns the one-time code in. */
export const HOSTED_FEDERATED_CODE_PARAM = "archastro_code";

/**
 * sessionStorage key of the federated sign-in this tab started: the PKCE
 * verifier and when it was made.
 */
export const HOSTED_FEDERATED_PENDING_KEY = "archastro:federated-sign-in";

/** Platform keeps sign-in state for 10 minutes; a pending entry no longer. */
const FEDERATED_PENDING_TTL_MS = 10 * 60 * 1000;

interface RuntimeGlobal {
  resolveRuntime?: () => unknown;
}

interface BrowserLocation {
  origin?: string;
  pathname: string;
  search: string;
  hash: string;
  assign(url: string): void;
}

interface BrowserGlobals {
  archastro?: RuntimeGlobal;
  location?: BrowserLocation;
  history?: {
    state: unknown;
    replaceState(state: unknown, unused: string, url: string): void;
  };
  sessionStorage?: {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
    removeItem(key: string): void;
  };
}

const browser = (): BrowserGlobals => globalThis as unknown as BrowserGlobals;

/**
 * Reads `globalThis.archastro.resolveRuntime()`, which the hosting gateway's
 * runtime script defines on hosted site pages. Returns null anywhere else, or
 * when the runtime has no usable `apiBaseUrl`. A missing or unknown
 * `authMode` is `"gateway"`, the mode every site had before `authMode`
 * existed, so an unexpected runtime never makes the page send a token.
 */
export function resolveHostedSite(): HostedSite | null {
  const archastro = browser().archastro;
  if (typeof archastro?.resolveRuntime !== "function") {
    return null;
  }

  let runtime: unknown;
  try {
    runtime = archastro.resolveRuntime();
  } catch {
    return null;
  }
  if (!runtime || typeof runtime !== "object") {
    return null;
  }

  const { apiBaseUrl, authMode } = runtime as {
    apiBaseUrl?: unknown;
    authMode?: unknown;
  };
  if (typeof apiBaseUrl !== "string" || apiBaseUrl.length === 0) {
    return null;
  }
  if (!isSameOriginPath(apiBaseUrl)) {
    console.warn(
      "[@archastro/sdk] ignoring the hosted-site runtime; apiBaseUrl must be a same-origin path",
      apiBaseUrl,
    );
    return null;
  }

  return {
    apiBaseUrl: apiBaseUrl.replace(/\/+$/, ""),
    authMode: authMode === "sdk" ? "sdk" : "gateway",
  };
}

/**
 * The proxy is same-origin. A base that resolves elsewhere could send the
 * page's token to another host, so it must start with a single "/" and hold
 * no backslash ("/\" reads as "//"), space or control character (URL parsing
 * strips tab and newline, so "/\t/host" becomes "//host"). Where the page has
 * a location, the resolved URL must also keep the page's origin.
 */
function isSameOriginPath(base: string): boolean {
  if (!isSitePath(base)) return false;
  const origin = pageOrigin();
  if (!origin) return true;
  try {
    return new URL(base, origin).origin === origin;
  } catch {
    return false;
  }
}

/** A single leading "/" and no backslash, space or control character. */
function isSitePath(path: string): boolean {
  // eslint-disable-next-line no-control-regex
  return /^\/(?![/\\])/.test(path) && !/[\\\x00-\x20\x7f]/.test(path);
}

function pageOrigin(): string | null {
  const origin = browser().location?.origin;
  return origin && origin !== "null" ? origin : null;
}

/**
 * The HTTP base for a hosted site's proxy: the page's origin plus the
 * runtime's path, so REST calls and the socket URL both stay on the site.
 */
export function hostedApiBaseUrl(site: HostedSite): string {
  return `${pageOrigin() ?? ""}${site.apiBaseUrl}`;
}

/** The site's Phoenix socket path, relayed by the gateway to Platform. */
export function hostedSocketPath(site: HostedSite): string {
  return `${site.apiBaseUrl}/socket/api/websocket`;
}

/**
 * Sends the browser to the gateway's sign-out route. Only an app's explicit
 * `signOut()` calls this.
 */
export function navigateToGatewayLogout(): void {
  const location = browser().location;
  if (typeof location?.assign !== "function") {
    throw new HostedSiteAuthError(
      "gateway_sign_in",
      `This site signs users out through the gateway; navigate to ${HOSTED_GATEWAY_LOGOUT_PATH}`,
    );
  }
  location.assign(HOSTED_GATEWAY_LOGOUT_PATH);
}

interface PendingFederatedSignIn {
  verifier: string;
  startedAt: number;
}

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * Starts federated sign-in on an `sdk` site: keeps a PKCE verifier in this
 * tab's sessionStorage and sends the browser to the gateway's start route
 * with only the verifier's SHA-256. The provider's answer comes back to
 * `callbackPath` with a one-time code in the URL fragment.
 */
export async function startHostedFederatedSignIn(
  provider: string,
  options: HostedFederatedSignInOptions = {},
): Promise<void> {
  const callbackPath = options.callbackPath ?? "/auth/callback";
  if (!isSitePath(callbackPath)) {
    throw new TypeError(
      'callbackPath must be a path on this site starting with a single "/"',
    );
  }
  const { location, sessionStorage } = browser();
  const subtle = globalThis.crypto?.subtle;
  if (!subtle || !sessionStorage || typeof location?.assign !== "function") {
    throw new HostedSiteAuthError(
      "federated_sign_in_failed",
      "Federated sign-in needs a browser page with Web Crypto and sessionStorage (a secure context).",
    );
  }
  const verifier = base64Url(globalThis.crypto.getRandomValues(new Uint8Array(32)));
  const pending: PendingFederatedSignIn = { verifier, startedAt: Date.now() };
  sessionStorage.setItem(HOSTED_FEDERATED_PENDING_KEY, JSON.stringify(pending));

  let challenge: string;
  try {
    const digest = await subtle.digest("SHA-256", new TextEncoder().encode(verifier));
    challenge = base64Url(new Uint8Array(digest));
  } catch (error) {
    sessionStorage.removeItem(HOSTED_FEDERATED_PENDING_KEY);
    throw error;
  }
  const params = new URLSearchParams({
    code_challenge: challenge,
    callback_path: callbackPath,
  });
  location.assign(
    `${HOSTED_FEDERATED_START_PATH}/${encodeURIComponent(provider)}?${params}`,
  );
}

/**
 * Reads a federated sign-in return on this page. Returns null when the page
 * is not one (no code, and no error for a sign-in this tab started).
 * Otherwise the verifier leaves sessionStorage and the code leaves the
 * address bar before anything else, so each return is tried once. Throws
 * `federated_sign_in_failed` when Platform returned an error, or when this
 * tab did not start a sign-in in the last 10 minutes (a code from elsewhere
 * is never redeemed).
 */
export function takeHostedFederatedReturn(): {
  code: string;
  verifier: string;
} | null {
  const { location, history, sessionStorage } = browser();
  if (!location || !sessionStorage) return null;
  const hash = splitParams(location.hash.replace(/^#/, ""), HOSTED_FEDERATED_CODE_PARAM);
  const search = splitParams(location.search.replace(/^\?/, ""), "error");
  const code = hash.value;
  const failure = search.value;
  const pending = livePending(sessionStorage.getItem(HOSTED_FEDERATED_PENDING_KEY));
  // An error is this tab's only while its own sign-in is still live; any
  // other `?error=` belongs to the app.
  if (!code && !(failure !== null && pending)) {
    return null;
  }

  sessionStorage.removeItem(HOSTED_FEDERATED_PENDING_KEY);
  // Take only our parameter out of the address; the rest of the query and
  // fragment (a hash router's route, say) stays.
  const query = code ? location.search : search.rest ? `?${search.rest}` : "";
  const fragment = code ? (hash.rest ? `#${hash.rest}` : "") : location.hash;
  history?.replaceState(history.state, "", location.pathname + query + fragment);
  if (!code) {
    const error = new HostedSiteAuthError("federated_sign_in_failed");
    // The value comes from the address bar: keep it only when it is a plain
    // reason code, and never put it in the message.
    if (failure && /^[A-Za-z0-9_.-]{1,64}$/.test(failure)) error.reason = failure;
    throw error;
  }
  if (!pending) {
    throw new HostedSiteAuthError(
      "federated_sign_in_failed",
      "This tab did not start the sign-in this page returned from.",
    );
  }
  return { code, verifier: pending.verifier };
}

/**
 * Finds `name=value` among the `&`-separated parts of a query or fragment.
 * Returns its decoded value (null when absent, empty or undecodable) and the
 * other parts joined back unchanged.
 */
function splitParams(
  raw: string,
  name: string,
): { value: string | null; rest: string } {
  let value: string | null = null;
  const rest: string[] = [];
  for (const part of raw ? raw.split("&") : []) {
    if (!part.startsWith(`${name}=`)) {
      rest.push(part);
      continue;
    }
    try {
      value = decodeURIComponent(part.slice(name.length + 1).replace(/\+/g, " ")) || null;
    } catch {
      value = null;
    }
  }
  return { value, rest: rest.join("&") };
}

/** The stored sign-in, when it is well formed and under 10 minutes old. */
function livePending(stored: string | null): PendingFederatedSignIn | null {
  let pending: Partial<PendingFederatedSignIn> | null = null;
  try {
    pending = stored ? (JSON.parse(stored) as Partial<PendingFederatedSignIn>) : null;
  } catch {
    return null;
  }
  if (
    !pending ||
    typeof pending.verifier !== "string" ||
    typeof pending.startedAt !== "number" ||
    !Number.isFinite(pending.startedAt) ||
    Date.now() - pending.startedAt > FEDERATED_PENDING_TTL_MS
  ) {
    return null;
  }
  return { verifier: pending.verifier, startedAt: pending.startedAt };
}

/**
 * When the access token expires, in epoch ms: the session's recorded expiry,
 * else the JWT's `exp` claim. Null when neither is known.
 */
export function accessTokenExpiresAt(
  accessToken: string,
  recorded: number | null | undefined,
): number | null {
  if (typeof recorded === "number") return recorded;
  const payload = accessToken.split(".")[1];
  if (!payload) return null;
  try {
    const json = atob(payload.replace(/-/g, "+").replace(/_/g, "/"));
    const exp = (JSON.parse(json) as { exp?: unknown }).exp;
    return typeof exp === "number" ? exp * 1000 : null;
  } catch {
    return null;
  }
}
