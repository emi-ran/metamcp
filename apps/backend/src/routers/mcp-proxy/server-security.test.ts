import express from "express";
import type { Server } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findByUuid: vi.fn(),
  start: vi.fn(async () => {}),
  transport: vi.fn(),
}));

vi.mock("@/utils/logger", () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../../db/repositories", () => ({ mcpServersRepository: { findByUuid: mocks.findByUuid } }));
vi.mock("../../db/repositories/oauth-sessions.repo", () => ({ oauthSessionsRepository: {} }));
vi.mock("../../lib/metamcp/client", () => ({ transformDockerUrl: (url: string) => url }));
vi.mock("../../middleware/better-auth-mcp.middleware", () => ({
  betterAuthMcpMiddleware: (req: express.Request, _res: express.Response, next: express.NextFunction) => {
    (req as express.Request & { user: { id: string } }).user = { id: "user-a" };
    next();
  },
}));
vi.mock("../../lib/stdio-transport/process-managed-transport", () => ({
  ProcessManagedStdioTransport: class {
    start = mocks.start;
    constructor(options: unknown) { mocks.transport(options); }
  },
}));
vi.mock("@modelcontextprotocol/sdk/server/sse.js", () => ({
  SSEServerTransport: class {
    sessionId = "test-session";
    constructor(_path: string, private res: express.Response) {}
    async start() { this.res.end(); }
  },
}));
vi.mock("../../lib/mcp-proxy", () => ({ default: vi.fn() }));
vi.mock("../../lib/metamcp/mcp-server-pool", () => ({ mcpServerPool: { handleServerCrashWithoutNamespace: vi.fn() } }));
vi.mock("spawn-rx", () => ({ findActualExecutable: (command: string, args: string[]) => ({ cmd: command, args }) }));

import serverRouter from "./server";

describe("STDIO proxy authorization", () => {
  let server: Server;
  let baseUrl: string;
  const record = { uuid: "server-1", user_id: "user-a", type: "STDIO", command: "registered-command", args: ["registered-arg"], env: { REGISTERED_SECRET: "registered-value" }, error_status: "NONE" };

  beforeAll(async () => {
    const app = express();
    app.use(serverRouter);
    await new Promise<void>((resolve) => { server = app.listen(0, resolve); });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing test server address");
    baseUrl = `http://127.0.0.1:${address.port}`;
  });
  afterAll(async () => {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  });
  beforeEach(() => { mocks.findByUuid.mockReset(); mocks.transport.mockClear(); mocks.start.mockClear(); mocks.findByUuid.mockResolvedValue({ ...record }); });

  async function connect(params: Record<string, string>) {
    return fetch(`${baseUrl}/stdio?${new URLSearchParams({ transportType: "STDIO", serverUuid: "server-1", ...params })}`);
  }

  it.each<[Record<string, string>]>([
    [{ command: "arbitrary-command" }],
    [{ args: "--malicious" }],
    [{ env: JSON.stringify({ REGISTERED_SECRET: "attacker-value" }) }],
  ])("rejects client-supplied configuration %o", async (params) => {
    expect((await connect(params)).status).toBe(500);
    expect(mocks.transport).not.toHaveBeenCalled();
    expect(mocks.findByUuid).not.toHaveBeenCalled();
  });

  it("rejects another user's private server", async () => {
    mocks.findByUuid.mockResolvedValue({ ...record, user_id: "user-b" });
    expect((await connect({})).status).toBe(500);
    expect(mocks.transport).not.toHaveBeenCalled();
  });

  it.each(["user-a", null])("uses registered configuration for owner %s", async (user_id) => {
    mocks.findByUuid.mockResolvedValue({ ...record, user_id });
    expect((await connect({})).status).toBe(200);
    expect(mocks.transport).toHaveBeenCalledWith(expect.objectContaining({
      command: "registered-command", args: ["registered-arg"],
      env: expect.objectContaining({ REGISTERED_SECRET: "registered-value" }),
    }));
  });

  it.each([undefined, "ERROR", "UNKNOWN"])("fails closed for status %s", async (error_status) => {
    mocks.findByUuid.mockResolvedValue({ ...record, error_status });
    expect((await connect({})).status).toBe(500);
    expect(mocks.transport).not.toHaveBeenCalled();
  });

  it("fails closed when lookup fails", async () => {
    mocks.findByUuid.mockRejectedValue(new Error("database unavailable"));
    expect((await connect({})).status).toBe(500);
    expect(mocks.transport).not.toHaveBeenCalled();
  });
});
