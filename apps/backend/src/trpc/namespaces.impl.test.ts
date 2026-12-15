import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../db", () => ({
  db: {
    select: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
  },
}));

vi.mock("../db/repositories", () => ({
  namespacesRepository: {
    findByUuid: vi.fn(),
    create: vi.fn(),
    duplicate: vi.fn(),
    findAllAccessibleToUser: vi.fn(),
    findByUuidWithServers: vi.fn(),
    update: vi.fn(),
    deleteByUuid: vi.fn(),
    findToolsByNamespaceUuid: vi.fn(),
  },
  namespaceMappingsRepository: {
    bulkUpdateToolStatusByNamespace: vi.fn(),
    updateServerStatus: vi.fn(),
    updateToolStatus: vi.fn(),
    updateToolOverrides: vi.fn(),
    bulkUpsertNamespaceToolMappings: vi.fn(),
  },
  mcpServersRepository: {
    findByUuid: vi.fn(),
  },
  toolsRepository: {
    findByUuid: vi.fn(),
    bulkUpsert: vi.fn(),
  },
}));

vi.mock("../lib/metamcp/metamcp-middleware/tool-overrides.functional", () => ({
  clearOverrideCache: vi.fn(),
  mapOverrideNameToOriginal: vi.fn(),
}));

vi.mock("../lib/metamcp/metamcp-server-pool", () => ({
  metaMcpServerPool: {
    releaseNamespace: vi.fn(),
    ensureIdleServerForNewNamespace: vi.fn().mockResolvedValue(undefined),
    invalidateIdleServer: vi.fn().mockResolvedValue(undefined),
    invalidateOpenApiSessions: vi.fn().mockResolvedValue(undefined),
    cleanupIdleServer: vi.fn().mockResolvedValue(undefined),
  },
}));

vi.mock("../utils/logger", () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import {
  BulkUpdateNamespaceToolStatusRequestSchema,
  BulkUpdateNamespaceToolStatusResponseSchema,
  CreateNamespaceRequestSchema,
  UpdateNamespaceRequestSchema,
  ToolStatusEnum,
} from "@repo/zod-types";

import { namespacesImplementations } from "./namespaces.impl";
import {
  mcpServersRepository,
  namespaceMappingsRepository,
  namespacesRepository,
  toolsRepository,
} from "../db/repositories";
import { metaMcpServerPool } from "../lib/metamcp/metamcp-server-pool";
import { mapOverrideNameToOriginal } from "../lib/metamcp/metamcp-middleware/tool-overrides.functional";

describe("Bulk update namespace tool status", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("validates request and response schemas", () => {
    const validRequest = {
      namespaceUuid: "123e4567-e89b-12d3-a456-426614174000",
      status: ToolStatusEnum.enum.ACTIVE,
    };
    const parsedRequest =
      BulkUpdateNamespaceToolStatusRequestSchema.safeParse(validRequest);
    expect(parsedRequest.success).toBe(true);

    const invalidRequest = {
      namespaceUuid: "invalid-uuid",
      status: "INVALID_STATUS",
    };
    const parsedInvalid =
      BulkUpdateNamespaceToolStatusRequestSchema.safeParse(invalidRequest);
    expect(parsedInvalid.success).toBe(false);

    const validResponse = {
      success: true,
      message: "Updated status to ACTIVE for 5 tools",
      updatedCount: 5,
    };
    const parsedResponse =
      BulkUpdateNamespaceToolStatusResponseSchema.safeParse(validResponse);
    expect(parsedResponse.success).toBe(true);
  });

  it("returns error if namespace not found", async () => {
    vi.mocked(namespacesRepository.findByUuid).mockResolvedValueOnce(
      undefined,
    );

    const result = await namespacesImplementations.bulkUpdateToolStatus(
      {
        namespaceUuid: "123e4567-e89b-12d3-a456-426614174000",
        status: ToolStatusEnum.enum.INACTIVE,
      },
      "user-1",
    );

    expect(result).toEqual({
      success: false,
      message: "Namespace not found",
    });
  });

  it("returns error if user does not own namespace", async () => {
    vi.mocked(namespacesRepository.findByUuid).mockResolvedValueOnce({
      uuid: "123e4567-e89b-12d3-a456-426614174000",
      name: "Test Namespace",
      description: null,
      created_at: new Date(),
      updated_at: new Date(),
      user_id: "other-user",
      dynamicToolDiscovery: false,
    });

    const result = await namespacesImplementations.bulkUpdateToolStatus(
      {
        namespaceUuid: "123e4567-e89b-12d3-a456-426614174000",
        status: ToolStatusEnum.enum.ACTIVE,
      },
      "user-1",
    );

    expect(result).toEqual({
      success: false,
      message:
        "Access denied: You can only update tool status for namespaces you own",
    });
  });

  it("passes the tool list through so only those tools are updated", async () => {
    const toolUuid = "223e4567-e89b-12d3-a456-426614174001";
    vi.mocked(namespacesRepository.findByUuid).mockResolvedValueOnce({
      uuid: "123e4567-e89b-12d3-a456-426614174000",
      name: "Test Namespace",
      description: null,
      created_at: new Date(),
      updated_at: new Date(),
      user_id: "user-1",
      dynamicToolDiscovery: false,
    });
    vi.mocked(
      namespaceMappingsRepository.bulkUpdateToolStatusByNamespace,
    ).mockResolvedValueOnce([]);

    await namespacesImplementations.bulkUpdateToolStatus(
      {
        namespaceUuid: "123e4567-e89b-12d3-a456-426614174000",
        status: ToolStatusEnum.enum.INACTIVE,
        toolUuids: [toolUuid],
      },
      "user-1",
    );

    expect(
      namespaceMappingsRepository.bulkUpdateToolStatusByNamespace,
    ).toHaveBeenCalledWith(
      "123e4567-e89b-12d3-a456-426614174000",
      "INACTIVE",
      [toolUuid],
    );
  });

  it("successfully updates all tools in namespace for owner", async () => {
    vi.mocked(namespacesRepository.findByUuid).mockResolvedValueOnce({
      uuid: "123e4567-e89b-12d3-a456-426614174000",
      name: "Test Namespace",
      description: null,
      created_at: new Date(),
      updated_at: new Date(),
      user_id: "user-1",
      dynamicToolDiscovery: false,
    });

    vi.mocked(
      namespaceMappingsRepository.bulkUpdateToolStatusByNamespace,
    ).mockResolvedValueOnce([
      {
        uuid: "mapping-1",
        namespace_uuid: "123e4567-e89b-12d3-a456-426614174000",
        tool_uuid: "tool-1",
        mcp_server_uuid: "server-1",
        status: "ACTIVE",
        override_name: null,
        override_title: null,
        override_description: null,
        override_annotations: null,
        created_at: new Date(),
      },
      {
        uuid: "mapping-2",
        namespace_uuid: "123e4567-e89b-12d3-a456-426614174000",
        tool_uuid: "tool-2",
        mcp_server_uuid: "server-1",
        status: "ACTIVE",
        override_name: null,
        override_title: null,
        override_description: null,
        override_annotations: null,
        created_at: new Date(),
      },
    ]);

    const result = await namespacesImplementations.bulkUpdateToolStatus(
      {
        namespaceUuid: "123e4567-e89b-12d3-a456-426614174000",
        status: ToolStatusEnum.enum.ACTIVE,
      },
      "user-1",
    );

    expect(result).toEqual({
      success: true,
      message: "Updated status to ACTIVE for 2 tools",
      updatedCount: 2,
    });
    expect(
      namespaceMappingsRepository.bulkUpdateToolStatusByNamespace,
    ).toHaveBeenCalledWith(
      "123e4567-e89b-12d3-a456-426614174000",
      "ACTIVE",
      undefined,
    );
    expect(metaMcpServerPool.invalidateIdleServer).toHaveBeenCalledWith(
      "123e4567-e89b-12d3-a456-426614174000",
    );
    expect(metaMcpServerPool.invalidateOpenApiSessions).toHaveBeenCalledWith([
      "123e4567-e89b-12d3-a456-426614174000",
    ]);
  });
});

describe("Namespace update server mappings", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("preserves existing server mappings when an edit submits an empty selection", async () => {
    vi.mocked(namespacesRepository.findByUuid).mockResolvedValueOnce({
      uuid: "123e4567-e89b-12d3-a456-426614174000",
      name: "Test Namespace",
      description: null,
      created_at: new Date(),
      updated_at: new Date(),
      user_id: "user-1",
      dynamicToolDiscovery: false,
    });
    vi.mocked(namespacesRepository.update).mockResolvedValueOnce({
      uuid: "123e4567-e89b-12d3-a456-426614174000",
      name: "Renamed Namespace",
      description: null,
      created_at: new Date(),
      updated_at: new Date(),
      user_id: "user-1",
      dynamicToolDiscovery: false,
    });

    const result = await namespacesImplementations.update(
      {
        uuid: "123e4567-e89b-12d3-a456-426614174000",
        name: "Renamed Namespace",
        description: "",
        mcpServerUuids: [],
      },
      "user-1",
    );

    expect(result.success).toBe(true);
    expect(namespacesRepository.update).toHaveBeenCalledWith(
      expect.objectContaining({ mcpServerUuids: undefined }),
    );
  });
});

describe("Namespace dynamic tool discovery", () => {
  const uuid = "123e4567-e89b-12d3-a456-426614174000";
  const namespace = {
    uuid, name: "Test Namespace", description: null,
    created_at: new Date(), updated_at: new Date(), user_id: "user-1",
    dynamicToolDiscovery: true,
  };

  beforeEach(() => vi.clearAllMocks());

  it("accepts omitted settings and rejects non-boolean values", () => {
    expect(CreateNamespaceRequestSchema.safeParse({ name: namespace.name }).success).toBe(true);
    expect(CreateNamespaceRequestSchema.safeParse({ name: namespace.name, dynamicToolDiscovery: "true" }).success).toBe(false);
    expect(UpdateNamespaceRequestSchema.safeParse({ uuid, name: namespace.name, dynamicToolDiscovery: false }).success).toBe(true);
    expect(UpdateNamespaceRequestSchema.safeParse({ uuid, name: namespace.name, dynamicToolDiscovery: null }).success).toBe(false);
  });

  it("leaves the setting unchanged when an update omits it", async () => {
    vi.mocked(namespacesRepository.findByUuid).mockResolvedValueOnce(namespace);
    vi.mocked(namespacesRepository.update).mockResolvedValueOnce(namespace);
    const result = await namespacesImplementations.update({ uuid, name: namespace.name }, "user-1");
    expect(namespacesRepository.update).toHaveBeenCalledWith(
      expect.objectContaining({ dynamicToolDiscovery: undefined }),
    );
    expect(result.data?.dynamicToolDiscovery).toBe(true);
  });

  it("passes the create setting through and returns it", async () => {
    vi.mocked(namespacesRepository.create).mockResolvedValueOnce(namespace);
    const result = await namespacesImplementations.create({
      name: namespace.name, dynamicToolDiscovery: true,
    }, "user-1");
    expect(namespacesRepository.create).toHaveBeenCalledWith(
      expect.objectContaining({ dynamicToolDiscovery: true }),
    );
    expect(result.data?.dynamicToolDiscovery).toBe(true);
  });

  it("updates the setting without dropping false and returns it", async () => {
    vi.mocked(namespacesRepository.findByUuid).mockResolvedValueOnce(namespace);
    vi.mocked(namespacesRepository.update).mockResolvedValueOnce({
      ...namespace, dynamicToolDiscovery: false,
    });
    const result = await namespacesImplementations.update({
      uuid, name: namespace.name, dynamicToolDiscovery: false,
    }, "user-1");
    expect(namespacesRepository.update).toHaveBeenCalledWith(
      expect.objectContaining({ dynamicToolDiscovery: false }),
    );
    expect(result.data?.dynamicToolDiscovery).toBe(false);
  });

  it("submits the existing server selection when changing discovery", async () => {
    const serverUuid = "123e4567-e89b-12d3-a456-426614174001";
    vi.mocked(mcpServersRepository.findByUuid).mockResolvedValueOnce({
      uuid: serverUuid, name: "Server", description: null, type: "STDIO",
      command: "server", args: [], env: {}, url: null, error_status: "NONE",
      created_at: new Date("2024-01-01T00:00:00Z"), bearerToken: null,
      headers: {}, forward_headers: {}, user_id: "user-1",
    });
    vi.mocked(namespacesRepository.findByUuid).mockResolvedValueOnce(namespace);
    vi.mocked(namespacesRepository.update).mockResolvedValueOnce({
      ...namespace, dynamicToolDiscovery: false,
    });

    const result = await namespacesImplementations.update({
      uuid, name: namespace.name, dynamicToolDiscovery: false,
      mcpServerUuids: [serverUuid],
    }, "user-1");

    expect(result.success).toBe(true);
    expect(result.data?.dynamicToolDiscovery).toBe(false);
    expect(namespacesRepository.update).toHaveBeenCalledWith(
      expect.objectContaining({ dynamicToolDiscovery: false, mcpServerUuids: [serverUuid] }),
    );
  });

  it("preserves the setting in list and get responses", async () => {
    vi.mocked(namespacesRepository.findAllAccessibleToUser).mockResolvedValueOnce([namespace]);
    vi.mocked(namespacesRepository.findByUuidWithServers).mockResolvedValueOnce({ ...namespace, servers: [] });
    const list = await namespacesImplementations.list("user-1");
    const get = await namespacesImplementations.get({ uuid }, "user-1");
    expect(list.success && list.data[0].dynamicToolDiscovery).toBe(true);
    expect(get.data?.dynamicToolDiscovery).toBe(true);
  });
});

describe("Namespace ownership authorization", () => {
  const uuid = "123e4567-e89b-12d3-a456-426614174000";
  const namespace = {
    uuid, name: "Namespace", description: null, created_at: new Date(),
    updated_at: new Date(), user_id: "user-1", dynamicToolDiscovery: false,
  };
  const mutations = [
    { name: "delete", run: () => namespacesImplementations.delete({ uuid }, "user-1"), write: () => namespacesRepository.deleteByUuid },
    { name: "update", run: () => namespacesImplementations.update({ uuid, name: "Namespace" }, "user-1"), write: () => namespacesRepository.update },
    { name: "server status", run: () => namespacesImplementations.updateServerStatus({ namespaceUuid: uuid, serverUuid: uuid, status: "ACTIVE" }, "user-1"), write: () => namespaceMappingsRepository.updateServerStatus },
    { name: "tool status", run: () => namespacesImplementations.updateToolStatus({ namespaceUuid: uuid, serverUuid: uuid, toolUuid: uuid, status: "ACTIVE" }, "user-1"), write: () => namespaceMappingsRepository.updateToolStatus },
    { name: "bulk tool status", run: () => namespacesImplementations.bulkUpdateToolStatus({ namespaceUuid: uuid, status: "ACTIVE" }, "user-1"), write: () => namespaceMappingsRepository.bulkUpdateToolStatusByNamespace },
    { name: "tool overrides", run: () => namespacesImplementations.updateToolOverrides({ namespaceUuid: uuid, serverUuid: uuid, toolUuid: uuid }, "user-1"), write: () => namespaceMappingsRepository.updateToolOverrides },
    { name: "refresh tools", run: () => namespacesImplementations.refreshTools({ namespaceUuid: uuid, tools: [] }, "user-1"), write: () => namespaceMappingsRepository.bulkUpsertNamespaceToolMappings },
  ];

  beforeEach(() => vi.clearAllMocks());

  for (const mutation of mutations) {
    it.each([null, "other-user"])(`denies ${mutation.name} for owner %s`, async (owner) => {
      vi.mocked(namespacesRepository.findByUuid).mockResolvedValueOnce({ ...namespace, user_id: owner });
      const result = await mutation.run();
      expect(result.success).toBe(false);
      expect(result.message).toContain("Access denied");
      expect(mutation.write()).not.toHaveBeenCalled();
    });
  }

  for (const mutation of mutations) {
    it(`allows the owner to perform ${mutation.name}`, async () => {
      vi.mocked(namespacesRepository.findByUuid).mockResolvedValueOnce(namespace);
      if (mutation.name === "delete") vi.mocked(namespacesRepository.deleteByUuid).mockResolvedValueOnce(namespace as never);
      if (mutation.name === "update") vi.mocked(namespacesRepository.update).mockResolvedValueOnce(namespace);
      if (mutation.name === "server status") vi.mocked(namespaceMappingsRepository.updateServerStatus).mockResolvedValueOnce({} as never);
      if (mutation.name === "tool status") vi.mocked(namespaceMappingsRepository.updateToolStatus).mockResolvedValueOnce({} as never);
      if (mutation.name === "tool overrides") vi.mocked(namespaceMappingsRepository.updateToolOverrides).mockResolvedValueOnce({} as never);
      if (mutation.name === "bulk tool status") vi.mocked(namespaceMappingsRepository.bulkUpdateToolStatusByNamespace).mockResolvedValueOnce([]);
      expect((await mutation.run()).success).toBe(true);
      if (mutation.name !== "refresh tools") expect(mutation.write()).toHaveBeenCalled();
    });
  }

  it.each([null, "other-user"])("rejects creation for owner %s", async (owner) => {
    const result = await namespacesImplementations.create({ name: "Namespace", user_id: owner }, "user-1");
    expect(result.success).toBe(false);
    expect(namespacesRepository.create).not.toHaveBeenCalled();
  });

  it.each([undefined, "user-1"])("creates a private namespace for the caller with owner %s", async (owner) => {
    vi.mocked(namespacesRepository.create).mockResolvedValueOnce(namespace);
    const result = await namespacesImplementations.create({ name: "Namespace", user_id: owner }, "user-1");
    expect(result.success).toBe(true);
    expect(namespacesRepository.create).toHaveBeenCalledWith(expect.objectContaining({ user_id: "user-1" }));
  });

  it.each([null, "other-user"])("rejects ownership change to %s", async (owner) => {
    vi.mocked(namespacesRepository.findByUuid).mockResolvedValueOnce(namespace);
    const result = await namespacesImplementations.update({ uuid, name: "Namespace", user_id: owner }, "user-1");
    expect(result.success).toBe(false);
    expect(namespacesRepository.update).not.toHaveBeenCalled();
  });

  it("allows the owner to retain ownership", async () => {
    vi.mocked(namespacesRepository.findByUuid).mockResolvedValueOnce(namespace);
    vi.mocked(namespacesRepository.update).mockResolvedValueOnce(namespace);
    const result = await namespacesImplementations.update({ uuid, name: "Namespace", user_id: "user-1" }, "user-1");
    expect(result.success).toBe(true);
  });

  it("preserves public namespace reads", async () => {
    const publicNamespace = { ...namespace, user_id: null };
    vi.mocked(namespacesRepository.findAllAccessibleToUser).mockResolvedValueOnce([publicNamespace]);
    vi.mocked(namespacesRepository.findByUuidWithServers).mockResolvedValueOnce({ ...publicNamespace, servers: [] });
    vi.mocked(namespacesRepository.findByUuid).mockResolvedValueOnce(publicNamespace);
    vi.mocked(namespacesRepository.findToolsByNamespaceUuid).mockResolvedValueOnce([]);
    expect((await namespacesImplementations.list("user-1")).success).toBe(true);
    expect((await namespacesImplementations.get({ uuid }, "user-1")).success).toBe(true);
    expect((await namespacesImplementations.getTools({ namespaceUuid: uuid }, "user-1")).success).toBe(true);
  });
});

describe("Namespace tool refresh server authorization", () => {
  const uuid = "123e4567-e89b-12d3-a456-426614174000";
  const serverUuid = "123e4567-e89b-12d3-a456-426614174001";
  const namespace = {
    uuid, name: "Namespace", description: null, created_at: new Date(),
    updated_at: new Date(), user_id: "user-1", dynamicToolDiscovery: false,
  };
  const server = { uuid: serverUuid, name: "Server", user_id: "user-1" };
  const input = { namespaceUuid: uuid, tools: [{ name: "Server__tool", inputSchema: {} }] };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(namespacesRepository.findByUuid).mockResolvedValueOnce(namespace);
    vi.mocked(mapOverrideNameToOriginal).mockImplementation(async (name) => name);
  });

  it.each([
    { label: "unmapped", servers: [] },
    { label: "another user's", servers: [{ ...server, user_id: "other-user" }] },
    { label: "public", servers: [{ ...server, user_id: null }] },
    { label: "ambiguous", servers: [server, { ...server, uuid }] },
  ])("rejects $label servers before writing", async ({ servers }) => {
    vi.mocked(namespacesRepository.findByUuidWithServers).mockResolvedValueOnce({ ...namespace, servers } as never);
    const result = await namespacesImplementations.refreshTools(input, "user-1");
    expect(result.success).toBe(false);
    expect(toolsRepository.bulkUpsert).not.toHaveBeenCalled();
    expect(namespaceMappingsRepository.bulkUpsertNamespaceToolMappings).not.toHaveBeenCalled();
  });

  it("refreshes tools for an owned server mapped to the namespace", async () => {
    vi.mocked(namespacesRepository.findByUuidWithServers).mockResolvedValueOnce({ ...namespace, servers: [server] } as never);
    vi.mocked(toolsRepository.bulkUpsert).mockResolvedValueOnce([{ uuid: "tool-1" }] as never);
    vi.mocked(namespaceMappingsRepository.bulkUpsertNamespaceToolMappings).mockResolvedValueOnce([{}] as never);
    const result = await namespacesImplementations.refreshTools(input, "user-1");
    expect(result.success).toBe(true);
    expect(toolsRepository.bulkUpsert).toHaveBeenCalledWith(expect.objectContaining({ mcpServerUuid: serverUuid }));
    expect(namespaceMappingsRepository.bulkUpsertNamespaceToolMappings).toHaveBeenCalled();
  });
});

describe("duplicate namespace", () => {
  const sourceUuid = "11111111-1111-4111-8111-111111111111";
  const base = {
    uuid: sourceUuid,
    name: "work",
    description: null,
    dynamicToolDiscovery: false,
    created_at: new Date(),
    updated_at: new Date(),
  };

  beforeEach(() => vi.clearAllMocks());

  it("rejects another user's namespace before copying", async () => {
    vi.mocked(namespacesRepository.findByUuid).mockResolvedValueOnce({ ...base, user_id: "other-user" } as never);
    const result = await namespacesImplementations.duplicate({ uuid: sourceUuid, name: "work-copy" }, "user-1");
    expect(result.success).toBe(false);
    expect(namespacesRepository.duplicate).not.toHaveBeenCalled();
  });

  it("copies an owned namespace for the caller", async () => {
    vi.mocked(namespacesRepository.findByUuid).mockResolvedValueOnce({ ...base, user_id: "user-1" } as never);
    vi.mocked(namespacesRepository.duplicate).mockResolvedValueOnce({ ...base, uuid: "22222222-2222-4222-8222-222222222222", name: "work-copy", user_id: "user-1" } as never);
    const result = await namespacesImplementations.duplicate({ uuid: sourceUuid, name: "work-copy" }, "user-1");
    expect(result.success).toBe(true);
    expect(namespacesRepository.duplicate).toHaveBeenCalledWith({ sourceUuid, name: "work-copy", user_id: "user-1" });
  });

  it("reports a duplicate name clearly", async () => {
    vi.mocked(namespacesRepository.findByUuid).mockResolvedValueOnce({ ...base, user_id: "user-1" } as never);
    vi.mocked(namespacesRepository.duplicate).mockRejectedValueOnce({ constraint: "namespaces_name_user_unique_idx" });
    const result = await namespacesImplementations.duplicate({ uuid: sourceUuid, name: "work" }, "user-1");
    expect(result).toMatchObject({ success: false, message: "A namespace with this name already exists" });
  });
});
