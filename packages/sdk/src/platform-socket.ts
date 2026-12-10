/**
 * Platform Phoenix socket factory (hand-maintained).
 * React Native / browsers use global WebSocket (`websocket.native.ts`);
 * Node falls back to optional `ws` via `websocket.ts`.
 */
import { Socket, type SocketConfig } from "./phx_channel/socket.js";
import { platformSocketUrl } from "./runtime/url.js";

export interface PlatformSocketOptions {
  apiBaseUrl: string;
  /** Bearer token for direct platform connections. Omit for cookie-authenticated gateways. */
  accessToken?: string;
  /**
   * Reads the bearer token on every connect and reconnect instead of fixing
   * it at creation. Takes precedence over `accessToken`.
   */
  getAccessToken?: () => string | undefined;
  /** Publishable key (pk_...) — optional for user JWT paths that only need token */
  publishableKey?: string;
  /** Explicit WebSocket path, including any same-origin gateway prefix. */
  socketPath?: string;
  socketConfig?: Omit<SocketConfig, "params">;
}

/**
 * Open a Socket to the platform ApiSocket with token (+ optional api_key) params.
 */
export function createPlatformSocket(options: PlatformSocketOptions): Socket {
  const params = (): Record<string, string> => {
    const values: Record<string, string> = {};
    const accessToken = options.getAccessToken
      ? options.getAccessToken()
      : options.accessToken;
    if (accessToken) {
      values.token = accessToken;
    }
    if (options.publishableKey) {
      values.api_key = options.publishableKey;
    }
    return values;
  };
  return new Socket(platformSocketUrl(options.apiBaseUrl, options.socketPath), {
    ...options.socketConfig,
    params: options.getAccessToken ? params : params(),
  });
}

export { Socket, type SocketConfig, type SocketEvent } from "./phx_channel/socket.js";
export {
  Channel,
  ChannelError,
  ChannelReplyError,
} from "./phx_channel/channel.js";
