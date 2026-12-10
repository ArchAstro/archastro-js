import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  ApiError,
  HostedSiteAuthError,
  PlatformClient,
  resolveHostedSite,
  withCustomObjectSubscriptions,
  type AppSession,
  type SessionStorage,
} from "../src/index.js";

// These tests drive PlatformClient.forApp as a hosted site page would: the
// gateway's runtime script defines globalThis.archastro.resolveRuntime(), and
// the page builds the client with no baseUrl. Every HTTP call is captured at
// fetch and every socket at WebSocket, so the assertions are on the exact
// URL, headers, body and credentials mode the browser would send.

const origin = "https://site.archastro.app";
const user = { id: "usr_1", email: "ada@example.com" };

interface Sent {
  method: string;
  url: string;
  authorization: string | null;
  apiKey: string | null;
  credentials: RequestCredentials | undefined;
  body: unknown;
}

let sent: Sent[];
// Paths answered 401 with Platform's refusal of a spent or foreign code.
let refusedPath: RegExp | null;
// An access token the fake Platform treats as expired (401).
let expiredAccess: string | null;
let refreshes: number;
let assign: ReturnType<typeof vi.fn>;
let replaceState: ReturnType<typeof vi.fn>;
let pageStorage: Map<string, string>;
let openedSockets: FakeWebSocket[];

const json = (status: number, data: unknown) =>
  new Response(data === null ? null : JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });

const fakeFetch = async (input: string, init: RequestInit = {}) => {
  const headers = new Headers(init.headers);
  const method = init.method ?? "GET";
  sent.push({
    method,
    url: input,
    authorization: headers.get("authorization"),
    apiKey: headers.get("x-archastro-api-key"),
    credentials: init.credentials,
    body: typeof init.body === "string" ? JSON.parse(init.body) : null,
  });
  const path = new URL(input, origin).pathname;
  if (refusedPath?.test(path)) {
    return json(401, { error: { code: "authentication_error", message: "invalid_code" } });
  }
  if (/\/auth\/refresh$/.test(path)) {
    refreshes += 1;
    return json(200, {
      token: `site-access-${refreshes + 1}`,
      refresh_token: `site-refresh-${refreshes + 1}`,
      expires_in: 900,
      user,
    });
  }
  if (/\/auth\/(login|federated\/token)$/.test(path)) {
    return json(200, { token: "site-access", refresh_token: "site-refresh", expires_in: 900, user });
  }
  if (method === "DELETE" && /\/auth\/session$/.test(path)) {
    return json(204, null);
  }
  if (expiredAccess && headers.get("authorization") === `Bearer ${expiredAccess}`) {
    return json(401, { error: "unauthenticated" });
  }
  return json(200, user);
};

class FakeWebSocket {
  static readonly OPEN = 1;
  readyState = 0;
  readonly sentFrames: string[] = [];
  private readonly listeners = new Map<string, Set<(event: unknown) => void>>();

  constructor(readonly url: string) {
    openedSockets.push(this);
    setTimeout(() => {
      this.readyState = FakeWebSocket.OPEN;
      this.emit("open", {});
    }, 0);
  }

  addEventListener(type: string, listener: (event: unknown) => void) {
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, listener: (event: unknown) => void) {
    this.listeners.get(type)?.delete(listener);
  }

  send(frame: string) {
    this.sentFrames.push(frame);
  }

  close() {}

  /** Platform closing the socket, as it does when the access token expires. */
  serverClose(code = 1000) {
    this.emit("close", { code, reason: "" });
  }

  private emit(type: string, event: unknown) {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

function installRuntime(runtime: Record<string, unknown>): void {
  vi.stubGlobal(
    "archastro",
    Object.freeze({ protocolVersion: 1, resolveRuntime: () => runtime }),
  );
}

/** Places the page at a path on the site, e.g. where Platform returned it. */
function placePage(pathname = "/", search = "", hash = ""): void {
  vi.stubGlobal("location", {
    origin,
    host: "site.archastro.app",
    pathname,
    search,
    hash,
    assign,
  });
}

function memoryStorage(seed: AppSession | null = null): SessionStorage {
  let value = seed;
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

beforeEach(() => {
  sent = [];
  refusedPath = null;
  expiredAccess = null;
  refreshes = 0;
  openedSockets = [];
  assign = vi.fn();
  replaceState = vi.fn();
  pageStorage = new Map();
  vi.stubGlobal("fetch", vi.fn(fakeFetch));
  vi.stubGlobal("WebSocket", FakeWebSocket);
  vi.stubGlobal("history", { state: { page: 1 }, replaceState });
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => pageStorage.get(key) ?? null,
    setItem: (key: string, value: string) => pageStorage.set(key, value),
    removeItem: (key: string) => pageStorage.delete(key),
  });
  placePage();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("resolveHostedSite", () => {
  it("is null off hosted sites and for a runtime it cannot use", () => {
    expect(resolveHostedSite()).toBeNull();

    installRuntime({ authMode: "sdk" });
    expect(resolveHostedSite()).toBeNull();

    vi.stubGlobal("archastro", {
      resolveRuntime: () => {
        throw new Error("boom");
      },
    });
    expect(resolveHostedSite()).toBeNull();
  });

  it("ignores, with a warning, a base that is not a same-origin path", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const rejected = [
      "https://evil.example",
      "//evil.example",
      "/\\evil.example",
      // URL parsing strips tab and newline, so these read as "//evil.example".
      "/\t/evil.example",
      "/\n/evil.example",
      ".archastro",
    ];
    for (const apiBaseUrl of rejected) {
      installRuntime({ apiBaseUrl, authMode: "sdk" });
      expect(resolveHostedSite()).toBeNull();
    }
    expect(warn).toHaveBeenCalledTimes(rejected.length);
  });

  it("reads a runtime without authMode, or an unknown one, as gateway so no token is sent", () => {
    // Protocol 1 as first shipped (runtime/1/runtime.js) has no authMode.
    installRuntime({ apiBaseUrl: "/.archastro", auth: "session" });
    expect(resolveHostedSite()).toEqual({ apiBaseUrl: "/.archastro", authMode: "gateway" });

    installRuntime({ apiBaseUrl: "/.archastro", authMode: "future" });
    expect(resolveHostedSite()).toEqual({ apiBaseUrl: "/.archastro", authMode: "gateway" });
  });
});

describe("forApp off a hosted site", () => {
  it("keeps the production base, the key requirement and local-only sign-out", async () => {
    expect(() => PlatformClient.forApp({})).toThrow(/publishableKey/);

    const client = PlatformClient.forApp({ publishableKey: "pk_test", storage: memoryStorage() });
    expect(client.hostedSite).toBeNull();
    await client.signIn({ accessToken: "at", refreshToken: "rt", tokenExpiry: 900 }, user);
    await client.users.me();
    await client.signOut();

    expect(sent).toEqual([
      {
        method: "GET",
        url: "https://platform.archastro.ai/api/v1/users/me",
        authorization: "Bearer at",
        apiKey: "pk_test",
        credentials: undefined,
        body: null,
      },
    ]);
    await expect(client.startFederatedSignIn("github")).rejects.toThrow(/hosted sdk sites only/);
  });

  it("lets an explicit baseUrl win over a hosted runtime", async () => {
    installRuntime({ apiBaseUrl: "/.archastro", authMode: "gateway" });
    const client = PlatformClient.forApp({
      baseUrl: "https://api.example.com",
      publishableKey: "pk_test",
      storage: memoryStorage(),
    });
    expect(client.hostedSite).toBeNull();

    // Gateway mode would refuse this; the explicit base is not a hosted site.
    await client.signIn({ accessToken: "at", refreshToken: "rt", tokenExpiry: 900 }, user);
    await client.users.me();
    expect(sent.map((r) => [r.url, r.authorization])).toEqual([
      ["https://api.example.com/api/v1/users/me", "Bearer at"],
    ]);
  });
});

describe("forApp on a gateway-mode hosted site", () => {
  beforeEach(() => {
    // The runtime the gateway serves to gateway sites (runtime/1.1/gateway.js).
    installRuntime({ protocolVersion: 1, apiBaseUrl: "/.archastro", auth: "session", authMode: "gateway" });
  });

  it("calls the same-origin proxy with no key and no token", async () => {
    const client = PlatformClient.forApp({});
    expect(client.hostedSite).toEqual({ apiBaseUrl: "/.archastro", authMode: "gateway" });

    await client.users.me();

    // The gateway maps /.archastro/api/v1/<path> to Platform's /api/v1/<path>
    // and adds the app's key and the visitor's token from its own session.
    expect(sent).toEqual([
      {
        method: "GET",
        url: `${origin}/.archastro/api/v1/users/me`,
        authorization: null,
        apiKey: null,
        credentials: undefined,
        body: null,
      },
    ]);
  });

  it("never restores or sends a token left in storage, and drops it", async () => {
    // Left from when the site was in sdk mode.
    const storage = memoryStorage({ accessToken: "stale", refreshToken: "stale-refresh", user });
    const client = PlatformClient.forApp({ storage });

    expect(await client.restore()).toBeNull();
    expect(client.getSession()).toBeNull();
    expect(await storage.load()).toBeNull();
    await client.users.me();

    expect(sent.map((r) => [r.url, r.authorization])).toEqual([
      [`${origin}/.archastro/api/v1/users/me`, null],
    ]);
  });

  it("refuses page sign-in with a typed error and sends nothing", async () => {
    const client = PlatformClient.forApp({});
    const attempts = [
      () => client.signIn({ accessToken: "at", refreshToken: "rt", tokenExpiry: 900 }, user),
      () => client.passwordless.register({ email: "ada@example.com" }),
      () => client.passwordless.requestLoginCode({ email: "ada@example.com" }),
      () => client.passwordless.verifyCode({ email: "ada@example.com", code: "123456" }),
      () => client.startFederatedSignIn("google"),
    ];
    for (const attempt of attempts) {
      const error = await attempt().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(HostedSiteAuthError);
      expect(error).toMatchObject({ code: "gateway_sign_in" });
    }

    // A code in the address is not the page's to redeem.
    placePage("/auth/callback", "", "#archastro_code=planted");
    await expect(client.completeFederatedSignIn()).resolves.toBeNull();
    expect(sent).toEqual([]);
    expect(assign).not.toHaveBeenCalled();
  });

  it("ignores a token set directly on the client or its HttpClient", async () => {
    const client = PlatformClient.forApp({});
    client.setAccessToken("set-by-mistake");
    await client.users.me();
    client.http.setAccessToken("set-on-http");
    await client.users.me();
    expect(sent.map((r) => r.authorization)).toEqual([null, null]);
    expect(client.http.getAccessToken()).toBeUndefined();
  });

  it("signs out through the gateway's logout route", async () => {
    const client = PlatformClient.forApp({});
    await client.signOut();

    expect(assign).toHaveBeenCalledWith("/.archastro/auth/logout");
    expect(sent).toEqual([]);
  });

  it("opens the site socket with no token; the gateway adds the visitor's", async () => {
    const client = PlatformClient.forApp({});
    const socket = client.createSocket({ autoReconnect: false });
    await socket.connect();

    expect(openedSockets.map((s) => s.url)).toEqual([
      "wss://site.archastro.app/.archastro/socket/api/websocket?vsn=2.0.0",
    ]);
    await socket.disconnect();
  });
});

describe("forApp on an sdk-mode hosted site", () => {
  beforeEach(() => {
    // The runtime the gateway serves to sdk sites (runtime/1.1/sdk.js).
    installRuntime({ protocolVersion: 1, apiBaseUrl: "/.archastro", auth: "bearer", authMode: "sdk" });
  });

  it("signs in, calls, refreshes and signs out through the proxy with the page's token", async () => {
    const storage = memoryStorage();
    const client = PlatformClient.forApp({ storage });
    expect(client.hostedSite).toEqual({ apiBaseUrl: "/.archastro", authMode: "sdk" });

    // Sign in: the tokens come back in the body, not a cookie.
    await client.signIn(await client.auth.login("ada@example.com", "pw"), user);
    // An API call carries the site-bound token.
    await client.users.me();
    // Platform rejects the token as expired: the client refreshes through the
    // proxy and retries with the rotated token.
    expiredAccess = "site-access";
    await client.users.me();
    expect(await storage.load()).toMatchObject({
      accessToken: "site-access-2",
      refreshToken: "site-refresh-2",
    });
    await client.signOut();

    expect(sent.map((r) => [r.method, r.url, r.authorization])).toEqual([
      ["POST", `${origin}/.archastro/api/v1/auth/login`, null],
      ["GET", `${origin}/.archastro/api/v1/users/me`, "Bearer site-access"],
      ["GET", `${origin}/.archastro/api/v1/users/me`, "Bearer site-access"],
      ["POST", `${origin}/.archastro/api/v1/auth/refresh`, null],
      ["GET", `${origin}/.archastro/api/v1/users/me`, "Bearer site-access-2"],
      ["DELETE", `${origin}/.archastro/api/v1/auth/session`, null],
    ]);
    expect(sent[3]!.body).toEqual({ refresh_token: "site-refresh" });
    // Sign-out hands Platform the refresh token to consume, which ends the
    // site session; the page holds no cookie to clear.
    expect(sent[5]!.body).toEqual({ refresh_token: "site-refresh-2" });
    // No key (the gateway adds it) and no cross-origin credentials mode.
    expect(sent.every((r) => r.apiKey === null && r.credentials === undefined)).toBe(true);
    expect(client.getSession()).toBeNull();
    expect(await storage.load()).toBeNull();
    expect(assign).not.toHaveBeenCalled();
  });

  it("signs out with the stored refresh token even when the access token has expired", async () => {
    const client = PlatformClient.forApp({
      storage: memoryStorage({
        accessToken: "expired-access",
        refreshToken: "original-refresh",
        accessTokenExpiresAt: Date.now() - 60_000,
        user,
      }),
    });
    await client.restore();

    await client.signOut();

    // One request: no refresh first, which would consume the refresh token
    // and leave the rotated one live.
    expect(sent).toEqual([
      {
        method: "DELETE",
        url: `${origin}/.archastro/api/v1/auth/session`,
        authorization: null,
        apiKey: null,
        credentials: undefined,
        body: { refresh_token: "original-refresh" },
      },
    ]);
    expect(client.getSession()).toBeNull();
  });

  it("never brings back a session signed out while its refresh was in flight", async () => {
    const storage = memoryStorage();
    const client = PlatformClient.forApp({ storage });
    await client.signIn({ accessToken: "site-access", refreshToken: "site-refresh", tokenExpiry: 900 }, user);
    // Hold Platform's refresh answer until the user has signed out.
    let answerRefresh!: () => void;
    const refreshHeld = new Promise<void>((resolve) => (answerRefresh = resolve));
    vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
      if (input.endsWith("/auth/refresh")) await refreshHeld;
      return fakeFetch(input, init);
    }));

    const refreshing = client.http.refreshAccessToken();
    await client.signOut();
    answerRefresh();
    await expect(refreshing).rejects.toThrow(/session changed/);

    expect(client.getSession()).toBeNull();
    expect(await storage.load()).toBeNull();
    await client.users.me();
    // The held refresh is recorded when Platform answers it, after sign-out.
    // The rotated site session it returned, which nobody holds, is ended too.
    expect(sent.map((r) => [r.method, new URL(r.url).pathname, r.authorization, r.body])).toEqual([
      ["DELETE", "/.archastro/api/v1/auth/session", null, { refresh_token: "site-refresh" }],
      ["POST", "/.archastro/api/v1/auth/refresh", null, { refresh_token: "site-refresh" }],
      ["DELETE", "/.archastro/api/v1/auth/session", null, { refresh_token: "site-refresh-2" }],
      ["GET", "/.archastro/api/v1/users/me", null, null],
    ]);
  });

  it("reconnects the site socket with a refreshed token after Platform closes it at expiry", async () => {
    const client = PlatformClient.forApp({});
    // A token that is already due: Platform closes the socket at expiry.
    await client.signIn({ accessToken: "site-access", refreshToken: "site-refresh", tokenExpiry: 0 }, user);

    const socket = client.createSocket({ reconnectBackoffMs: [20] });
    await socket.connect();
    openedSockets[0]!.serverClose(1000);

    // The close refreshes through the proxy; the reconnect reads the new token.
    await vi.waitFor(() => expect(openedSockets).toHaveLength(2));
    expect(openedSockets.map((s) => new URL(s.url).searchParams.get("token"))).toEqual([
      "site-access",
      "site-access-2",
    ]);
    expect(openedSockets.every((s) => s.url.startsWith(
      "wss://site.archastro.app/.archastro/socket/api/websocket?",
    ))).toBe(true);
    expect(sent.map((r) => `${r.method} ${new URL(r.url).pathname}`)).toEqual([
      "POST /.archastro/api/v1/auth/refresh",
    ]);
    await socket.disconnect();
  });

  it("does not refresh on a socket close while the token is fresh", async () => {
    const client = PlatformClient.forApp({});
    await client.signIn({ accessToken: "site-access", refreshToken: "site-refresh", tokenExpiry: 900 }, user);

    const socket = client.createSocket({ reconnectBackoffMs: [20] });
    await socket.connect();
    openedSockets[0]!.serverClose(1006);
    await vi.waitFor(() => expect(openedSockets).toHaveLength(2));

    expect(new URL(openedSockets[1]!.url).searchParams.get("token")).toBe("site-access");
    expect(sent).toEqual([]);
    await socket.disconnect();
  });

  it("gives custom-object subscriptions the site socket", async () => {
    const RealtimePlatformClient = PlatformClient.extend(withCustomObjectSubscriptions);
    const client = RealtimePlatformClient.forApp({});
    await client.signIn({ accessToken: "site-access", refreshToken: "site-refresh", tokenExpiry: 900 }, user);

    const subscription = client.customObjectSubscriptions.subscribe({
      objectId: "cobj_1",
      onSnapshot: () => {},
      onUpdate: () => {},
      onStateChange: () => {},
      onError: () => {},
    });
    await vi.waitFor(() => expect(openedSockets).toHaveLength(1));
    subscription.close();

    const url = new URL(openedSockets[0]!.url);
    expect(`${url.host}${url.pathname}`).toBe("site.archastro.app/.archastro/socket/api/websocket");
    expect(url.searchParams.get("token")).toBe("site-access");
  });

  it("refreshes an expired token before a custom-object subscription reconnects", async () => {
    const RealtimePlatformClient = PlatformClient.extend(withCustomObjectSubscriptions);
    const client = RealtimePlatformClient.forApp({});
    await client.signIn({ accessToken: "site-access", refreshToken: "site-refresh", tokenExpiry: 60 }, user);

    const subscription = client.customObjectSubscriptions.subscribe({
      objectId: "cobj_1",
      maxReconnectDelayMs: 20,
      onSnapshot: () => {},
      onUpdate: () => {},
      onStateChange: () => {},
      onError: () => {},
    });
    // The token is fresh: the first socket needs no refresh.
    await vi.waitFor(() => expect(openedSockets).toHaveLength(1));
    expect(sent).toEqual([]);

    // Two minutes on the token has expired and Platform closes the socket.
    const later = Date.now() + 120_000;
    vi.spyOn(Date, "now").mockReturnValue(later);
    openedSockets[0]!.serverClose(1000);

    // The subscription refreshes through the proxy before its next socket.
    await vi.waitFor(() => expect(openedSockets).toHaveLength(2));
    subscription.close();
    expect(openedSockets.map((s) => new URL(s.url).searchParams.get("token"))).toEqual([
      "site-access",
      "site-access-2",
    ]);
    expect(sent.map((r) => `${r.method} ${new URL(r.url).pathname}`)).toEqual([
      "POST /.archastro/api/v1/auth/refresh",
    ]);
  });
});

describe("federated sign-in on an sdk-mode hosted site", () => {
  const pendingKey = "archastro:federated-sign-in";

  beforeEach(() => {
    installRuntime({ apiBaseUrl: "/.archastro", authMode: "sdk" });
  });

  const sha256 = (value: string) => createHash("sha256").update(value).digest("base64url");

  it("starts at the site's gateway with only a PKCE challenge, and calls no API", async () => {
    const client = PlatformClient.forApp({});

    await client.startFederatedSignIn("github", { callbackPath: "/signed-in" });

    // The tab keeps the verifier; the navigation carries only its hash.
    const pending = JSON.parse(pageStorage.get(pendingKey)!);
    expect(pending.verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(assign).toHaveBeenCalledTimes(1);
    const target = new URL(assign.mock.calls[0]![0] as string, origin);
    expect(target.pathname).toBe("/.archastro/auth/federated/github");
    expect(Object.fromEntries(target.searchParams)).toEqual({
      code_challenge: sha256(pending.verifier),
      callback_path: "/signed-in",
    });
    expect(sent).toEqual([]);
  });

  it("refuses a callbackPath that is not a path on this site", async () => {
    const client = PlatformClient.forApp({});
    for (const callbackPath of [
      "https://evil.example/cb",
      "//evil.example/cb",
      "/\\evil.example",
      "javascript:alert(1)",
      "auth/callback",
      "/a b",
      "/\tcb",
    ]) {
      await expect(client.startFederatedSignIn("github", { callbackPath })).rejects.toThrow(
        /callbackPath/,
      );
    }
    expect(pageStorage.has(pendingKey)).toBe(false);
    expect(assign).not.toHaveBeenCalled();
  });

  it("takes only its code out of the fragment and keeps the rest", async () => {
    const client = PlatformClient.forApp({});
    pageStorage.set(pendingKey, JSON.stringify({ verifier: "page-verifier", startedAt: Date.now() }));
    placePage("/auth/callback", "?tab=1", "#archastro_code=one-time&view=inbox");

    await client.completeFederatedSignIn();

    expect(sent[0]!.body).toEqual({ code: "one-time", code_verifier: "page-verifier" });
    expect(replaceState).toHaveBeenCalledWith({ page: 1 }, "", "/auth/callback?tab=1#view=inbox");
  });

  it("finishes on the return page: redeems the code with the verifier and replaces the session", async () => {
    const client = PlatformClient.forApp({});
    await client.signIn({ accessToken: "old-access", refreshToken: "old-refresh", tokenExpiry: 900 }, user);
    pageStorage.set(pendingKey, JSON.stringify({ verifier: "page-verifier", startedAt: Date.now() }));
    placePage("/auth/callback", "?tab=1", "#archastro_code=one-time");

    const session = await client.completeFederatedSignIn();

    expect(session).toMatchObject({ accessToken: "site-access", refreshToken: "site-refresh", user });
    expect(sent).toEqual([
      {
        method: "POST",
        url: `${origin}/.archastro/api/v1/auth/federated/token`,
        authorization: null,
        apiKey: null,
        credentials: undefined,
        body: { code: "one-time", code_verifier: "page-verifier" },
      },
      // The session it replaced is ended with its own refresh token.
      {
        method: "DELETE",
        url: `${origin}/.archastro/api/v1/auth/session`,
        authorization: null,
        apiKey: null,
        credentials: undefined,
        body: { refresh_token: "old-refresh" },
      },
    ]);
    // The code leaves the address bar and the verifier leaves the tab.
    expect(replaceState).toHaveBeenCalledWith({ page: 1 }, "", "/auth/callback?tab=1");
    expect(pageStorage.has(pendingKey)).toBe(false);
    await client.users.me();
    expect(sent[2]!.authorization).toBe("Bearer site-access");
  });

  it("never redeems a code this tab did not start, or started too long ago", async () => {
    const client = PlatformClient.forApp({});
    placePage("/auth/callback", "", "#archastro_code=planted");
    const pendings = [
      null,
      // No usable start time.
      { verifier: "v", startedAt: "soon" },
      // Older than Platform's 10-minute sign-in state.
      { verifier: "old", startedAt: Date.now() - 11 * 60 * 1000 },
    ];
    for (const pending of pendings) {
      if (pending) pageStorage.set(pendingKey, JSON.stringify(pending));
      await expect(client.completeFederatedSignIn()).rejects.toMatchObject({
        code: "federated_sign_in_failed",
      });
      expect(pageStorage.has(pendingKey)).toBe(false);
    }
    expect(replaceState).toHaveBeenCalledTimes(pendings.length);
    expect(sent).toEqual([]);
    expect(client.getSession()).toBeNull();
  });

  it("keeps the current session when Platform refuses the code", async () => {
    const client = PlatformClient.forApp({});
    await client.signIn({ accessToken: "current-access", refreshToken: "current-refresh", tokenExpiry: 900 }, user);
    pageStorage.set(pendingKey, JSON.stringify({ verifier: "page-verifier", startedAt: Date.now() }));
    placePage("/auth/callback", "", "#archastro_code=spent");
    refusedPath = /\/auth\/federated\/token$/;

    const error = await client.completeFederatedSignIn().catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 401, message: "invalid_code" });
    // Only the redemption went out: no sign-out, and the session stays.
    expect(sent.map((r) => `${r.method} ${new URL(r.url).pathname}`)).toEqual([
      "POST /.archastro/api/v1/auth/federated/token",
    ]);
    expect(client.getSession()?.accessToken).toBe("current-access");
  });

  it("reports Platform's refusal and leaves other pages alone", async () => {
    const client = PlatformClient.forApp({});

    // Not a return page: nothing happens.
    placePage("/", "?q=1", "");
    await expect(client.completeFederatedSignIn()).resolves.toBeNull();
    // An error with no sign-in started here is not this tab's either.
    placePage("/auth/callback", "?error=no_org_access", "");
    await expect(client.completeFederatedSignIn()).resolves.toBeNull();

    // A stale sign-in from long ago does not make the app's own ?error= ours.
    pageStorage.set(pendingKey, JSON.stringify({ verifier: "v", startedAt: Date.now() - 11 * 60 * 1000 }));
    await expect(client.completeFederatedSignIn()).resolves.toBeNull();

    // Platform sent the browser back with an error for this tab's attempt.
    pageStorage.set(pendingKey, JSON.stringify({ verifier: "v", startedAt: Date.now() }));
    placePage("/auth/callback", "?error=no_org_access&tab=2", "#/inbox");
    const error = await client.completeFederatedSignIn().catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "federated_sign_in_failed", reason: "no_org_access" });
    expect((error as Error).message).not.toContain("no_org_access");
    // Only the error leaves the address; the app's query and fragment stay.
    expect(replaceState).toHaveBeenCalledWith({ page: 1 }, "", "/auth/callback?tab=2#/inbox");
    expect(pageStorage.has(pendingKey)).toBe(false);

    // A value that is not a plain reason code is not passed on.
    pageStorage.set(pendingKey, JSON.stringify({ verifier: "v", startedAt: Date.now() }));
    placePage("/auth/callback", "?error=%3Cimg%20src%3Dx%3E", "");
    const odd = await client.completeFederatedSignIn().catch((e: unknown) => e);
    expect(odd).toMatchObject({ code: "federated_sign_in_failed" });
    expect((odd as { reason?: string }).reason).toBeUndefined();
    expect((odd as Error).message).not.toContain("img");
    expect(replaceState).toHaveBeenLastCalledWith({ page: 1 }, "", "/auth/callback");
    expect(sent).toEqual([]);
  });
});
