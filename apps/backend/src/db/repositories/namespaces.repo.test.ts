import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  namespace: {
    uuid: "namespace-1", name: "Namespace", description: null,
    dynamicToolDiscovery: true, user_id: "user-1",
    created_at: new Date("2024-01-01T00:00:00Z"),
    updated_at: new Date("2024-01-01T00:00:00Z"),
  },
  server: {
    uuid: "server-1", name: "Server", description: null, type: "STDIO",
    command: "server", args: [], url: null, env: {}, bearerToken: null,
    headers: {}, forward_headers: {}, error_status: null,
    created_at: new Date("2024-01-01T00:00:00Z"), user_id: "user-1",
    status: "INACTIVE",
  },
  tool: {
    uuid: "tool-1", name: "tool", description: "original", toolSchema: {},
    created_at: new Date("2024-01-01T00:00:00Z"),
    updated_at: new Date("2024-01-01T00:00:00Z"),
    mcp_server_uuid: "server-1", serverName: "Server", serverUuid: "server-1",
    status: "INACTIVE", overrideName: "custom-name", overrideTitle: "Custom title",
    overrideDescription: "Custom description", overrideAnnotations: { readOnlyHint: true },
  },
  discoveredTools: [] as { uuid: string; mcp_server_uuid: string }[],
  toolMappings: [] as { tool_uuid: string; mcp_server_uuid: string; status: string }[],
}));

vi.mock("../index", () => {
  const select = (fields: Record<string, unknown>) => {
    const rows = "overrideName" in fields
      ? [state.tool, ...state.toolMappings.map((mapping) => ({
          ...state.tool, uuid: mapping.tool_uuid, status: mapping.status,
          overrideName: null, overrideTitle: null, overrideDescription: null,
          overrideAnnotations: null,
        }))]
      : "status" in fields ? [state.server]
      : "toolUuid" in fields ? [{ toolUuid: state.tool.uuid }, ...state.toolMappings.map((mapping) => ({ toolUuid: mapping.tool_uuid }))]
      : "serverUuid" in fields ? [{ serverUuid: state.server.uuid }]
      : "mcp_server_uuid" in fields ? [{ uuid: state.tool.uuid, mcp_server_uuid: state.server.uuid }, ...state.discoveredTools]
      : [state.namespace];
    const result = Object.assign(Promise.resolve(rows), {
      orderBy: () => Promise.resolve(rows),
    });
    const query = {
      from: () => query,
      innerJoin: () => query,
      where: () => result,
    };
    return query;
  };
  const tx = {
    select,
    update: () => ({ set: (values: Partial<typeof state.namespace>) => ({
      where: () => ({ returning: async () => {
        Object.assign(state.namespace, values);
        return [state.namespace];
      } }),
    }) }),
    delete: () => { throw new Error("Existing mappings must not be deleted"); },
    insert: () => ({ values: (values: typeof state.toolMappings) => ({
      onConflictDoNothing: async () => { state.toolMappings.push(...values); },
    }) }),
  };
  return { db: { select, transaction: (fn: (transaction: typeof tx) => unknown) => fn(tx) } };
});

vi.mock("./namespace-mappings.repo", () => ({
  namespaceMappingsRepository: {
    findToolMappingsByNamespace: vi.fn().mockResolvedValue([]),
  },
}));
vi.mock("@/lib/google-workspace/provisioning", () => ({
  provisionGoogleWorkspace: vi.fn().mockResolvedValue(undefined),
}));

import { NamespacesRepository } from "./namespaces.repo";

describe("namespace discovery updates", () => {
  beforeEach(() => {
    state.namespace.dynamicToolDiscovery = true;
    state.discoveredTools = [];
    state.toolMappings = [];
    vi.clearAllMocks();
  });

  it("preserves inactive servers and tool overrides when the existing selection is resubmitted", async () => {
    const repo = new NamespacesRepository();
    const beforeServers = await repo.findByUuidWithServers(state.namespace.uuid);
    const beforeTools = await repo.findToolsByNamespaceUuid(state.namespace.uuid);

    await repo.update({
      uuid: state.namespace.uuid, name: state.namespace.name,
      dynamicToolDiscovery: false, user_id: state.namespace.user_id,
      mcpServerUuids: [state.server.uuid],
    });

    const afterServers = await repo.findByUuidWithServers(state.namespace.uuid);
    const afterTools = await repo.findToolsByNamespaceUuid(state.namespace.uuid);
    expect(afterServers?.dynamicToolDiscovery).toBe(false);
    expect(beforeServers?.servers[0]?.status).toBe("INACTIVE");
    expect(afterServers?.servers).toEqual(beforeServers?.servers);
    expect(beforeTools[0]).toMatchObject({
      status: "INACTIVE", overrideName: "custom-name", overrideTitle: "Custom title",
      overrideDescription: "Custom description", overrideAnnotations: { readOnlyHint: true },
    });
    expect(afterTools).toEqual(beforeTools);
  });

  it("maps newly discovered tools on a retained server without changing existing overrides", async () => {
    state.discoveredTools = [{ uuid: "tool-2", mcp_server_uuid: state.server.uuid }];
    const repo = new NamespacesRepository();
    const original = (await repo.findToolsByNamespaceUuid(state.namespace.uuid))[0];

    await repo.update({
      uuid: state.namespace.uuid, name: state.namespace.name,
      dynamicToolDiscovery: false, user_id: state.namespace.user_id,
      mcpServerUuids: [state.server.uuid],
    });

    const tools = await repo.findToolsByNamespaceUuid(state.namespace.uuid);
    expect(tools).toHaveLength(2);
    expect(tools.find((tool) => tool.uuid === "tool-1")).toEqual(original);
    expect(tools.find((tool) => tool.uuid === "tool-2")).toMatchObject({
      status: "ACTIVE", overrideName: null, overrideTitle: null,
      overrideDescription: null, overrideAnnotations: null,
    });
    expect((await repo.findByUuidWithServers(state.namespace.uuid))?.servers[0]?.status).toBe("INACTIVE");

    await repo.update({
      uuid: state.namespace.uuid, name: state.namespace.name,
      dynamicToolDiscovery: true, user_id: state.namespace.user_id,
      mcpServerUuids: [state.server.uuid],
    });
    expect(await repo.findToolsByNamespaceUuid(state.namespace.uuid)).toEqual(tools);
  });
});
