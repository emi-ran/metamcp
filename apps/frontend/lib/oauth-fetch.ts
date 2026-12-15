import { vanillaTrpcClient } from "./trpc";

// Fetch replacement for the MCP SDK's OAuth helpers. Authorization servers
// (e.g. auth.buffer.com) usually send no CORS headers, so the browser cannot
// call their metadata/registration endpoints directly. This routes the call
// through MetaMCP's backend, which enforces ownership and a public-host check.
export function createOAuthProxyFetch(mcpServerUuid: string) {
  return async (
    input: string | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => {
      headers[key] = value;
    });

    let body: string | undefined;
    if (typeof init?.body === "string") {
      body = init.body;
    } else if (init?.body instanceof URLSearchParams) {
      body = init.body.toString();
      headers["content-type"] ??= "application/x-www-form-urlencoded";
    }

    const method = (init?.method ?? "GET").toUpperCase();
    if (method !== "GET" && method !== "POST") {
      throw new TypeError(`Unsupported OAuth proxy method: ${method}`);
    }

    const result = await vanillaTrpcClient.frontend.oauth.proxyFetch.mutate({
      mcp_server_uuid: mcpServerUuid,
      url: String(input),
      method,
      headers,
      body,
    });
    if (!result.success) {
      throw new TypeError(
        `OAuth proxy request failed: ${result.error_description ?? result.error}`,
      );
    }
    const nullBody = [101, 204, 205, 304].includes(result.status);
    return new Response(nullBody ? null : result.body, {
      status: result.status,
      headers: result.headers,
    });
  };
}
