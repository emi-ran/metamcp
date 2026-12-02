import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./metamcp-proxy", () => ({ createServer: vi.fn() }));
vi.mock("./fetch-metamcp", () => ({ getMcpServers: vi.fn() }));
vi.mock("./mcp-server-pool", () => ({
  mcpServerPool: { cleanupAll: vi.fn(), getPoolStatus: vi.fn() },
}));
vi.mock("../config.service", () => ({ configService: {} }));
vi.mock("../admin-mcp/admin-session-context", () => ({
  clearAdminToolsContext: vi.fn(),
  setAdminToolsContext: vi.fn(),
}));
vi.mock("@/utils/logger", () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { MetaMcpServerPool } from "./metamcp-server-pool";

type PoolInternals = {
  activeServers: Record<string, unknown>;
  sessionToNamespace: Record<string, string>;
};

const instance = (sendToolListChanged: () => Promise<void>) => ({
  server: { sendToolListChanged },
  cleanup: vi.fn(),
  internalSessionId: "internal",
});

describe("MetaMcpServerPool.notifyToolListChanged", () => {
  let pool: MetaMcpServerPool;
  let internals: PoolInternals;

  beforeEach(() => {
    pool = new (MetaMcpServerPool as unknown as new () => MetaMcpServerPool)();
    internals = pool as unknown as PoolInternals;
  });

  it("notifies only client sessions of the given namespace", () => {
    const sameNs = vi.fn().mockResolvedValue(undefined);
    const otherNs = vi.fn().mockResolvedValue(undefined);
    const openApi = vi.fn().mockResolvedValue(undefined);
    internals.activeServers = {
      s1: instance(sameNs),
      s2: instance(otherNs),
      openapi_ns1: instance(openApi),
    };
    internals.sessionToNamespace = {
      s1: "ns1",
      s2: "ns2",
      openapi_ns1: "ns1",
    };

    pool.notifyToolListChanged("ns1");

    expect(sameNs).toHaveBeenCalledTimes(1);
    expect(otherNs).not.toHaveBeenCalled();
    expect(openApi).not.toHaveBeenCalled();
  });

  it("does not throw when a session transport is gone", async () => {
    const failing = vi.fn().mockRejectedValue(new Error("Not connected"));
    const healthy = vi.fn().mockResolvedValue(undefined);
    internals.activeServers = {
      s1: instance(failing),
      s2: instance(healthy),
    };
    internals.sessionToNamespace = { s1: "ns1", s2: "ns1" };

    expect(() => pool.notifyToolListChanged("ns1")).not.toThrow();
    await Promise.resolve();

    expect(failing).toHaveBeenCalledTimes(1);
    expect(healthy).toHaveBeenCalledTimes(1);
  });
});
