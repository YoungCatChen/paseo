import { HttpsProxyAgent } from "https-proxy-agent";
import { SocksProxyAgent } from "socks-proxy-agent";
import { afterEach, expect, test, vi } from "vitest";
import { withRelayProxy } from "./relay-proxy";

afterEach(() => vi.unstubAllEnvs());

test("preserves WebSocket options without a relay proxy", () => {
  const options = { handshakeTimeout: 10_000 };
  expect(withRelayProxy(options)).toBe(options);
});

test("adds the configured SOCKS relay proxy", () => {
  vi.stubEnv("PASEO_RELAY_PROXY", "socks5h://127.0.0.1:6768");
  expect(withRelayProxy({}).agent).toBeInstanceOf(SocksProxyAgent);
});

test("adds the configured HTTP relay proxy", () => {
  vi.stubEnv("PASEO_RELAY_PROXY", "http://127.0.0.1:23128");
  expect(withRelayProxy({}).agent).toBeInstanceOf(HttpsProxyAgent);
});

test("rejects unsupported relay proxy URLs", () => {
  vi.stubEnv("PASEO_RELAY_PROXY", "ftp://127.0.0.1:21");
  expect(() => withRelayProxy({})).toThrow();
});

test("overrides the environment proxy agent with the relay proxy", () => {
  vi.stubEnv("PASEO_RELAY_PROXY", "socks5h://127.0.0.1:6768");
  const agent = new HttpsProxyAgent("http://127.0.0.1:3128");
  expect(withRelayProxy({ agent }).agent).toBeInstanceOf(SocksProxyAgent);
});

test("overrides the environment proxy agent with an HTTP relay proxy", () => {
  vi.stubEnv("PASEO_RELAY_PROXY", "http://127.0.0.1:23128");
  const agent = new HttpsProxyAgent("http://127.0.0.1:3128");
  const relayAgent = withRelayProxy({ agent }).agent;
  expect(relayAgent).toBeInstanceOf(HttpsProxyAgent);
  expect(relayAgent).not.toBe(agent);
});
