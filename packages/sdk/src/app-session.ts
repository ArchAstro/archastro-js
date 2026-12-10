/**
 * Durable app-session mode for PlatformClient (hand-maintained).
 *
 * **Not a public package export.** The generator wires
 * `PlatformClient.forApp` → `forApp()` from this module. Apps only see:
 *   PlatformClient.forApp / AppPlatformClient / SessionStorage / AppSession
 * PasswordlessAuth, free forApp, and createPlatformSocket stay internal.
 */
import { AuthClient, type AuthTokens } from "./auth.js";
import type {
  PlatformClient,
  PlatformClientConstructor,
} from "./client.js";
import { HttpClient } from "./runtime/http-client.js";
import {
  accessTokenExpiresAt,
  HostedSiteAuthError,
  hostedApiBaseUrl,
  hostedSocketPath,
  navigateToGatewayLogout,
  resolveHostedSite,
  startHostedFederatedSignIn,
  takeHostedFederatedReturn,
  type HostedFederatedSignInOptions,
  type HostedSite,
} from "./runtime/hosted-site.js";
import {
  extractUserFromAuthResponse,
  mapTokens,
  PasswordlessAuth,
} from "./passwordless.js";
import {
  createPlatformSocket,
  type PlatformSocketOptions,
} from "./platform-socket.js";
import type { Socket, SocketConfig } from "./phx_channel/socket.js";

export interface AppSession {
  accessToken: string;
  refreshToken?: string;
  accessTokenExpiresAt?: number | null;
  user?: {
    id: string;
    email?: string | null;
    name?: string | null;
    alias?: string | null;
    org?: string | null;
    org_name?: string | null;
    org_role?: string | null;
  } | null;
}

export interface SessionStorage {
  load(): Promise<AppSession | null>;
  save(session: AppSession): Promise<void>;
  clear(): Promise<void>;
}

export interface ForAppOptions {
  /**
   * Publishable key (pk_...) sent as x-archastro-api-key. Required except on
   * a hosted site page, whose gateway adds the site app's key.
   */
  publishableKey?: string;
  /**
   * Platform origin; defaults to production. On a hosted site page leave it
   * out: the client then calls the site's same-origin proxy, found through
   * the gateway's runtime (`globalThis.archastro.resolveRuntime()`). An
   * explicit value always wins.
   */
  baseUrl?: string;
  /**
   * Durable token store (SecureStore, AsyncStorage, …). Defaults to memory,
   * which forgets the session when the page or app reloads.
   */
  storage?: SessionStorage;
}

/**
 * PlatformClient with app-session capabilities.
 * Still a real PlatformClient — all generated resources work.
 */
export type AppPlatformClient<
  TClient extends PlatformClient = PlatformClient,
> = TClient & {
  readonly passwordless: PasswordlessAuth;
  /**
   * The hosted site this client calls through, or null off hosted sites and
   * when an explicit `baseUrl` was given.
   */
  readonly hostedSite: HostedSite | null;
  /** Hydrate from storage and wire auto-refresh. Returns session if any. */
  restore(): Promise<AppSession | null>;
  /** Apply tokens from a login/verify response and persist. */
  signIn(
    tokens: AuthTokens,
    user?: AppSession["user"],
  ): Promise<AppSession>;
  /**
   * Clear memory + storage + client tokens. On an `sdk` hosted site it first
   * ends the site session on Platform with the refresh token. On a `gateway`
   * hosted site it then sends the browser to the gateway's sign-out route.
   */
  signOut(): Promise<void>;
  getSession(): AppSession | null;
  /**
   * Phoenix ApiSocket using the current access token + publishable key.
   * Throws if not signed in. On a `gateway` hosted site it connects with no
   * token: the gateway adds the visitor's.
   */
  createSocket(
    socketConfig?: Omit<SocketConfig, "params">,
  ): Socket;
  /**
   * Start Google, GitHub or Stripe sign-in on an `sdk` hosted site. The
   * browser leaves the page and returns to `callbackPath` with a one-time code
   * in the URL fragment; call `completeFederatedSignIn()` there. Throws
   * `HostedSiteAuthError` (`gateway_sign_in`) on a gateway site, and an Error
   * off hosted sites.
   */
  startFederatedSignIn(
    provider: string,
    options?: HostedFederatedSignInOptions,
  ): Promise<void>;
  /**
   * On the page a federated sign-in returned to: redeem the one-time code
   * with this tab's PKCE verifier through the site proxy and sign in.
   * Resolves null on any other page or off `sdk` hosted sites. Throws
   * `HostedSiteAuthError` (`federated_sign_in_failed`) when Platform refused
   * the sign-in or this tab started none; a refused redemption rejects with
   * the `ApiError` and keeps the current session.
   */
  completeFederatedSignIn(): Promise<AppSession | null>;
};

function wireRefresh(
  client: PlatformClient,
  defaultHeaders: Record<string, string>,
  baseUrl: string,
  onRotated: (tokens: AuthTokens) => void | Promise<void>,
): void {
  const refreshHttp = new HttpClient({
    baseUrl,
    defaultHeaders,
    refreshOnly: true,
  });
  const refreshAuth = new AuthClient(refreshHttp);

  client.http.setRefreshHandler(async () => {
    const rt = client.refreshToken;
    if (!rt) throw new Error("No refresh token available");
    const refreshed = await refreshAuth.refresh(rt);
    if (!refreshed.accessToken) {
      throw new Error("Refresh did not return an access token");
    }
    // Install the new access token first so a concurrent 401-retry that races
    // past onRotated still sends the fresh bearer.
    client.setAccessToken(refreshed.accessToken);
    if (refreshed.refreshToken) client.setRefreshToken(refreshed.refreshToken);
    // onRotated must not throw for persistence blips — callers treat any throw
    // as "refresh failed" and rethrow the original 401.
    await onRotated(refreshed);
    return refreshed.accessToken;
  });
}

function memorySessionStorage(): SessionStorage {
  let value: AppSession | null = null;
  return {
    load: async () => value,
    save: async (session) => {
      value = session;
    },
    clear: async () => {
      value = null;
    },
  };
}

/** Refresh this long before the access token expires. */
const ACCESS_TOKEN_REFRESH_SKEW_MS = 30_000;

function applyAccessAndRefresh(client: PlatformClient, tokens: AuthTokens): void {
  if (!tokens.accessToken) {
    throw new Error("Missing access token");
  }
  client.setAccessToken(tokens.accessToken);
  if (tokens.refreshToken) {
    client.setRefreshToken(tokens.refreshToken);
  }
}

/**
 * Client-side app factory: publishable key + durable session storage.
 *
 * Wires passwordless OTP, restore/signIn/signOut, 401 auto-refresh with
 * rotated-token persistence, and createSocket().
 *
 * On a hosted site page with no `baseUrl`, every call goes through the site's
 * same-origin proxy, and the site's auth mode decides who signs in:
 * - `sdk`: the page, with these methods; tokens are bound to the site.
 * - `gateway`: the gateway, before the page loads. The client never holds or
 *   sends a token; sign-in throws `HostedSiteAuthError`.
 */
export function forApp<TClient extends PlatformClient>(
  options: ForAppOptions,
  Client: PlatformClientConstructor<TClient>,
): AppPlatformClient<TClient> {
  const { publishableKey } = options;
  const storage = options.storage ?? memorySessionStorage();
  // An explicit baseUrl always wins; otherwise a hosted site page uses its
  // proxy ahead of the production default.
  const hostedSite = options.baseUrl ? null : resolveHostedSite();
  const gatewaySignsIn = hostedSite?.authMode === "gateway";
  if (!hostedSite && !publishableKey) {
    throw new Error("forApp needs a publishableKey off hosted sites");
  }
  const baseUrl = (
    hostedSite
      ? hostedApiBaseUrl(hostedSite)
      : (options.baseUrl ?? "https://platform.archastro.ai")
  ).replace(/\/+$/, "");
  const socketPath = hostedSite ? hostedSocketPath(hostedSite) : undefined;
  const defaultHeaders: Record<string, string> = publishableKey
    ? { "x-archastro-api-key": publishableKey }
    : {};

  let current: AppSession | null = null;

  const client = new Client({
    baseUrl,
    defaultHeaders,
    // A gateway-mode page holds no token: the gateway adds the visitor's.
    getAccessToken: () => (gatewaySignsIn ? undefined : current?.accessToken),
    socketPath,
    // Custom-object subscriptions open a new socket on every reconnect; on an
    // sdk site each one first refreshes a token that is due.
    refreshAccessTokenIfDue:
      hostedSite?.authMode === "sdk" ? () => refreshIfDue() : undefined,
  });

  // Auth calls that must carry no access token and never refresh first:
  // signing out with the refresh token, and redeeming a federated code.
  const authHttp = new HttpClient({
    baseUrl,
    defaultHeaders,
    refreshOnly: true,
  });

  const refuseGatewaySignIn = () => {
    if (gatewaySignsIn) throw new HostedSiteAuthError("gateway_sign_in");
  };

  const passwordless = new PasswordlessAuth(client.http, refuseGatewaySignIn);

  // Bumped by signIn and signOut. A refresh that started before either
  // belongs to a session that is gone: its rotated tokens must not come back.
  let generation = 0;

  const persistRotation = async (tokens: AuthTokens, startedIn: number) => {
    if (startedIn !== generation) {
      // wireRefresh installed the rotated tokens on the client; put back the
      // current session's and refuse the retry. On an sdk site also end the
      // rotated site session, which nobody holds any more.
      client.setAccessToken(current?.accessToken ?? "");
      client.setRefreshToken(current?.refreshToken ?? "");
      if (hostedSite?.authMode === "sdk" && tokens.refreshToken) {
        await endHostedSession(tokens.refreshToken);
      }
      throw new Error("The session changed while its token was refreshing");
    }
    if (!tokens.accessToken) return;

    // Rewrite in-memory session first so getAccessToken() returns the rotated
    // bearer for the HttpClient 401-retry, even if storage.save fails.
    const nextExpiresAt =
      typeof tokens.tokenExpiry === "number"
        ? Date.now() + tokens.tokenExpiry * 1000
        : (current?.accessTokenExpiresAt ?? null);

    current = {
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken ?? current?.refreshToken,
      accessTokenExpiresAt: nextExpiresAt,
      user: current?.user ?? null,
    };

    try {
      await storage.save(current);
    } catch (err) {
      console.warn(
        "[@archastro/sdk] failed to persist rotated session tokens",
        err,
      );
    }
  };

  const enableRefresh = (tokens: AuthTokens) => {
    applyAccessAndRefresh(client, tokens);
    const startedIn = generation;
    wireRefresh(client, defaultHeaders, baseUrl, (rotated) =>
      persistRotation(rotated, startedIn),
    );
  };

  const app = client as AppPlatformClient<TClient>;

  Object.defineProperty(app, "passwordless", {
    value: passwordless,
    enumerable: true,
    writable: false,
  });

  Object.defineProperty(app, "hostedSite", {
    value: hostedSite,
    enumerable: true,
    writable: false,
  });

  if (gatewaySignsIn) {
    // The page never holds a token on a gateway site, even one set directly
    // on the client or on its HttpClient (whose fallback would send it).
    app.setAccessToken = () => {};
    app.setRefreshToken = () => {};
    client.http.setAccessToken = () => {};
  }

  app.getSession = () => current;

  app.restore = async () => {
    // The gateway holds the visitor's session; a stored token is stale (left
    // from when the site was in sdk mode, say), so drop it from storage too.
    if (gatewaySignsIn) {
      current = null;
      await storage.clear().catch(() => undefined);
      return null;
    }
    const stored = await storage.load();
    if (!stored?.accessToken) {
      current = null;
      return null;
    }
    // Without a refresh token the access token cannot be renewed — drop the
    // half-session so callers re-auth instead of looping 401s with no refresh.
    if (!stored.refreshToken) {
      current = null;
      await storage.clear().catch(() => undefined);
      return null;
    }
    current = stored;
    enableRefresh({
      accessToken: stored.accessToken,
      refreshToken: stored.refreshToken,
      tokenExpiry: undefined,
    });
    return stored;
  };

  app.signIn = async (tokens, user) => {
    refuseGatewaySignIn();
    if (!tokens.accessToken) throw new Error("Missing access token");
    if (!tokens.refreshToken) {
      throw new Error(
        "Missing refresh token — session cannot auto-renew without one",
      );
    }
    generation += 1;
    const session: AppSession = {
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      accessTokenExpiresAt:
        typeof tokens.tokenExpiry === "number"
          ? Date.now() + tokens.tokenExpiry * 1000
          : null,
      user: user ?? current?.user ?? null,
    };
    current = session;
    enableRefresh(tokens);
    await storage.save(session);
    return session;
  };

  // An sdk hosted site has no session cookie: Platform ends the site session
  // by consuming its refresh token. authHttp sends no access token and never
  // refreshes first, which would consume this token and leave the rotated one
  // live, so sign-out works after the access token has expired.
  const endHostedSession = async (refreshToken: string) => {
    try {
      await authHttp.request("/api/v1/auth/session", {
        method: "DELETE",
        body: { refresh_token: refreshToken },
      });
    } catch (err) {
      console.warn(
        "[@archastro/sdk] ending the hosted site session failed",
        err,
      );
    }
  };

  app.signOut = async () => {
    generation += 1;
    const refreshToken = current?.refreshToken;
    if (hostedSite?.authMode === "sdk" && refreshToken) {
      await endHostedSession(refreshToken);
    }
    current = null;
    client.setAccessToken("");
    client.setRefreshToken("");
    await storage.clear();
    if (gatewaySignsIn) navigateToGatewayLogout();
  };

  // Platform closes a hosted site's socket when its access token expires.
  // Before a socket (re)connects, refresh the token if it is due. Resolves
  // once the refresh settles; a failed refresh is logged, not thrown, so the
  // socket still tries and Platform's refusal reaches the caller.
  const refreshIfDue = async (): Promise<void> => {
    const session = current;
    if (!session?.refreshToken) return;
    const expiresAt = accessTokenExpiresAt(
      session.accessToken,
      session.accessTokenExpiresAt,
    );
    if (
      expiresAt === null ||
      Date.now() < expiresAt - ACCESS_TOKEN_REFRESH_SKEW_MS
    ) {
      return;
    }
    await client.http.refreshAccessToken().catch((err: unknown) => {
      console.warn(
        "[@archastro/sdk] could not refresh the access token before reconnecting",
        err,
      );
    });
  };

  app.createSocket = (socketConfig) => {
    if (gatewaySignsIn) {
      // The gateway's socket relay adds the visitor's token from its cookie.
      return createPlatformSocket({
        apiBaseUrl: baseUrl,
        publishableKey,
        socketPath,
        socketConfig,
      });
    }
    const accessToken = current?.accessToken;
    if (!accessToken) {
      throw new Error("Not signed in — call restore() or signIn() first");
    }
    if (!hostedSite) {
      const opts: PlatformSocketOptions = {
        apiBaseUrl: baseUrl,
        accessToken,
        publishableKey,
        socketConfig,
      };
      return createPlatformSocket(opts);
    }
    const socket = createPlatformSocket({
      apiBaseUrl: baseUrl,
      getAccessToken: () => current?.accessToken,
      publishableKey,
      socketPath,
      socketConfig,
    });
    socket.onEvent((event) => {
      if (event.type !== "open") void refreshIfDue();
    });
    return socket;
  };

  app.startFederatedSignIn = async (provider, signInOptions) => {
    if (!hostedSite) {
      throw new Error(
        "startFederatedSignIn is available on hosted sdk sites only",
      );
    }
    refuseGatewaySignIn();
    await startHostedFederatedSignIn(provider, signInOptions);
  };

  app.completeFederatedSignIn = async () => {
    if (hostedSite?.authMode !== "sdk") return null;
    const returned = takeHostedFederatedReturn();
    if (!returned) return null;
    const data = await authHttp.request<Record<string, unknown>>(
      "/api/v1/auth/federated/token",
      {
        method: "POST",
        body: { code: returned.code, code_verifier: returned.verifier },
      },
    );
    // Only a redeemed code replaces whoever was signed in; a refused one
    // (thrown above) leaves the current session as it was.
    const previousRefreshToken = current?.refreshToken;
    const session = await app.signIn(
      mapTokens(data),
      extractUserFromAuthResponse(data) as AppSession["user"],
    );
    if (previousRefreshToken && previousRefreshToken !== session.refreshToken) {
      await endHostedSession(previousRefreshToken);
    }
    return session;
  };

  return app;
}
