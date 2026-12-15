import {
  DatabaseNamespace,
  DatabaseNamespaceTool,
  DatabaseNamespaceWithServers,
  NamespaceCreateInput,
  NamespaceUpdateInput,
} from "@repo/zod-types";
import { and, desc, eq, inArray, isNull, or } from "drizzle-orm";

import { db } from "../index";
import {
  mcpServersTable,
  namespaceServerMappingsTable,
  namespacesTable,
  namespaceToolMappingsTable,
  toolsTable,
} from "../schema";
import { provisionGoogleWorkspace } from "@/lib/google-workspace/provisioning";

const GOOGLE_WORKSPACE_SERVER_UUID = "00000000-0000-4000-8000-000000000021";

function defaultNamespaceToolStatus(serverUuid: string): "ACTIVE" | "INACTIVE" {
  // Workspace catalog remains opt-in per tool even after server enabled.
  return serverUuid === GOOGLE_WORKSPACE_SERVER_UUID ? "INACTIVE" : "ACTIVE";
}

export class NamespacesRepository {
  async create(input: NamespaceCreateInput): Promise<DatabaseNamespace> {
    const createdNamespace = await db.transaction(async (tx) => {
      // Create the namespace
      const [createdNamespace] = await tx
        .insert(namespacesTable)
        .values({
          name: input.name,
          description: input.description,
          dynamicToolDiscovery: input.dynamicToolDiscovery,
          user_id: input.user_id,
        })
        .returning();

      if (!createdNamespace) {
        throw new Error("Failed to create namespace");
      }

      // If mcp server UUIDs are provided, create the mappings with default ACTIVE status
      if (input.mcpServerUuids && input.mcpServerUuids.length > 0) {
        const mappings = input.mcpServerUuids.map((serverUuid) => ({
          namespace_uuid: createdNamespace.uuid,
          mcp_server_uuid: serverUuid,
          status: "ACTIVE" as const,
        }));

        await tx.insert(namespaceServerMappingsTable).values(mappings);

        // Also create namespace-tool mappings for all tools of the selected servers
        const serverTools = await tx
          .select({
            uuid: toolsTable.uuid,
            mcp_server_uuid: toolsTable.mcp_server_uuid,
          })
          .from(toolsTable)
          .where(inArray(toolsTable.mcp_server_uuid, input.mcpServerUuids));

        if (serverTools.length > 0) {
          const toolMappings = serverTools.map((tool) => ({
            namespace_uuid: createdNamespace.uuid,
            tool_uuid: tool.uuid,
            mcp_server_uuid: tool.mcp_server_uuid,
            status: defaultNamespaceToolStatus(tool.mcp_server_uuid),
          }));

          await tx.insert(namespaceToolMappingsTable).values(toolMappings);
        }
      }

      return createdNamespace;
    });
    await provisionGoogleWorkspace(createdNamespace.uuid);
    return createdNamespace;
  }

  // Copy a namespace with its server and tool mappings (status and overrides).
  // Endpoints and API keys are not copied; they reference the original.
  async duplicate(input: {
    sourceUuid: string;
    name: string;
    user_id: string;
  }): Promise<DatabaseNamespace> {
    const created = await db.transaction(async (tx) => {
      const [source] = await tx
        .select()
        .from(namespacesTable)
        .where(eq(namespacesTable.uuid, input.sourceUuid))
        .limit(1);
      if (!source) {
        throw new Error("Namespace not found");
      }

      const [copy] = await tx
        .insert(namespacesTable)
        .values({
          name: input.name,
          description: source.description,
          dynamicToolDiscovery: source.dynamicToolDiscovery,
          user_id: input.user_id,
        })
        .returning();
      if (!copy) {
        throw new Error("Failed to create namespace");
      }

      const serverMappings = await tx
        .select()
        .from(namespaceServerMappingsTable)
        .where(eq(namespaceServerMappingsTable.namespace_uuid, source.uuid));
      if (serverMappings.length > 0) {
        await tx.insert(namespaceServerMappingsTable).values(
          serverMappings.map((mapping) => ({
            namespace_uuid: copy.uuid,
            mcp_server_uuid: mapping.mcp_server_uuid,
            status: mapping.status,
          })),
        );
      }

      const toolMappings = await tx
        .select()
        .from(namespaceToolMappingsTable)
        .where(eq(namespaceToolMappingsTable.namespace_uuid, source.uuid));
      if (toolMappings.length > 0) {
        await tx.insert(namespaceToolMappingsTable).values(
          toolMappings.map((mapping) => ({
            namespace_uuid: copy.uuid,
            tool_uuid: mapping.tool_uuid,
            mcp_server_uuid: mapping.mcp_server_uuid,
            status: mapping.status,
            override_name: mapping.override_name,
            override_title: mapping.override_title,
            override_description: mapping.override_description,
            override_annotations: mapping.override_annotations,
          })),
        );
      }

      return copy;
    });
    await provisionGoogleWorkspace(created.uuid);
    return created;
  }

  async findAll(): Promise<DatabaseNamespace[]> {
    return await db
      .select({
        uuid: namespacesTable.uuid,
        name: namespacesTable.name,
        description: namespacesTable.description,
        dynamicToolDiscovery: namespacesTable.dynamicToolDiscovery,
        created_at: namespacesTable.created_at,
        updated_at: namespacesTable.updated_at,
        user_id: namespacesTable.user_id,
      })
      .from(namespacesTable)
      .orderBy(desc(namespacesTable.created_at));
  }

  // Find namespaces accessible to a specific user (public + user's own namespaces)
  async findAllAccessibleToUser(userId: string): Promise<DatabaseNamespace[]> {
    return await db
      .select({
        uuid: namespacesTable.uuid,
        name: namespacesTable.name,
        description: namespacesTable.description,
        dynamicToolDiscovery: namespacesTable.dynamicToolDiscovery,
        created_at: namespacesTable.created_at,
        updated_at: namespacesTable.updated_at,
        user_id: namespacesTable.user_id,
      })
      .from(namespacesTable)
      .where(
        or(
          isNull(namespacesTable.user_id), // Public namespaces
          eq(namespacesTable.user_id, userId), // User's own namespaces
        ),
      )
      .orderBy(desc(namespacesTable.created_at));
  }

  // Find only public namespaces (no user ownership)
  async findPublicNamespaces(): Promise<DatabaseNamespace[]> {
    return await db
      .select({
        uuid: namespacesTable.uuid,
        name: namespacesTable.name,
        description: namespacesTable.description,
        dynamicToolDiscovery: namespacesTable.dynamicToolDiscovery,
        created_at: namespacesTable.created_at,
        updated_at: namespacesTable.updated_at,
        user_id: namespacesTable.user_id,
      })
      .from(namespacesTable)
      .where(isNull(namespacesTable.user_id))
      .orderBy(desc(namespacesTable.created_at));
  }

  // Find namespaces owned by a specific user
  async findByUserId(userId: string): Promise<DatabaseNamespace[]> {
    return await db
      .select({
        uuid: namespacesTable.uuid,
        name: namespacesTable.name,
        description: namespacesTable.description,
        dynamicToolDiscovery: namespacesTable.dynamicToolDiscovery,
        created_at: namespacesTable.created_at,
        updated_at: namespacesTable.updated_at,
        user_id: namespacesTable.user_id,
      })
      .from(namespacesTable)
      .where(eq(namespacesTable.user_id, userId))
      .orderBy(desc(namespacesTable.created_at));
  }

  async findByUuid(uuid: string): Promise<DatabaseNamespace | undefined> {
    const [namespace] = await db
      .select({
        uuid: namespacesTable.uuid,
        name: namespacesTable.name,
        description: namespacesTable.description,
        dynamicToolDiscovery: namespacesTable.dynamicToolDiscovery,
        created_at: namespacesTable.created_at,
        updated_at: namespacesTable.updated_at,
        user_id: namespacesTable.user_id,
      })
      .from(namespacesTable)
      .where(eq(namespacesTable.uuid, uuid));

    return namespace;
  }

  // Find namespace by name within user scope (for uniqueness checks)
  async findByNameAndUserId(
    name: string,
    userId: string | null,
  ): Promise<DatabaseNamespace | undefined> {
    const [namespace] = await db
      .select({
        uuid: namespacesTable.uuid,
        name: namespacesTable.name,
        description: namespacesTable.description,
        dynamicToolDiscovery: namespacesTable.dynamicToolDiscovery,
        created_at: namespacesTable.created_at,
        updated_at: namespacesTable.updated_at,
        user_id: namespacesTable.user_id,
      })
      .from(namespacesTable)
      .where(
        and(
          eq(namespacesTable.name, name),
          userId
            ? eq(namespacesTable.user_id, userId)
            : isNull(namespacesTable.user_id),
        ),
      )
      .limit(1);

    return namespace;
  }

  async findByUuidWithServers(
    uuid: string,
  ): Promise<DatabaseNamespaceWithServers | null> {
    // First, get the namespace
    const namespace = await this.findByUuid(uuid);

    if (!namespace) {
      return null;
    }

    // Then, get servers associated with this namespace
    const serversData = await db
      .select({
        uuid: mcpServersTable.uuid,
        name: mcpServersTable.name,
        description: mcpServersTable.description,
        type: mcpServersTable.type,
        command: mcpServersTable.command,
        args: mcpServersTable.args,
        url: mcpServersTable.url,
        env: mcpServersTable.env,
        bearerToken: mcpServersTable.bearerToken,
        headers: mcpServersTable.headers,
        forward_headers: mcpServersTable.forward_headers,
        error_status: mcpServersTable.error_status,
        created_at: mcpServersTable.created_at,
        user_id: mcpServersTable.user_id,
        status: namespaceServerMappingsTable.status,
      })
      .from(mcpServersTable)
      .innerJoin(
        namespaceServerMappingsTable,
        eq(mcpServersTable.uuid, namespaceServerMappingsTable.mcp_server_uuid),
      )
      .where(eq(namespaceServerMappingsTable.namespace_uuid, uuid));

    // Format the servers without date conversion
    const servers = serversData.map((server) => ({
      uuid: server.uuid,
      name: server.name,
      description: server.description,
      type: server.type,
      command: server.command,
      args: server.args || [],
      url: server.url,
      env: server.env || {},
      bearerToken: server.bearerToken,
      headers: server.headers || {},
      forward_headers: server.forward_headers || {},
      error_status: server.error_status,
      created_at: server.created_at,
      user_id: server.user_id,
      status: server.status,
    }));

    return {
      ...namespace,
      servers,
    };
  }

  async findToolsByNamespaceUuid(
    namespaceUuid: string,
  ): Promise<DatabaseNamespaceTool[]> {
    const toolsData = await db
      .select({
        // Tool fields
        uuid: toolsTable.uuid,
        name: toolsTable.name,
        description: toolsTable.description,
        toolSchema: toolsTable.toolSchema,
        created_at: toolsTable.created_at,
        updated_at: toolsTable.updated_at,
        mcp_server_uuid: toolsTable.mcp_server_uuid,
        // Server fields
        serverName: mcpServersTable.name,
        serverUuid: mcpServersTable.uuid,
        // Namespace mapping fields
        status: namespaceToolMappingsTable.status,
        overrideName: namespaceToolMappingsTable.override_name,
        overrideTitle: namespaceToolMappingsTable.override_title,
        overrideDescription: namespaceToolMappingsTable.override_description,
        overrideAnnotations: namespaceToolMappingsTable.override_annotations,
      })
      .from(toolsTable)
      .innerJoin(
        namespaceToolMappingsTable,
        eq(toolsTable.uuid, namespaceToolMappingsTable.tool_uuid),
      )
      .innerJoin(
        mcpServersTable,
        eq(toolsTable.mcp_server_uuid, mcpServersTable.uuid),
      )
      .where(eq(namespaceToolMappingsTable.namespace_uuid, namespaceUuid))
      .orderBy(desc(toolsTable.created_at));

    return toolsData;
  }

  async deleteByUuid(uuid: string): Promise<DatabaseNamespace | undefined> {
    const [deletedNamespace] = await db
      .delete(namespacesTable)
      .where(eq(namespacesTable.uuid, uuid))
      .returning();

    return deletedNamespace;
  }

  async update(input: NamespaceUpdateInput): Promise<DatabaseNamespace> {
    const updatedNamespace = await db.transaction(async (tx) => {
      // Update the namespace
      const [updatedNamespace] = await tx
        .update(namespacesTable)
        .set({
          name: input.name,
          description: input.description,
          dynamicToolDiscovery: input.dynamicToolDiscovery,
          user_id: input.user_id,
          updated_at: new Date(),
        })
        .where(eq(namespacesTable.uuid, input.uuid))
        .returning();

      if (!updatedNamespace) {
        throw new Error("Namespace not found");
      }

      if (input.mcpServerUuids) {
        const existingMappings = await tx
          .select({ serverUuid: namespaceServerMappingsTable.mcp_server_uuid })
          .from(namespaceServerMappingsTable)
          .where(eq(namespaceServerMappingsTable.namespace_uuid, input.uuid));
        const existingServerUuids = new Set(
          existingMappings.map((mapping) => mapping.serverUuid),
        );
        const requestedServerUuids = new Set(input.mcpServerUuids);
        const addedServerUuids = [...requestedServerUuids].filter(
          (uuid) => !existingServerUuids.has(uuid),
        );
        // Workspace is provisioned for every namespace, even when omitted from
        // the editable server list. Keep its existing settings intact.
        const removedServerUuids = [...existingServerUuids].filter(
          (uuid) =>
            uuid !== GOOGLE_WORKSPACE_SERVER_UUID &&
            !requestedServerUuids.has(uuid),
        );

        if (removedServerUuids.length > 0) {
          await tx
            .delete(namespaceToolMappingsTable)
            .where(
              and(
                eq(namespaceToolMappingsTable.namespace_uuid, input.uuid),
                inArray(namespaceToolMappingsTable.mcp_server_uuid, removedServerUuids),
              ),
            );
          await tx
            .delete(namespaceServerMappingsTable)
            .where(
              and(
                eq(namespaceServerMappingsTable.namespace_uuid, input.uuid),
                inArray(namespaceServerMappingsTable.mcp_server_uuid, removedServerUuids),
              ),
            );
        }

        if (addedServerUuids.length > 0) {
          await tx.insert(namespaceServerMappingsTable).values(
            addedServerUuids.map((serverUuid) => ({
              namespace_uuid: input.uuid,
              mcp_server_uuid: serverUuid,
              status: "ACTIVE" as const,
            })),
          );
        }

        if (requestedServerUuids.size > 0) {
          const serverTools = await tx
            .select({
              uuid: toolsTable.uuid,
              mcp_server_uuid: toolsTable.mcp_server_uuid,
            })
            .from(toolsTable)
            .where(inArray(toolsTable.mcp_server_uuid, [...requestedServerUuids]));

          if (serverTools.length > 0) {
            const existingToolMappings = await tx
              .select({ toolUuid: namespaceToolMappingsTable.tool_uuid })
              .from(namespaceToolMappingsTable)
              .where(eq(namespaceToolMappingsTable.namespace_uuid, input.uuid));
            const existingToolUuids = new Set(
              existingToolMappings.map((mapping) => mapping.toolUuid),
            );
            const missingTools = serverTools.filter(
              (tool) => !existingToolUuids.has(tool.uuid),
            );

            if (missingTools.length > 0) {
              await tx
                .insert(namespaceToolMappingsTable)
                .values(
                  missingTools.map((tool) => ({
                    namespace_uuid: input.uuid,
                    tool_uuid: tool.uuid,
                    mcp_server_uuid: tool.mcp_server_uuid,
                    status: defaultNamespaceToolStatus(tool.mcp_server_uuid),
                  })),
                )
                .onConflictDoNothing({
                  target: [
                    namespaceToolMappingsTable.namespace_uuid,
                    namespaceToolMappingsTable.tool_uuid,
                  ],
                });
            }
          }
        }
      }

      return updatedNamespace;
    });
    // Namespace edits must not remove first-party Workspace provisioning.
    await provisionGoogleWorkspace(updatedNamespace.uuid);
    return updatedNamespace;
  }
}

export const namespacesRepository = new NamespacesRepository();
