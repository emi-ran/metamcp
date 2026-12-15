import { describe, expect, it, vi } from "vitest";

import {
  isBlockedAddress,
  ProxyFetchError,
  proxyOAuthFetch,
} from "./proxy-fetch";

describe("isBlockedAddress", () => {
  it.each([
    "127.0.0.1",
    "10.1.2.3",
    "192.168.0.5",
    "172.16.0.1",
    "169.254.169.254",
    "0.0.0.0",
    "::1",
    "fd00::1",
    "::ffff:127.0.0.1",
  ])("blocks %s", (ip) => expect(isBlockedAddress(ip)).toBe(true));

  it.each(["8.8.8.8", "93.184.216.34", "2606:4700:4700::1111"])(
    "allows %s",
    (ip) => expect(isBlockedAddress(ip)).toBe(false),
  );
});

describe("proxyOAuthFetch", () => {
  it("rejects loopback targets", async () => {
    await expect(
      proxyOAuthFetch(
        { url: "https://127.0.0.1/x", method: "GET", trustedHost: null },
        vi.fn(),
      ),
    ).rejects.toBeInstanceOf(ProxyFetchError);
  });

  it("rejects plain http for third-party hosts", async () => {
    await expect(
      proxyOAuthFetch(
        { url: "http://8.8.8.8/x", method: "GET", trustedHost: null },
        vi.fn(),
      ),
    ).rejects.toMatchObject({ code: "invalid_url" });
  });

  it("relays status, body and allowed headers only", async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response('{"ok":true}', {
          status: 201,
          headers: { "content-type": "application/json", "set-cookie": "a=b" },
        }),
    );
    const result = await proxyOAuthFetch(
      {
        url: "https://8.8.8.8/register",
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: "secret" },
        body: "{}",
        trustedHost: null,
      },
      fetchImpl as unknown as typeof fetch,
    );
    expect(result).toEqual({
      status: 201,
      headers: { "content-type": "application/json" },
      body: '{"ok":true}',
    });
    const sent = (fetchImpl.mock.calls[0] as unknown[])[1] as RequestInit;
    expect(sent.headers).toEqual({ "content-type": "application/json" });
  });

  it("re-validates redirect targets", async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://10.0.0.1/internal" },
        }),
    );
    await expect(
      proxyOAuthFetch(
        { url: "https://8.8.8.8/x", method: "GET", trustedHost: null },
        fetchImpl as unknown as typeof fetch,
      ),
    ).rejects.toMatchObject({ code: "blocked_target" });
  });
});
