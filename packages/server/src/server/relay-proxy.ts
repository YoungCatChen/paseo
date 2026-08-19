import type { Agent } from "node:http";
import { HttpsProxyAgent } from "https-proxy-agent";
import { SocksProxyAgent } from "socks-proxy-agent";
import type { ClientOptions } from "ws";

export function withRelayProxy(options: ClientOptions): ClientOptions {
  const proxyUrl = process.env.PASEO_RELAY_PROXY?.trim();
  return proxyUrl ? { ...options, agent: relayProxyAgent(proxyUrl) } : options;
}

function relayProxyAgent(proxyUrl: string): Agent {
  const { protocol } = new URL(proxyUrl);
  // HttpsProxyAgent always tunnels with CONNECT, so ws:// works through HTTPS-only proxies too.
  if (protocol === "http:" || protocol === "https:") return new HttpsProxyAgent(proxyUrl);
  return new SocksProxyAgent(proxyUrl);
}
