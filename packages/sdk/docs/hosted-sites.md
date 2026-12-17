---
title: Hosted sites
group: Guides
---

# Hosted sites

A hosted site is a static site ArchAstro serves at `<slug>.archastro.app`.
Its pages call Platform through the site's own origin: the hosting gateway
proxies `/.archastro/api/v1/*` and the socket at
`/.archastro/socket/api/websocket` to Platform and adds the app's publishable
key. On a site page, create the client with no `baseUrl` and no key:

```ts
import { PlatformClient } from "@archastro/sdk";

const client = PlatformClient.forApp({});
```

The gateway injects a runtime script that defines
`globalThis.archastro.resolveRuntime()`. `forApp` reads its `apiBaseUrl`
(`/.archastro`) and auth mode, and `client.hostedSite` reports what it found.
Base URL resolution:

1. An explicit `baseUrl` option. It always wins, and the client then behaves
   as it does off hosted sites.
2. The runtime's `apiBaseUrl`. It is ignored, with a console warning, unless
   it is a same-origin path (one leading `/`).
3. The default, `https://platform.archastro.ai`, which needs a
   `publishableKey`.

`storage` is optional. Without it the session lives in memory and a reload
signs the user out; pass a `SessionStorage` over `localStorage` or
`sessionStorage` to keep it.

## Auth modes

The site's auth mode (`authMode` in the runtime; a runtime without it is
`gateway`) decides who signs the visitor in.

|                             | `gateway` (default)                                      | `sdk`                                                                       |
| --------------------------- | -------------------------------------------------------- | --------------------------------------------------------------------------- |
| Who signs the visitor in    | The gateway, before the page loads                       | The page, through this SDK                                                  |
| Tokens on API calls         | None; the gateway adds the visitor's                     | The page's own token, bound to the site and limited to the site's scopes    |
| `signIn`, `passwordless.*`, `startFederatedSignIn` | Throw `HostedSiteAuthError` (`gateway_sign_in`) | Work as usual                                               |
| `restore()`                 | Resolves `null`; a stored token is never used            | Restores the stored session                                                 |
| `signOut()`                 | Sends the browser to `/.archastro/auth/logout`           | Sends the refresh token to `DELETE auth/session`, then clears the session   |
| `createSocket()`            | Connects with no token; the gateway adds the visitor's   | Connects with the page's token and refreshes it before reconnecting         |

A call outside the site's scopes answers `403 insufficient_scope`. Requests
use the browser's default same-origin credentials mode; tokens never travel
in cookies.

## Sign in on an `sdk` site

```ts
const client = PlatformClient.forApp({ storage });
await client.restore();

// Password
await client.signIn(await client.auth.login(email, password));

// Emailed code
await client.passwordless.requestLoginCode({ email });
const { tokens, user } = await client.passwordless.verifyCode({ email, code });
await client.signIn(tokens, user);
```

The access token lasts 15 minutes. A `401` refreshes it through the proxy and
retries, as off hosted sites.

`signOut()` ends the site session on Platform with the refresh token alone,
so it works after the access token has expired, and it never refreshes first.

### Google, GitHub and Stripe

```ts
// On the sign-in page
await client.startFederatedSignIn("github", { callbackPath: "/auth/callback" });

// On /auth/callback
const session = await client.completeFederatedSignIn();
```

`startFederatedSignIn` keeps a PKCE verifier in this tab's `sessionStorage`
and sends the browser to the site's gateway, which starts Platform's sign-in
with the site's own address as the return. The site's address needs no
callback registration with the provider. `callbackPath` must be a path on
the site that starts with a single `/`; anything else throws a `TypeError`.

`completeFederatedSignIn` reads the one-time code Platform put in the URL
fragment, removes that parameter from the address bar (the rest of the query
and fragment stay, so hash routers keep their route), and redeems it with the verifier
through the proxy (`POST auth/federated/token`). It then signs in and ends
the session it replaced. It resolves `null` on any other page, and throws
`HostedSiteAuthError` (`federated_sign_in_failed`) when Platform refused the
sign-in (its `reason` holds Platform's reason code, such as `no_org_access`;
the `?error=` parameter is removed from the address) or this tab
did not start a sign-in in the last 10 minutes. A code Platform refuses
rejects with the `ApiError` and keeps the current session.

## Real-time

```ts
import { ApiChatChannel } from "@archastro/sdk";

const socket = client.createSocket();
await socket.connect();
const chat = await ApiChatChannel.joinUserThread(socket, threadId);
chat.onMessageAdded((payload) => {
  render((payload as { message: ChatMessage }).message);
});
```

[Live chat](./live-chat.md) covers loading the history, showing a message while
it sends, and recovering after the socket closes.

The socket connects to `wss://<site>/.archastro/socket/api/websocket`.
Platform closes an `sdk` site's socket when its access token expires; on any
close the client refreshes the token if it is due, so the reconnect sends a
fresh one. Custom-object subscriptions (`withCustomObjectSubscriptions`) use
the same site socket, and refresh a token that is due before each socket
they open.
