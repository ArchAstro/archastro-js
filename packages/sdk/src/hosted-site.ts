/**
 * Hosted sites (hand-maintained public surface).
 *
 * On a hosted site page (`<slug>.archastro.app`), create the client with
 * `PlatformClient.forApp()` and no `baseUrl`: it finds the site's same-origin
 * proxy and auth mode in the gateway's runtime. See the "Hosted sites" guide.
 */
export {
  HostedSiteAuthError,
  resolveHostedSite,
  type HostedAuthMode,
  type HostedFederatedSignInOptions,
  type HostedSite,
  type HostedSiteAuthErrorCode,
} from "./runtime/hosted-site.js";
