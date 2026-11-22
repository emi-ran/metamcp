import { describe, expect, it } from "vitest";
import {
  NamespaceWithServersSchema,
  type DatabaseNamespaceWithServers,
} from "@repo/zod-types";
import { NamespacesSerializer } from "./namespaces.serializer";

const server = {
  uuid: "server-1",
  name: "Server",
  description: null,
  type: "STDIO" as const,
  command: "server",
  args: ["--example"],
  url: null,
  env: { API_KEY: "environment-secret" },
  bearerToken: "bearer-secret",
  headers: { Authorization: "header-secret" },
  forward_headers: { "X-Request-ID": "X-Request-ID" },
  created_at: new Date("2024-01-01T00:00:00Z"),
  user_id: "owner-1",
  status: "ACTIVE" as const,
};

const namespace = (user_id: string | null): DatabaseNamespaceWithServers => ({
  uuid: "namespace-1",
  name: "Namespace",
  description: null,
  dynamicToolDiscovery: true,
  created_at: new Date("2024-01-01T00:00:00Z"),
  updated_at: new Date("2024-01-01T00:00:00Z"),
  user_id,
  servers: [server, { ...server, uuid: "server-2", user_id: null }],
});

describe("NamespacesSerializer.serializeNamespaceWithServers", () => {
  it("redacts credentials from every server in a public namespace", () => {
    const input = namespace(null);
    const result = NamespacesSerializer.serializeNamespaceWithServers(input);

    expect(NamespaceWithServersSchema.safeParse(result).success).toBe(true);
    expect(result.servers).toHaveLength(2);
    for (const serialized of result.servers) {
      expect(serialized.env).toEqual({});
      expect(serialized.bearerToken).toBeNull();
      expect(serialized.headers).toEqual({});
      expect(serialized.forward_headers).toEqual(server.forward_headers);
      expect(serialized.args).toEqual(server.args);
    }
    expect(input.servers[0]?.env).toEqual({ API_KEY: "environment-secret" });
    expect(input.servers[0]?.bearerToken).toBe("bearer-secret");
    expect(input.servers[0]?.headers).toEqual({ Authorization: "header-secret" });
  });

  it("preserves credentials for a private namespace", () => {
    const result = NamespacesSerializer.serializeNamespaceWithServers(namespace("owner-1"));

    expect(NamespaceWithServersSchema.safeParse(result).success).toBe(true);
    for (const serialized of result.servers) {
      expect(serialized.env).toEqual(server.env);
      expect(serialized.bearerToken).toBe(server.bearerToken);
      expect(serialized.headers).toEqual(server.headers);
    }
  });
});
