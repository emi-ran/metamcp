import {
  DatabaseTool,
  ToolCreateInput,
  ToolUpsertInput,
} from "@repo/zod-types";
import { and, eq, notExists, notInArray, sql } from "drizzle-orm";

import { db } from "../index";
import { namespaceToolMappingsTable, toolsTable } from "../schema";

export class ToolsRepository {
  async findByMcpServerUuid(mcpServerUuid: string): Promise<DatabaseTool[]> {
    return await db
      .select()
      .from(toolsTable)
      .where(eq(toolsTable.mcp_server_uuid, mcpServerUuid))
      .orderBy(toolsTable.name);
  }

  async create(input: ToolCreateInput): Promise<DatabaseTool> {
    const [createdTool] = await db.insert(toolsTable).values(input).returning();

    return createdTool;
  }

  async bulkUpsert(
    input: ToolUpsertInput,
    executor: Pick<typeof db, "insert"> = db,
  ): Promise<DatabaseTool[]> {
    if (!input.tools || input.tools.length === 0) {
      return [];
    }

    // Format tools for database insertion
    const toolsToInsert = input.tools.map((tool) => ({
      name: tool.name,
      description: tool.description || "",
      toolSchema: {
        type: "object" as const,
        ...tool.inputSchema,
      },
      mcp_server_uuid: input.mcpServerUuid,
    }));

    // Batch insert all tools with upsert
    const result = await executor
      .insert(toolsTable)
      .values(toolsToInsert)
      .onConflictDoUpdate({
        target: [toolsTable.mcp_server_uuid, toolsTable.name],
        set: {
          description: sql`excluded.description`,
          toolSchema: sql`excluded.tool_schema`,
          updated_at: new Date(),
        },
      })
      .returning();

    return result;
  }

  async findByUuid(uuid: string): Promise<DatabaseTool | undefined> {
    const [tool] = await db
      .select()
      .from(toolsTable)
      .where(eq(toolsTable.uuid, uuid))
      .limit(1);

    return tool;
  }

  async deleteByUuid(uuid: string): Promise<DatabaseTool | undefined> {
    const [deletedTool] = await db
      .delete(toolsTable)
      .where(eq(toolsTable.uuid, uuid))
      .returning();

    return deletedTool;
  }

  async syncTools(input: ToolUpsertInput): Promise<{
    upserted: DatabaseTool[];
    deleted: DatabaseTool[];
  }> {
    // Empty discovery may be transient. Never treat it as a reset.
    if (!input.tools.length) return { upserted: [], deleted: [] };

    return db.transaction(async (tx) => {
      const upserted = await this.bulkUpsert(input, tx);

      // Deleting a mapped tool cascades to user settings in every namespace.
      // Keep those rows even when a server returns a partial catalog.
      const mapped = tx
        .select({ uuid: namespaceToolMappingsTable.tool_uuid })
        .from(namespaceToolMappingsTable)
        .where(eq(namespaceToolMappingsTable.tool_uuid, toolsTable.uuid));
      const deleted = await tx
        .delete(toolsTable)
        .where(
          and(
            eq(toolsTable.mcp_server_uuid, input.mcpServerUuid),
            notInArray(toolsTable.name, input.tools.map((tool) => tool.name)),
            notExists(mapped),
          ),
        )
        .returning();

      return { upserted, deleted };
    });
  }
}

export const toolsRepository = new ToolsRepository();
