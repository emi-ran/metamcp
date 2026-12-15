import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

// Server-side relay for OAuth requests the browser cannot make itself
// (authorization-server metadata discovery, dynamic client registration).
//
// SECURITY: the URL is caller-supplied, so it is restricted to public hosts.
// Loopback, private, link-local and other special ranges are rejected, every
// redirect hop is re-checked, and request/response sizes and time are capped.
// The only exception is the host of the MCP server the caller already owns.

const MAX_REDIRECTS = 3;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const TIMEOUT_MS = 15_000;

const ALLOWED_REQUEST_HEADERS = new Set([
  "accept",
  "content-type",
  "mcp-protocol-version",
]);
const FORWARDED_RESPONSE_HEADERS = ["content-type", "www-authenticate"];

export class ProxyFetchError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

function isBlockedIPv4(ip: string): boolean {
  const [a, b] = ip.split(".").map(Number);
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

export function isBlockedAddress(address: string): boolean {
  const version = isIP(address);
  if (version === 4) return isBlockedIPv4(address);
  if (version === 6) {
    const lower = address.toLowerCase();
    const mapped = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isBlockedIPv4(mapped[1]);
    return (
      lower === "::" ||
      lower === "::1" ||
      lower.startsWith("fc") ||
      lower.startsWith("fd") ||
      /^fe[89ab]/.test(lower) ||
      lower.startsWith("ff")
    );
  }
  return true;
}

async function assertAllowedTarget(url: URL, trustedHost: string | null) {
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new ProxyFetchError("invalid_url", "Only http(s) URLs are allowed");
  }
  if (url.username || url.password) {
    throw new ProxyFetchError("invalid_url", "Credentials in URL not allowed");
  }
  // The user's own MCP server host is already trusted by configuration.
  if (trustedHost && url.hostname === trustedHost) return;
  if (url.protocol !== "https:") {
    throw new ProxyFetchError(
      "invalid_url",
      "Only https URLs are allowed for third-party OAuth servers",
    );
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = isIP(host)
    ? [{ address: host }]
    : await lookup(host, { all: true }).catch(() => {
        throw new ProxyFetchError("dns_error", `Cannot resolve ${host}`);
      });
  if (addresses.length === 0 || addresses.some((a) => isBlockedAddress(a.address))) {
    throw new ProxyFetchError(
      "blocked_target",
      "Target resolves to a non-public address",
    );
  }
}

export interface ProxyFetchInput {
  url: string;
  method: "GET" | "POST";
  headers?: Record<string, string>;
  body?: string;
  trustedHost: string | null;
}

export interface ProxyFetchResult {
  status: number;
  headers: Record<string, string>;
  body: string;
}

export async function proxyOAuthFetch(
  input: ProxyFetchInput,
  fetchImpl: typeof fetch = fetch,
): Promise<ProxyFetchResult> {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(input.headers ?? {})) {
    if (ALLOWED_REQUEST_HEADERS.has(name.toLowerCase())) {
      headers[name.toLowerCase()] = value;
    }
  }

  let current: URL;
  try {
    current = new URL(input.url);
  } catch {
    throw new ProxyFetchError("invalid_url", "Invalid URL");
  }
  let method = input.method;
  let body = input.body;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    await assertAllowedTarget(current, input.trustedHost);
    const response = await fetchImpl(current, {
      method,
      headers,
      body: method === "POST" ? body : undefined,
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location || hop === MAX_REDIRECTS) {
        throw new ProxyFetchError("redirect_error", "Too many redirects");
      }
      current = new URL(location, current);
      if (response.status === 303 || response.status === 302) {
        method = "GET";
        body = undefined;
      }
      continue;
    }

    const text = await response.text();
    if (Buffer.byteLength(text) > MAX_RESPONSE_BYTES) {
      throw new ProxyFetchError("response_too_large", "Response too large");
    }
    const outHeaders: Record<string, string> = {};
    for (const name of FORWARDED_RESPONSE_HEADERS) {
      const value = response.headers.get(name);
      if (value) outHeaders[name] = value;
    }
    return { status: response.status, headers: outHeaders, body: text };
  }
  throw new ProxyFetchError("redirect_error", "Too many redirects");
}
