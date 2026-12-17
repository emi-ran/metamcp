import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { RequestOptions } from "@modelcontextprotocol/sdk/shared/protocol.js";
import {
  CallToolRequestSchema,
  CallToolResult,
  CompatibilityCallToolResultSchema,
  GetPromptRequestSchema,
  GetPromptResultSchema,
  ListPromptsRequestSchema,
  ListPromptsResult,
  ListPromptsResultSchema,
  ListResourcesRequestSchema,
  ListResourcesResult,
  ListResourcesResultSchema,
  ListResourceTemplatesRequestSchema,
  ListResourceTemplatesResultSchema,
  ListToolsRequestSchema,
  ListToolsResult,
  ListToolsResultSchema,
  ReadResourceRequestSchema,
  ReadResourceResultSchema,
  ResourceTemplate,
  Tool,
} from "@modelcontextprotocol/sdk/types.js";

import logger from "@/utils/logger";

import { googleConnectionsRepository } from "../../db/repositories";
import { namespacesRepository } from "../../db/repositories/namespaces.repo";
import { toolsImplementations } from "../../trpc/tools.impl";
import { getAdminToolsContext } from "../admin-mcp/admin-session-context";
import {
  executeAdminTool,
  getAdminToolsForMcp,
  isExposedAdminToolName,
} from "../admin-mcp/tools-registry";
import { configService } from "../config.service";
import {
  GOOGLE_WORKSPACE_SERVER_NAME,
  GOOGLE_WORKSPACE_SERVER_UUID,
  GOOGLE_WORKSPACE_TOOLS,
  GoogleWorkspaceClient,
  isGoogleWorkspaceToolName,
} from "../google-workspace/google-workspace";
import { ConnectedClient } from "./client";
import { getMcpServers } from "./fetch-metamcp";
import { extractForwardedHeaders, mergeHeaders } from "./header-forwarding";
import { requestWithSessionRecovery } from "./list-handler-recovery";
import { mcpServerPool } from "./mcp-server-pool";
import { createAuditCallToolMiddleware } from "./metamcp-middleware/audit-requests.functional";
import {
  createFilterCallToolMiddleware,
  createFilterListToolsMiddleware,
} from "./metamcp-middleware/filter-tools.functional";
import {
  CallToolHandler,
  compose,
  ListToolsHandler,
  MetaMCPHandlerContext,
} from "./metamcp-middleware/functional-middleware";
import { resolveNamespaceServer, resolveToolIdentity } from "./metamcp-middleware/tool-identity";
import {
  createToolOverridesCallToolMiddleware,
  createToolOverridesListToolsMiddleware,
  mapOverrideNameToOriginal,
} from "./metamcp-middleware/tool-overrides.functional";
import { assertToolInputElements } from "./request-limits";
import { isRecoverableBackendError } from "./session-error";
import { parseToolName } from "./tool-name-parser";
import { toolsSyncCache } from "./tools-sync-cache";
import { sanitizeName } from "./utils";

/**
 * Filter out tools that are overrides of existing tools to prevent duplicates in database
 * Uses the existing tool overrides cache for optimal performance
 */
async function filterOutOverrideTools(
  tools: Tool[],
  namespaceUuid: string,
  serverName: string,
): Promise<Tool[]> {
  if (!tools || tools.length === 0) {
    return tools;
  }

  const filteredTools: Tool[] = [];

  await Promise.allSettled(
    tools.map(async (tool) => {
      try {
        // Check if this tool name is actually an override name for an existing tool
        // by using the existing mapOverrideNameToOriginal function
        const fullToolName = `${sanitizeName(serverName)}__${tool.name}`;
        const originalName = await mapOverrideNameToOriginal(
          fullToolName,
          namespaceUuid,
          true, // use cache
        );

        // If the original name is different from the current name,
        // this tool is an override and should be filtered out
        if (originalName !== fullToolName) {
          // This is an override, skip it (don't save to database)
          return;
        }

        // This is not an override, include it
        filteredTools.push(tool);
      } catch (error) {
        logger.error(
          `Error checking if tool ${tool.name} is an override:`,
          error,
        );
        // On error, include the tool (fail-safe behavior)
        filteredTools.push(tool);
      }
    }),
  );

  return filteredTools;
}

export const createServer = async (
  namespaceUuid: string,
  sessionId: string,
  includeInactiveServers: boolean = false,
  clientRequestHeaders?: Record<string, string>,
  requestContext?: Pick<MetaMCPHandlerContext, "endpointName" | "auth"> & {
    catalogUserId?: string;
  },
) => {
  const toolToClient: Record<string, ConnectedClient> = {};
  const toolToServerUuid: Record<string, string> = {};
  const toolReadOnly: Record<string, ConnectedClient | undefined> = {};
  const promptToClient: Record<string, ConnectedClient> = {};
  const resourceToClient: Record<string, ConnectedClient> = {};
  const googleWorkspaceClient = new GoogleWorkspaceClient({
    connections: googleConnectionsRepository,
  });

  // Identity metadata survives pool eviction so every cached surface can refresh.
  const clientServerUuids = new WeakMap<ConnectedClient, string>();
  const refreshServerMappings = (uuid: string, fresh: ConnectedClient) => {
    if (!mcpServerPool.touchSession(sessionId, uuid, fresh)) return;
    clientServerUuids.set(fresh, uuid);
    for (const mappings of [toolToClient, promptToClient, resourceToClient]) {
      for (const [key, cached] of Object.entries(mappings)) {
        if (clientServerUuids.get(cached) === uuid) mappings[key] = fresh;
      }
    }
  };
  const currentCachedClient = async (cached: ConnectedClient) => {
    const uuid = clientServerUuids.get(cached);
    if (!uuid) throw new Error("Cached backend has no server identity");
    if (mcpServerPool.touchSession(sessionId, uuid, cached)) return cached;
    const serverParams = await getMcpServers(
      namespaceUuid,
      includeInactiveServers,
    );
    const params = serverParams[uuid];
    if (!params) throw new Error(`Backend server ${uuid} no longer present`);
    const forwarded = handlerContext.clientRequestHeaders
      ? extractForwardedHeaders(
          handlerContext.clientRequestHeaders,
          serverParams,
        )
      : {};
    const effectiveParams = forwarded[uuid]
      ? { ...params, headers: mergeHeaders(params.headers, forwarded[uuid]) }
      : params;
    const fresh = await mcpServerPool.getSession(
      sessionId,
      uuid,
      effectiveParams,
      namespaceUuid,
    );
    if (!fresh) throw new Error(`No current session for backend ${uuid}`);
    refreshServerMappings(uuid, fresh);
    return fresh;
  };

  // Helper function to detect if a server is the same instance
  const isSameServerInstance = (
    params: { name?: string; url?: string | null },
    _serverUuid: string,
  ): boolean => {
    // Check if server name is exactly the same as our current server instance
    // This prevents exact recursive calls to the same server
    if (params.name === `metamcp-unified-${namespaceUuid}`) {
      return true;
    }

    return false;
  };

  const namespace = await namespacesRepository.findByUuid(namespaceUuid);

  const server = new Server(
    {
      name: `metamcp-unified-${namespaceUuid}`,
      version: "1.0.0",
    },
    {
      capabilities: {
        prompts: {},
        resources: {},
        tools: { listChanged: true },
      },
      instructions: namespace?.description ?? undefined,
    },
  );

  // Create the handler context.
  // NOTE: clientRequestHeaders are captured once at session initialisation
  // (StreamableHTTP) or connection time (SSE). They are NOT refreshed on
  // subsequent requests within the same session. This is acceptable because
  // headers like Authorization are stable for a session's lifetime, but
  // callers should be aware of this if session-scoped header staleness
  // could be a concern.
  const handlerContext: MetaMCPHandlerContext = {
    namespaceUuid,
    sessionId,
    clientRequestHeaders,
    endpointName: requestContext?.endpointName || "unknown",
    auth: requestContext?.auth,
  };

  // Original List Tools Handler
  const originalListToolsHandler = async (
    request: Parameters<ListToolsHandler>[0],
    context: MetaMCPHandlerContext,
    catalogServers?: Set<string>,
  ) => {
    console.log(
      "[DEBUG-TOOLS] 🔍 tools/list called for namespace:",
      namespaceUuid,
    );
    const startTime = performance.now();
    const serverParams = await getMcpServers(
      context.namespaceUuid,
      (await namespacesRepository.findByUuid(namespaceUuid))?.dynamicToolDiscovery ? false : includeInactiveServers,
    );

    // Extract forwarded headers from client request for servers that need them
    const forwardedHeadersByServer = context.clientRequestHeaders
      ? extractForwardedHeaders(context.clientRequestHeaders, serverParams)
      : {};

    const allTools: Tool[] = [];

    // Servers that should have contributed tools but failed even after the
    // recovery retry (or had no session at all). Drives the degraded-response
    // tripwire after the fan-out — a swallowed failure returns a "successful"
    // 0-tool namespace and nobody notices until a manual restart.
    const failedServers: string[] = [];

    // Track visited servers to detect circular references - reset on each call
    const visitedServers = new Set<string>();

    // We'll filter servers during processing after getting sessions to check actual MCP server names
    const allServerEntries = Object.entries(serverParams).filter(
      ([uuid]) => !catalogServers || catalogServers.has(uuid),
    );
    const poolServerEntries = allServerEntries.filter(
      ([, params]) => params.type !== "VIRTUAL",
    );

    console.log(
      `[DEBUG-TOOLS] 📋 Processing ${allServerEntries.length} servers`,
    );

    // Cold-start warmup: if pool has 0 idle + 0 active sessions but servers
    // exist in DB, trigger a blocking warmup before tools/list responds.
    // This prevents 0-tool responses after idle timeout expires all connections.
    const poolStatus = mcpServerPool.getPoolStatus();
    if (
      poolStatus.idle === 0 &&
      poolStatus.active === 0 &&
      poolServerEntries.length > 0
    ) {
      console.log(
        `[DEBUG-TOOLS] ⚠️ Cold start: 0 idle, 0 active sessions but ${poolServerEntries.length} servers registered. Warming up...`,
      );
      for (const [uuid] of poolServerEntries) {
        await mcpServerPool.resetServerErrorState(uuid);
      }
      await mcpServerPool.ensureIdleSessions(
        Object.fromEntries(poolServerEntries),
        namespaceUuid,
      );
      const afterStatus = mcpServerPool.getPoolStatus();
      console.log(
        `[DEBUG-TOOLS] ✅ Pool warmup complete: ${afterStatus.idle} idle, ${afterStatus.active} active`,
      );
    }

    await Promise.allSettled(
      allServerEntries.map(async ([mcpServerUuid, params]) => {
        console.log(`[DEBUG-TOOLS] 🔧 Server: ${params.name || mcpServerUuid}`);

        if (
          mcpServerUuid === GOOGLE_WORKSPACE_SERVER_UUID &&
          params.name === GOOGLE_WORKSPACE_SERVER_NAME &&
          params.type === "VIRTUAL"
        ) {
          allTools.push(
            ...GOOGLE_WORKSPACE_TOOLS.map((tool) => ({
              ...tool,
              name: `${GOOGLE_WORKSPACE_SERVER_NAME}__${tool.name}`,
            })),
          );
          return;
        }

        // Skip if we've already visited this server to prevent circular references
        if (visitedServers.has(mcpServerUuid)) {
          console.log(
            `[DEBUG-TOOLS] ⏭️  Skipping already visited: ${params.name}`,
          );
          return;
        }

        // Merge forwarded headers into server params for this session
        const effectiveParams = forwardedHeadersByServer[mcpServerUuid]
          ? {
              ...params,
              headers: mergeHeaders(
                params.headers,
                forwardedHeadersByServer[mcpServerUuid],
              ),
            }
          : params;

        const session = await mcpServerPool.getSession(
          context.sessionId,
          mcpServerUuid,
          effectiveParams,
          namespaceUuid,
        );
        if (!session) {
          console.log(`[DEBUG-TOOLS] ❌ No session for: ${params.name}`);
          // No pooled session and the pool couldn't create one — server is
          // ERROR-gated, connection-capped, or unreachable. Error level: this
          // server is silently missing from the namespace's tool surface
          // until the pool recovers.
          logger.error(
            `tools/list: no session available for server ${params.name || mcpServerUuid} — excluded from namespace response (error state, connection cap, or backend unreachable)`,
          );
          failedServers.push(params.name || mcpServerUuid);
          return;
        }

        // Now check for self-referencing using the actual MCP server name
        const serverVersion = session.client.getServerVersion();
        const actualServerName = serverVersion?.name || params.name || "";
        const ourServerName = `metamcp-unified-${namespaceUuid}`;

        if (actualServerName === ourServerName) {
          logger.info(
            `Skipping self-referencing MetaMCP server: "${actualServerName}"`,
          );
          return;
        }

        // Check basic self-reference patterns
        if (isSameServerInstance(params, mcpServerUuid)) {
          return;
        }

        // Mark this server as visited
        visitedServers.add(mcpServerUuid);

        const capabilities = session.client.getServerCapabilities();
        if (!capabilities?.tools) return;

        // Use name assigned by user, fallback to name from server
        const serverName =
          params.name || session.client.getServerVersion()?.name || "";

        try {
          const toolFetchStart = performance.now();

          // Paginated tool discovery - load all pages automatically
          const fetchAllToolPages = async (
            active: ConnectedClient,
          ): Promise<Tool[]> => {
            const pages: Tool[] = [];
            let cursor: string | undefined = undefined;
            let hasMore = true;

            while (hasMore) {
              const result: ListToolsResult = await active.client.request(
                {
                  method: "tools/list",
                  params: {
                    cursor: cursor,
                    _meta: request.params?._meta,
                  },
                },
                ListToolsResultSchema,
              );

              if (result.tools && result.tools.length > 0) {
                pages.push(...result.tools);
              }

              cursor = result.nextCursor;
              hasMore = !!result.nextCursor;
            }

            return pages;
          };

          // Invalidate-and-retry-once on session-lost / transport-lost.
          // Without it a dead pooled session is never evicted from here and
          // the namespace serves 0 tools as "success" until a manual restart.
          let activeSession = session;
          const allServerTools = await requestWithSessionRecovery({
            pool: mcpServerPool,
            sessionId: context.sessionId,
            serverUuid: mcpServerUuid,
            params: effectiveParams,
            namespaceUuid,
            operation: "tools/list",
            serverName,
            session,
            attempt: fetchAllToolPages,
            onFreshSession: (fresh) => {
              activeSession = fresh;
            },
          });

          console.log(
            `[DEBUG-TOOLS] ⏱️  Fetched ${allServerTools.length} tools from ${serverName} in ${(performance.now() - toolFetchStart).toFixed(2)}ms`,
          );

          // Save original tools to database (before middleware processing)
          // This ensures we only save the actual tool names, not override names
          // Filter out tools that are overrides of existing tools to prevent duplicates
          try {
            // Skip override lookups on cache hits. Only sync writes the cache.
            const fingerprints = allServerTools.map((tool) =>
              JSON.stringify(tool),
            );
            if (toolsSyncCache.hasChanged(mcpServerUuid, fingerprints)) {
              const toolsToSave = await filterOutOverrideTools(
                allServerTools,
                namespaceUuid,
                serverName,
              );
              if (toolsToSave.length > 0) {
                // Sync with cleanup
                await toolsImplementations.sync({
                  tools: toolsToSave,
                  mcpServerUuid: mcpServerUuid,
                });
              }
            }
          } catch (dbError) {
            logger.error(
              `Error syncing tools to database for server ${serverName}:`,
              dbError,
            );
          }

          // Do not let a late discovery on an evicted identity overwrite a
          // replacement generation's routes or replay metadata.
          if (
            !mcpServerPool.touchSession(
              context.sessionId,
              mcpServerUuid,
              activeSession,
            )
          )
            return;
          for (const [key, uuid] of Object.entries(toolToServerUuid)) {
            if (uuid === mcpServerUuid) {
              delete toolToClient[key];
              delete toolToServerUuid[key];
              delete toolReadOnly[key];
            }
          }
          refreshServerMappings(mcpServerUuid, activeSession);
          // Use original tools for client response (middleware will be applied later)
          const toolsWithSource = allServerTools.map((tool) => {
            const toolName = `${sanitizeName(serverName)}__${tool.name}`;
            toolToClient[toolName] = activeSession;
            toolToServerUuid[toolName] = mcpServerUuid;
            toolReadOnly[toolName] =
              tool.annotations?.readOnlyHint === true
                ? activeSession
                : undefined;

            return {
              ...tool,
              name: toolName,
              description: tool.description,
            };
          });

          allTools.push(...toolsWithSource);
        } catch (error) {
          logger.error(`Error fetching tools from: ${serverName}`, error);
          failedServers.push(serverName || mcpServerUuid);
        }
      }),
    );

    const totalTime = performance.now() - startTime;
    console.log(
      `[DEBUG-TOOLS] ✅ tools/list completed in ${totalTime.toFixed(2)}ms, returning ${allTools.length} tools`,
    );

    // Degraded-response tripwire: a server that should have contributed tools
    // failed even after the recovery retry (or had no session). The response
    // is still returned (partial truth beats a hard error for the surviving
    // servers) but the failure must be loud enough for log-based monitoring.
    if (failedServers.length > 0) {
      logger.error(
        `tools/list DEGRADED for namespace ${namespaceUuid}: ${failedServers.length}/${allServerEntries.length} backend server(s) failed (${failedServers.join(", ")}); returning ${allTools.length} tools`,
      );
    }

    return { tools: allTools };
  };

  // Original Call Tool Handler
  const originalCallToolHandler: CallToolHandler = async (request, context) => {
    const { name, arguments: args } = request.params;

    // Parse the tool name using shared utility
    const parsed = parseToolName(name);
    if (!parsed) {
      throw new Error(`Invalid tool name format: ${name}`);
    }

    const { serverName: serverPrefix, originalToolName } = parsed;

    if (
      serverPrefix === GOOGLE_WORKSPACE_SERVER_NAME &&
      isGoogleWorkspaceToolName(originalToolName)
    ) {
      const userId = context.auth?.oauthUserId ?? context.auth?.apiKeyUserId;
      const result = await googleWorkspaceClient.execute({
        userId,
        toolName: originalToolName,
        arguments: (args ?? {}) as Record<string, unknown>,
        connectionId:
          typeof (args as Record<string, unknown> | undefined)?.connectionId ===
          "string"
            ? ((args as Record<string, unknown>).connectionId as string)
            : undefined,
        // Filter middleware runs before this handler and enforces active map.
        allowWrites: true,
      });
      return {
        content: [{ type: "text", text: JSON.stringify(result) }],
      };
    }

    // Try to find the tool in pre-populated mappings first
    let clientForTool = toolToClient[name];
    let serverUuid = toolToServerUuid[name];
    if (clientForTool) clientForTool = await currentCachedClient(clientForTool);

    // If not found in mappings, dynamically find the server and route the call
    if (!clientForTool || !serverUuid) {
      try {
        // Get all MCP servers for this namespace
        const serverParams = await getMcpServers(
          namespaceUuid,
          includeInactiveServers,
        );

        // Extract forwarded headers for dynamic tool routing
        const forwardedHeadersByServer = context.clientRequestHeaders
          ? extractForwardedHeaders(context.clientRequestHeaders, serverParams)
          : {};

        // Find the server with the matching name prefix
        for (const [mcpServerUuid, params] of Object.entries(serverParams)) {
          // Merge forwarded headers for this server
          const effectiveParams = forwardedHeadersByServer[mcpServerUuid]
            ? {
                ...params,
                headers: mergeHeaders(
                  params.headers,
                  forwardedHeadersByServer[mcpServerUuid],
                ),
              }
            : params;

          const session = await mcpServerPool.getSession(
            sessionId,
            mcpServerUuid,
            effectiveParams,
            namespaceUuid,
          );

          if (session) {
            const capabilities = session.client.getServerCapabilities();
            if (!capabilities?.tools) continue;

            // Use name assigned by user, fallback to name from server
            const serverName =
              params.name || session.client.getServerVersion()?.name || "";

            if (sanitizeName(serverName) === serverPrefix) {
              // Found the server, now check if it has this tool with pagination
              try {
                let foundTool = false;
                let cursor: string | undefined = undefined;
                let hasMore = true;

                while (hasMore && !foundTool) {
                  const result: ListToolsResult = await session.client.request(
                    {
                      method: "tools/list",
                      params: { cursor: cursor },
                    },
                    ListToolsResultSchema,
                  );

                  if (
                    result.tools?.some(
                      (tool: Tool) => tool.name === originalToolName,
                    )
                  ) {
                    foundTool = true;
                    // Tool exists, populate mappings for future use and use it
                    refreshServerMappings(mcpServerUuid, session);
                    clientForTool = session;
                    serverUuid = mcpServerUuid;
                    toolToClient[name] = session;
                    toolToServerUuid[name] = mcpServerUuid;
                    toolReadOnly[name] =
                      result.tools.find(
                        (tool: Tool) => tool.name === originalToolName,
                      )?.annotations?.readOnlyHint === true
                        ? session
                        : undefined;
                    break;
                  }

                  cursor = result.nextCursor;
                  hasMore = !!result.nextCursor;
                }

                if (foundTool) {
                  break;
                }
              } catch (error) {
                logger.error(
                  `Error checking tools for server ${serverName}:`,
                  error,
                );
                continue;
              }
            }
          }
        }
      } catch (error) {
        logger.error(`Error dynamically finding tool ${name}:`, error);
      }
    }

    if (!clientForTool) {
      throw new Error(`Unknown tool: ${name}`);
    }

    if (!serverUuid) {
      throw new Error(`Server UUID not found for tool: ${name}`);
    }

    const abortController = new AbortController();

    // Get configurable timeout values
    const resetTimeoutOnProgress =
      await configService.getMcpResetTimeoutOnProgress();
    const timeout = await configService.getMcpTimeout();
    const maxTotalTimeout = await configService.getMcpMaxTotalTimeout();

    const mcpRequestOptions: RequestOptions = {
      signal: abortController.signal,
      resetTimeoutOnProgress,
      timeout,
      maxTotalTimeout,
    };

    const callOnce = (session: ConnectedClient) =>
      session.client.request(
        {
          method: "tools/call",
          params: {
            name: originalToolName,
            arguments: args || {},
            _meta: request.params._meta,
          },
        },
        CompatibilityCallToolResultSchema,
        mcpRequestOptions,
      );

    const canReplay = toolReadOnly[name] === clientForTool;
    try {
      return (await callOnce(clientForTool)) as CallToolResult;
    } catch (error) {
      if (!isRecoverableBackendError(error)) {
        logger.error(
          `Error calling tool "${name}" through ${
            clientForTool.client.getServerVersion()?.name || "unknown"
          }:`,
          error,
        );
        throw error;
      }

      logger.warn(
        `Backend connection lost for server ${serverUuid} on tool "${name}"; reconnecting (only explicitly read-only tools may replay).`,
      );

      await mcpServerPool.invalidateServerConnection(
        sessionId,
        serverUuid,
        clientForTool,
      );
      // Retain identities; they cannot be used until the pool owns them again.

      const serverParamsMap = await getMcpServers(
        namespaceUuid,
        includeInactiveServers,
      );
      const params = serverParamsMap[serverUuid];
      if (!params) {
        throw new Error(
          `Cannot re-initialize session: server ${serverUuid} no longer present in namespace ${namespaceUuid}`,
        );
      }

      const forwarded = handlerContext.clientRequestHeaders
        ? extractForwardedHeaders(
            handlerContext.clientRequestHeaders,
            serverParamsMap,
          )
        : {};
      const effectiveParams = forwarded[serverUuid]
        ? {
            ...params,
            headers: mergeHeaders(params.headers, forwarded[serverUuid]),
          }
        : params;
      const freshSession = await mcpServerPool.getSession(
        sessionId,
        serverUuid,
        effectiveParams,
        namespaceUuid,
      );
      if (!freshSession) {
        throw new Error(
          `Failed to re-initialize session for server ${serverUuid} after backend session loss`,
        );
      }

      refreshServerMappings(serverUuid, freshSession);
      toolToClient[name] = freshSession;

      // The first request may have reached the backend. Never replay an
      // uncertain write or a tool lacking an explicit read-only annotation.
      if (!canReplay) throw error;
      // Re-discover on the replacement generation before replay: a tool may
      // have disappeared or changed into a write during the outage.
      try {
        await originalListToolsHandler(
          { params: {} } as Parameters<ListToolsHandler>[0],
          context,
        );
      } catch {
        throw error;
      }
      if (
        toolReadOnly[name] !== freshSession ||
        !mcpServerPool.touchSession(sessionId, serverUuid, freshSession)
      )
        throw error;

      try {
        return (await callOnce(freshSession)) as CallToolResult;
      } catch (retryError) {
        logger.error(
          `Error calling tool "${name}" through ${
            freshSession.client.getServerVersion()?.name || "unknown"
          } after session re-initialize:`,
          retryError,
        );
        throw retryError;
      }
    }
  };

  // Compose middleware with handlers - this is the Express-like functional approach
  const listToolsWithMiddleware = compose(
    createToolOverridesListToolsMiddleware({
      cacheEnabled: true,
      persistentCacheOnListTools: true,
    }),
    createFilterListToolsMiddleware({ cacheEnabled: true }),
    // Add more middleware here as needed
    // createLoggingMiddleware(),
    // createRateLimitingMiddleware(),
  )(originalListToolsHandler);

  const callToolWithoutAudit = compose(
    createToolOverridesCallToolMiddleware({ cacheEnabled: true }),
    createFilterCallToolMiddleware({
      cacheEnabled: true,
      customErrorMessage: (toolName, reason) =>
        `Access denied to tool "${toolName}": ${reason}`,
    }),
    // Add more middleware here as needed
    // createAuthorizationMiddleware(),
  )(originalCallToolHandler);
  const auditCall = createAuditCallToolMiddleware({ resolveToolIdentity });
  const callToolWithMiddleware = auditCall(callToolWithoutAudit);

  const dynamicCallName = "metamcp_call_tool";
  // One fixed discovery tool: the advertised tool list never changes when
  // servers are added or removed, so clients never need to refresh it.
  const discoverName = "metamcp_discover";

  // Always resolve the current active namespace membership and filtered tool
  // surface, rather than trusting names or schemas supplied by the caller.
  const dynamicSurface = async (request: Parameters<ListToolsHandler>[0]) => {
    const servers = await getMcpServers(namespaceUuid, false);
    const prefixes = new Map<string, string[]>();
    for (const [uuid, params] of Object.entries(servers)) {
      const prefix = sanitizeName(params.name || "");
      const ids = prefixes.get(prefix) ?? [];
      ids.push(uuid);
      prefixes.set(prefix, ids);
    }
    for (const [prefix, ids] of prefixes) {
      const resolved = await resolveNamespaceServer(prefix, namespaceUuid);
      if (ids.length !== 1 || resolved?.uuid !== ids[0]) {
        throw new Error(`Ambiguous server name in namespace: ${prefix}`);
      }
    }
    const result = await listToolsWithMiddleware(request, handlerContext);
    const toolsByServer = new Map<string, Tool[]>();
    for (const tool of result.tools) {
      const parsed = parseToolName(tool.name);
      const ids = parsed && prefixes.get(parsed.serverName);
      // A sanitized name collision cannot safely identify a backend through
      // the existing name-based override, filter, and routing chain.
      if (!ids || ids.length !== 1) continue;
      const tools = toolsByServer.get(ids[0]) ?? [];
      tools.push(tool);
      toolsByServer.set(ids[0], tools);
    }
    for (const tools of toolsByServer.values()) {
      tools.sort((a, b) => a.name.localeCompare(b.name));
    }
    return { servers, prefixes, toolsByServer };
  };

  const dynamicListRequest = (meta?: Record<string, unknown>) =>
    ({ method: "tools/list", params: meta ? { _meta: meta } : {} }) as Parameters<ListToolsHandler>[0];

  const dynamicTools = async (): Promise<Tool[]> => [
    {
      name: discoverName,
      description:
        "Discover the servers and tools available here. Call without arguments to list servers; pass `server` to list its tools, and `server` with `toolName` to get one tool's full input schema.",
      inputSchema: {
        type: "object",
        properties: {
          server: { type: "string", description: "Server name from the server list." },
          query: { type: "string", description: "Search tool names and descriptions." },
          cursor: { type: "string", description: "Offset returned by a previous page." },
          limit: { type: "integer", minimum: 1, maximum: 100 },
          toolName: { type: "string", description: "Return the complete schema for this exact tool name." },
        },
      },
    },
    {
      name: dynamicCallName,
      description: "Call an available tool by its discovered name.",
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string", description: "Exact discovered tool name." },
          arguments: { type: "object", additionalProperties: true },
        },
        required: ["name"],
      },
    },
  ];

  // Set up the handlers with middleware
  server.setRequestHandler(ListToolsRequestSchema, async (request) => {
    // Only the owner editor needs original names before mappings exist.
    // Public discovery and tool calls retain all filters.
    const owner = requestContext?.catalogUserId;
    if (owner && includeInactiveServers) {
      const catalog =
        await namespacesRepository.findByUuidWithServers(namespaceUuid);
      if (catalog?.user_id !== owner) throw new Error("Namespace access denied");
      const owned = new Set(
        catalog.servers
          .filter((server) => server.user_id === owner && server.type !== "VIRTUAL")
          .map((server) => server.uuid),
      );
      return originalListToolsHandler(request, handlerContext, owned);
    }

    const currentNamespace = await namespacesRepository.findByUuid(namespaceUuid);
    const result = currentNamespace?.dynamicToolDiscovery
      ? { tools: await dynamicTools() }
      : await listToolsWithMiddleware(request, handlerContext);
    const adminContext = getAdminToolsContext(handlerContext.sessionId);

    if (adminContext?.enabled && adminContext.userId) {
      result.tools.push(...getAdminToolsForMcp());
    }

    return result;
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const currentNamespace = await namespacesRepository.findByUuid(namespaceUuid);
    if (!(currentNamespace?.dynamicToolDiscovery && request.params.name === dynamicCallName)) {
      assertToolInputElements(request.params.arguments);
    }
    if (isExposedAdminToolName(request.params.name)) {
      const adminContext = getAdminToolsContext(handlerContext.sessionId);
      if (!adminContext?.enabled || !adminContext.userId) {
        throw new Error(
          `Access denied to MetaMCP admin tool: ${request.params.name}`,
        );
      }

      return executeAdminTool(
        request.params.name,
        adminContext.userId,
        request.params.arguments,
      );
    }

    if (currentNamespace?.dynamicToolDiscovery) {
      const args = request.params.arguments ?? {};
      if (request.params.name === dynamicCallName) {
        const targetRequest = {
          ...request,
          params: {
            ...request.params,
            name: typeof args.name === "string" && args.name ? args.name : dynamicCallName,
            arguments: typeof args.arguments === "object" && args.arguments !== null && !Array.isArray(args.arguments)
              ? args.arguments as Record<string, unknown> : undefined,
          },
        };
        return auditCall(async (target, context) => {
          assertToolInputElements(request.params.arguments);
          if (typeof args.name !== "string" || !args.name ||
              (args.arguments !== undefined &&
                (typeof args.arguments !== "object" || args.arguments === null || Array.isArray(args.arguments)))) {
            throw new Error("Invalid dynamic tool call arguments");
          }
          const { toolsByServer } = await dynamicSurface(dynamicListRequest(request.params._meta));
          const matches = [...toolsByServer.values()].flat().filter((tool) => tool.name === args.name);
          if (matches.length !== 1) throw new Error(`Unknown or inaccessible tool: ${args.name}`);
          return callToolWithoutAudit(target, context);
        })(targetRequest, handlerContext);
      }

      if (request.params.name !== discoverName) throw new Error(`Unknown tool: ${request.params.name}`);
      if (args.server !== undefined && typeof args.server !== "string") throw new Error("Invalid server");
      if (args.toolName !== undefined && typeof args.toolName !== "string") throw new Error("Invalid toolName");
      if (args.query !== undefined && typeof args.query !== "string") throw new Error("Invalid query");
      if (args.cursor !== undefined && (typeof args.cursor !== "string" || !/^(0|[1-9]\d*)$/.test(args.cursor) || !Number.isSafeInteger(Number(args.cursor)))) throw new Error("Invalid cursor");
      if (args.limit !== undefined && (typeof args.limit !== "number" || !Number.isInteger(args.limit) || args.limit < 1 || args.limit > 100)) throw new Error("Invalid limit");
      const text = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }] });

      const { servers, prefixes, toolsByServer } = await dynamicSurface(dynamicListRequest(request.params._meta));
      const serverName = (args.server as string | undefined) ??
        (args.toolName ? parseToolName(args.toolName as string)?.serverName : undefined);
      if (!serverName) {
        return text({
          servers: Object.entries(servers).map(([uuid, params]) => ({
            name: sanitizeName(params.name || "") || uuid,
            description: params.description?.trim() || undefined,
            toolCount: toolsByServer.get(uuid)?.length ?? 0,
          })),
        });
      }
      const ids = prefixes.get(serverName);
      if (!ids || ids.length !== 1) throw new Error(`Unknown server: ${serverName}`);
      const tools = toolsByServer.get(ids[0]) ?? [];
      if (args.toolName !== undefined) {
        const matches = tools.filter((tool) => tool.name === args.toolName);
        if (matches.length !== 1) throw new Error(`Unknown or inaccessible tool: ${args.toolName}`);
        return text(matches[0]);
      }
      const query = (args.query as string | undefined)?.toLowerCase() ?? "";
      const filtered = tools.filter((tool) => `${tool.name} ${tool.description ?? ""}`.toLowerCase().includes(query));
      const offset = Number(args.cursor ?? 0);
      const limit = (args.limit as number | undefined) ?? 20;
      const page = filtered.slice(offset, offset + limit).map(({ name, description }) => ({ name, description: (description ?? "").slice(0, 300) }));
      return text({ tools: page, ...(offset + limit < filtered.length ? { nextCursor: String(offset + limit) } : {}) });
    }
    return await callToolWithMiddleware(request, handlerContext);
  });

  // Get Prompt Handler
  server.setRequestHandler(GetPromptRequestSchema, async (request) => {
    const { name } = request.params;
    const cachedPrompt = promptToClient[name];
    const clientForPrompt = cachedPrompt
      ? await currentCachedClient(cachedPrompt)
      : undefined;

    if (!clientForPrompt) {
      throw new Error(`Unknown prompt: ${name}`);
    }

    try {
      // Parse the prompt name using shared utility
      const parsed = parseToolName(name);
      if (!parsed) {
        throw new Error(`Invalid prompt name format: ${name}`);
      }

      const promptName = parsed.originalToolName;
      const response = await clientForPrompt.client.request(
        {
          method: "prompts/get",
          params: {
            name: promptName,
            arguments: request.params.arguments || {},
            _meta: request.params._meta,
          },
        },
        GetPromptResultSchema,
      );

      return response;
    } catch (error) {
      logger.error(
        `Error getting prompt through ${
          clientForPrompt.client.getServerVersion()?.name
        }:`,
        error,
      );
      throw error;
    }
  });

  // List Prompts Handler
  server.setRequestHandler(ListPromptsRequestSchema, async (request) => {
    const serverParams = await getMcpServers(
      namespaceUuid,
      includeInactiveServers,
    );
    const allPrompts: ListPromptsResult["prompts"] = [];
    const failedServers: string[] = [];

    // Extract forwarded headers from client request for servers that need them
    const forwardedHeadersByServer = handlerContext.clientRequestHeaders
      ? extractForwardedHeaders(
          handlerContext.clientRequestHeaders,
          serverParams,
        )
      : {};

    // Track visited servers to detect circular references - reset on each call
    const visitedServers = new Set<string>();

    // Filter out self-referencing servers before processing
    const validPromptServers = Object.entries(serverParams).filter(
      ([uuid, params]) => {
        // Skip if we've already visited this server to prevent circular references
        if (visitedServers.has(uuid)) {
          logger.info(
            `Skipping already visited server in prompts: ${params.name || uuid}`,
          );
          return false;
        }

        // Check if this server is the same instance to prevent self-referencing
        if (isSameServerInstance(params, uuid)) {
          logger.info(
            `Skipping self-referencing server in prompts: ${params.name || uuid}`,
          );
          return false;
        }

        // Mark this server as visited
        visitedServers.add(uuid);
        return true;
      },
    );

    await Promise.allSettled(
      validPromptServers.map(async ([uuid, params]) => {
        // Merge forwarded headers into server params for this session
        const effectiveParams = forwardedHeadersByServer[uuid]
          ? {
              ...params,
              headers: mergeHeaders(
                params.headers,
                forwardedHeadersByServer[uuid],
              ),
            }
          : params;

        const session = await mcpServerPool.getSession(
          sessionId,
          uuid,
          effectiveParams,
          namespaceUuid,
        );
        if (!session) {
          logger.error(
            `prompts/list: no session available for server ${params.name || uuid} — excluded from namespace response (error state, connection cap, or backend unreachable)`,
          );
          failedServers.push(params.name || uuid);
          return;
        }

        // Now check for self-referencing using the actual MCP server name
        const serverVersion = session.client.getServerVersion();
        const actualServerName = serverVersion?.name || params.name || "";
        const ourServerName = `metamcp-unified-${namespaceUuid}`;

        if (actualServerName === ourServerName) {
          logger.info(
            `Skipping self-referencing MetaMCP server in prompts: "${actualServerName}"`,
          );
          return;
        }

        const capabilities = session.client.getServerCapabilities();
        if (!capabilities?.prompts) return;

        // Use name assigned by user, fallback to name from server
        const serverName =
          params.name || session.client.getServerVersion()?.name || "";
        try {
          let activeSession = session;
          const result = await requestWithSessionRecovery({
            pool: mcpServerPool,
            sessionId,
            serverUuid: uuid,
            params: effectiveParams,
            namespaceUuid,
            operation: "prompts/list",
            serverName,
            session,
            attempt: (active) =>
              active.client.request(
                {
                  method: "prompts/list",
                  params: {
                    cursor: request.params?.cursor,
                    _meta: request.params?._meta,
                  },
                },
                ListPromptsResultSchema,
              ),
            onFreshSession: (fresh) => {
              activeSession = fresh;
            },
          });

          refreshServerMappings(uuid, activeSession);
          if (result.prompts) {
            const promptsWithSource = result.prompts.map((prompt) => {
              const promptName = `${sanitizeName(serverName)}__${prompt.name}`;
              promptToClient[promptName] = activeSession;
              return {
                ...prompt,
                name: promptName,
                description: prompt.description || "",
              };
            });
            allPrompts.push(...promptsWithSource);
          }
        } catch (error) {
          logger.error(`Error fetching prompts from: ${serverName}`, error);
          failedServers.push(serverName || uuid);
        }
      }),
    );

    if (failedServers.length > 0) {
      logger.error(
        `prompts/list DEGRADED for namespace ${namespaceUuid}: ${failedServers.length} backend server(s) failed (${failedServers.join(", ")}); returning ${allPrompts.length} prompts`,
      );
    }

    return {
      prompts: allPrompts,
      nextCursor: request.params?.cursor,
    };
  });

  // List Resources Handler
  server.setRequestHandler(ListResourcesRequestSchema, async (request) => {
    const serverParams = await getMcpServers(
      namespaceUuid,
      includeInactiveServers,
    );
    const allResources: ListResourcesResult["resources"] = [];
    const failedServers: string[] = [];

    // Extract forwarded headers from client request for servers that need them
    const forwardedHeadersByServer = handlerContext.clientRequestHeaders
      ? extractForwardedHeaders(
          handlerContext.clientRequestHeaders,
          serverParams,
        )
      : {};

    // Track visited servers to detect circular references - reset on each call
    const visitedServers = new Set<string>();

    // Filter out self-referencing servers before processing
    const validResourceServers = Object.entries(serverParams).filter(
      ([uuid, params]) => {
        // Skip if we've already visited this server to prevent circular references
        if (visitedServers.has(uuid)) {
          logger.info(
            `Skipping already visited server in resources: ${params.name || uuid}`,
          );
          return false;
        }

        // Check if this server is the same instance to prevent self-referencing
        if (isSameServerInstance(params, uuid)) {
          logger.info(
            `Skipping self-referencing server in resources: ${params.name || uuid}`,
          );
          return false;
        }

        // Mark this server as visited
        visitedServers.add(uuid);
        return true;
      },
    );

    await Promise.allSettled(
      validResourceServers.map(async ([uuid, params]) => {
        // Merge forwarded headers into server params for this session
        const effectiveParams = forwardedHeadersByServer[uuid]
          ? {
              ...params,
              headers: mergeHeaders(
                params.headers,
                forwardedHeadersByServer[uuid],
              ),
            }
          : params;

        const session = await mcpServerPool.getSession(
          sessionId,
          uuid,
          effectiveParams,
          namespaceUuid,
        );
        if (!session) {
          logger.error(
            `resources/list: no session available for server ${params.name || uuid} — excluded from namespace response (error state, connection cap, or backend unreachable)`,
          );
          failedServers.push(params.name || uuid);
          return;
        }

        // Now check for self-referencing using the actual MCP server name
        const serverVersion = session.client.getServerVersion();
        const actualServerName = serverVersion?.name || params.name || "";
        const ourServerName = `metamcp-unified-${namespaceUuid}`;

        if (actualServerName === ourServerName) {
          logger.info(
            `Skipping self-referencing MetaMCP server in resources: "${actualServerName}"`,
          );
          return;
        }

        const capabilities = session.client.getServerCapabilities();
        if (!capabilities?.resources) return;

        // Use name assigned by user, fallback to name from server
        const serverName =
          params.name || session.client.getServerVersion()?.name || "";
        try {
          let activeSession = session;
          const result = await requestWithSessionRecovery({
            pool: mcpServerPool,
            sessionId,
            serverUuid: uuid,
            params: effectiveParams,
            namespaceUuid,
            operation: "resources/list",
            serverName,
            session,
            attempt: (active) =>
              active.client.request(
                {
                  method: "resources/list",
                  params: {
                    cursor: request.params?.cursor,
                    _meta: request.params?._meta,
                  },
                },
                ListResourcesResultSchema,
              ),
            onFreshSession: (fresh) => {
              activeSession = fresh;
            },
          });

          refreshServerMappings(uuid, activeSession);
          if (result.resources) {
            const resourcesWithSource = result.resources.map((resource) => {
              resourceToClient[resource.uri] = activeSession;
              return {
                ...resource,
                name: resource.name || "",
              };
            });
            allResources.push(...resourcesWithSource);
          }
        } catch (error) {
          logger.error(`Error fetching resources from: ${serverName}`, error);
          failedServers.push(serverName || uuid);
        }
      }),
    );

    if (failedServers.length > 0) {
      logger.error(
        `resources/list DEGRADED for namespace ${namespaceUuid}: ${failedServers.length} backend server(s) failed (${failedServers.join(", ")}); returning ${allResources.length} resources`,
      );
    }

    return {
      resources: allResources,
      nextCursor: request.params?.cursor,
    };
  });

  // Read Resource Handler
  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    const { uri } = request.params;
    const cachedResource = resourceToClient[uri];
    const clientForResource = cachedResource
      ? await currentCachedClient(cachedResource)
      : undefined;

    if (!clientForResource) {
      throw new Error(`Unknown resource: ${uri}`);
    }

    try {
      return await clientForResource.client.request(
        {
          method: "resources/read",
          params: {
            uri,
            _meta: request.params._meta,
          },
        },
        ReadResourceResultSchema,
      );
    } catch (error) {
      logger.error(
        `Error reading resource through ${
          clientForResource.client.getServerVersion()?.name
        }:`,
        error,
      );
      throw error;
    }
  });

  // List Resource Templates Handler
  server.setRequestHandler(
    ListResourceTemplatesRequestSchema,
    async (request) => {
      const serverParams = await getMcpServers(
        namespaceUuid,
        includeInactiveServers,
      );
      const allTemplates: ResourceTemplate[] = [];
      const failedServers: string[] = [];

      // Track visited servers to detect circular references - reset on each call
      const visitedServers = new Set<string>();

      // Filter out self-referencing servers before processing
      // Extract forwarded headers from client request for servers that need them
      const forwardedHeadersByServer = handlerContext.clientRequestHeaders
        ? extractForwardedHeaders(
            handlerContext.clientRequestHeaders,
            serverParams,
          )
        : {};

      const validTemplateServers = Object.entries(serverParams).filter(
        ([uuid, params]) => {
          // Skip if we've already visited this server to prevent circular references
          if (visitedServers.has(uuid)) {
            logger.info(
              `Skipping already visited server in resource templates: ${params.name || uuid}`,
            );
            return false;
          }

          // Check if this server is the same instance to prevent self-referencing
          if (isSameServerInstance(params, uuid)) {
            logger.info(
              `Skipping self-referencing server in resource templates: ${params.name || uuid}`,
            );
            return false;
          }

          // Mark this server as visited
          visitedServers.add(uuid);
          return true;
        },
      );

      await Promise.allSettled(
        validTemplateServers.map(async ([uuid, params]) => {
          // Merge forwarded headers into server params for this session
          const effectiveParams = forwardedHeadersByServer[uuid]
            ? {
                ...params,
                headers: mergeHeaders(
                  params.headers,
                  forwardedHeadersByServer[uuid],
                ),
              }
            : params;

          const session = await mcpServerPool.getSession(
            sessionId,
            uuid,
            effectiveParams,
            namespaceUuid,
          );
          if (!session) {
            logger.error(
              `resources/templates/list: no session available for server ${params.name || uuid} — excluded from namespace response (error state, connection cap, or backend unreachable)`,
            );
            failedServers.push(params.name || uuid);
            return;
          }

          // Now check for self-referencing using the actual MCP server name
          const serverVersion = session.client.getServerVersion();
          const actualServerName = serverVersion?.name || params.name || "";
          const ourServerName = `metamcp-unified-${namespaceUuid}`;

          if (actualServerName === ourServerName) {
            logger.info(
              `Skipping self-referencing MetaMCP server in resource templates: "${actualServerName}"`,
            );
            return;
          }

          const capabilities = session.client.getServerCapabilities();
          if (!capabilities?.resources) return;

          const serverName =
            params.name || session.client.getServerVersion()?.name || "";

          try {
            // No per-client map to repoint here (templates aren't keyed to a
            // client), so onFreshSession is omitted — the recovery still
            // invalidates + retries on the fresh session.
            const result = await requestWithSessionRecovery({
              pool: mcpServerPool,
              sessionId,
              serverUuid: uuid,
              params: effectiveParams,
              namespaceUuid,
              operation: "resources/templates/list",
              serverName,
              session,
              attempt: (active) =>
                active.client.request(
                  {
                    method: "resources/templates/list",
                    params: {
                      cursor: request.params?.cursor,
                      _meta: request.params?._meta,
                    },
                  },
                  ListResourceTemplatesResultSchema,
                ),
            });

            if (result.resourceTemplates) {
              const templatesWithSource = result.resourceTemplates.map(
                (template) => ({
                  ...template,
                  name: template.name || "",
                }),
              );
              allTemplates.push(...templatesWithSource);
            }
          } catch (error) {
            logger.error(
              `Error fetching resource templates from: ${serverName}`,
              error,
            );
            failedServers.push(serverName || uuid);
            return;
          }
        }),
      );

      if (failedServers.length > 0) {
        logger.error(
          `resources/templates/list DEGRADED for namespace ${namespaceUuid}: ${failedServers.length} backend server(s) failed (${failedServers.join(", ")}); returning ${allTemplates.length} templates`,
        );
      }

      return {
        resourceTemplates: allTemplates,
        nextCursor: request.params?.cursor,
      };
    },
  );

  const cleanup = async () => {
    // Cleanup is now handled by the pool
    await mcpServerPool.cleanupSession(sessionId);
  };

  return { server, cleanup, internalSessionId: sessionId };
};
