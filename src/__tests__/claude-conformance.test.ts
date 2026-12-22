import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createHostedHttpServer,
  type HostedHttpOptions,
  type HostedHttpServer,
} from "../http-server.js";

const servers: HostedHttpServer[] = [];

const expectedReadTools = [
  "count_devices",
  "count_devices_with_logs",
  "count_logs",
  "get_app",
  "get_app_summary",
  "get_crash_details",
  "get_crash_device_stats",
  "get_crash_stats",
  "get_crashes",
  "get_feedback",
  "get_issue",
  "get_issue_device_stats",
  "get_issue_devices",
  "get_issue_stats",
  "get_network_aggregates",
  "get_network_details",
  "get_sdk_snippet",
  "list_app_versions",
  "list_apps",
  "list_issues",
  "list_teams",
  "search_devices",
  "search_logs",
  "who_am_i",
] as const;

const expectedWriteTools = ["update_issue_status"] as const;

function options(): HostedHttpOptions {
  return {
    apiUrl: "https://api.test",
    host: "127.0.0.1",
    port: 0,
    maxRequestBytes: 1024 * 1024,
    maxResponseBytes: 512 * 1024,
    maxConcurrency: 10,
    requestTimeoutMs: 2_000,
    shutdownTimeoutMs: 500,
    resourceUrl: "https://mcp.test/mcp",
    authorizationServerUrl: "https://issuer.test",
    resourceDocumentationUrl: "https://docs.test/mcp",
    resourcePolicyUrl: "https://www.test/privacy",
    resourceTermsUrl: "https://www.test/terms",
  };
}

async function start(): Promise<string> {
  const hosted = createHostedHttpServer(options());
  servers.push(hosted);
  await new Promise<void>((resolve, reject) => {
    hosted.server.once("error", reject);
    hosted.server.listen(0, "127.0.0.1", resolve);
  });
  return `http://127.0.0.1:${(hosted.server.address() as AddressInfo).port}`;
}

async function mcp(baseUrl: string, body: unknown, authorization = "Bearer claude-test-token") {
  return fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      Accept: "application/json, text/event-stream",
      Authorization: authorization,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

afterEach(async () => {
  await Promise.allSettled(servers.splice(0).map((server) => server.shutdown()));
});

describe("Claude remote connector conformance", () => {
  it.each(["claude-ai", "Anthropic", "claude-code", "future-claude-surface"])(
    "initializes without authorizing by exact clientInfo.name: %s",
    async (name) => {
      const baseUrl = await start();
      const response = await mcp(baseUrl, {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          capabilities: {},
          clientInfo: { name, version: "1.0.0" },
          protocolVersion: "2025-06-18",
        },
      });

      expect(response.status).toBe(200);
      const body = await response.json() as { result?: { serverInfo?: { name?: string } } };
      expect(body.result?.serverInfo?.name).toBe("bugfender");
    },
  );

  it("discovers the complete read and write tool catalog", async () => {
    const baseUrl = await start();
    const response = await mcp(baseUrl, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
      params: {},
    });
    const body = await response.json() as {
      result?: { tools?: Array<{ name: string; annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } }> };
    };
    const tools = body.result?.tools ?? [];
    const byName = new Map(tools.map((tool) => [tool.name, tool]));

    expect([...byName.keys()].sort()).toEqual([...expectedReadTools, ...expectedWriteTools].sort());
    for (const name of expectedReadTools) {
      expect(byName.get(name)?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    }
    for (const name of expectedWriteTools) {
      expect(byName.get(name)?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    }
  });

  it("describes adapted filters and log context as exposed by MCP", async () => {
    const baseUrl = await start();
    const response = await mcp(baseUrl, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    type Properties = Record<string, { description?: string }>;
    const { result } = await response.json() as {
      result: { tools: Array<{ name: string; inputSchema: { properties: Properties } }> };
    };
    const schemas = new Map(result.tools.map(tool => [tool.name, tool.inputSchema.properties]));
    const check = (tool: string, field: string, meaning: RegExp) => {
      const description = schemas.get(tool)?.[field]?.description;
      expect(description, `${tool}.${field}`).toMatch(meaning);
      expect(description, `${tool}.${field}`).not.toMatch(/deprecated|\bquery\b|\btokens?\b/i);
    };

    for (const tool of ["list_issues", "get_issue_stats", "get_issue_device_stats"]) {
      check(tool, "query", /title/i);
      check(tool, "content", /body/i);
    }
    for (const tool of ["get_crash_stats", "get_crash_device_stats"]) {
      check(tool, "title", /title/i);
    }
    check("count_logs", "text", /text/i);
    check("count_logs", "level", /severity|level/i);
    check("count_logs", "tags", /tags/i);
    check("count_logs", "app_version", /version ID/i);
    check("count_devices_with_logs", "text", /text/i);

    const context = schemas.get("search_logs")?.include_context.description;
    expect(context).toContain("pagination.anchor_index");
    expect(context).toMatch(/data array/i);
    expect(context).not.toMatch(/context\.(previous|next)/);
  });

  it.each(["count_devices", "search_devices"])("supports legacy iOS filtering in %s", async name => {
    const baseUrl = await start();
    const realFetch = globalThis.fetch.bind(globalThis);
    const queries: URLSearchParams[] = [];
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.origin !== "https://api.test") return realFetch(input, init);
      queries.push(url.searchParams);
      if (url.searchParams.has("query")) return Response.json({}, { status: 400 });
      return Response.json({ devices: [{ model: "demo" }], total_count: 7, next_cursor: "more" });
    });
    try {
      const args = name === "search_devices" ? { order: "last_active", page_size: 50 } : {};
      const response = await mcp(baseUrl, {
        jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name, arguments: { app_id: "demo", os_name: "iOS", ...args } },
      });
      expect(queries).toHaveLength(2);
      expect(Object.fromEntries(queries[1])).toEqual({
        format: "json", os_name: "iOS", page_size: name === "search_devices" ? "50" : "1",
        ...(name === "search_devices" ? { order: "seen" } : {}),
      });
      expect((await response.json()).result.structuredContent.data).toEqual(
        name === "search_devices" ? [{ model: "demo" }] : 7,
      );
    } finally {
      spy.mockRestore();
    }
  });

  it.each([undefined, true, false])("preserves log navigation with include_last=%s", async include_last => {
    const baseUrl = await start();
    const data = [{ message: "before" }, { message: "payment failed" }, { message: "after" }];
    const pagination = {
      previous: "previous-page", next: "next-page", last: "last-page",
      anchor_index: 1,
      search_results: { current: 1, total: 3, previous: null, next: "next-match" },
    };
    const fetch = globalThis.fetch.bind(globalThis);
    let query: URLSearchParams | undefined;
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.origin !== "https://api.test") return fetch(input, init);
      query = url.searchParams;
      return Promise.resolve(Response.json({ data, ...pagination, out_of_retention_period: false }));
    });
    try {
      const response = await mcp(baseUrl, {
        jsonrpc: "2.0", id: 3, method: "tools/call",
        params: { name: "search_logs", arguments: { app_id: "demo", include_last, include_context: true, text_highlight: "payment" } },
      });
      expect(query?.has("include_last")).toBe(false);
      expect(query?.get("include_context")).toBe("true");
      expect(query?.get("text_highlight")).toBe("payment");
      expect(await response.json()).toMatchObject({
        result: { isError: false, structuredContent: { ok: true, data,
          pagination: { ...pagination, last: include_last === false ? null : pagination.last },
        } },
      });
    } finally {
      spy.mockRestore();
    }
  });

  it.each([
    ["new", "0"], ["open", "1"], ["in_progress", "2"], ["resolved", "3"],
    ["closed", "4"], ["muted", "5"], ["invalid", "6"],
  ])("sends plain title and body filters with numeric list_issues status %s", async (status, wireValue) => {
    const baseUrl = await start();
    const fetch = globalThis.fetch.bind(globalThis);
    let query: URLSearchParams | undefined;
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.origin !== "https://api.test") return fetch(input, init);
      query = url.searchParams;
      return Promise.resolve(Response.json({ data: [] }));
    });
    try {
      const response = await mcp(baseUrl, { jsonrpc: "2.0", id: 3, method: "tools/call",
        params: { name: "list_issues", arguments: { app_id: "demo", issue_status: status, query: "payment", content: "timed out" } } });
      expect(await response.json()).toMatchObject({ result: { isError: false } });
      expect(query?.getAll("status")).toEqual([wireValue]);
      expect(query?.has("issue_status")).toBe(false);
      expect(query?.get("title")).toBe("payment");
      expect(query?.get("body")).toBe("timed out");
      expect(query?.has("query")).toBe(false);
      expect(query?.has("content")).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it("starts OAuth discovery with a 401 and the canonical resource metadata URL", async () => {
    const baseUrl = await start();
    const response = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    });

    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toBe(
      'Bearer resource_metadata="https://mcp.test/.well-known/oauth-protected-resource/mcp", scope="mcp:read"',
    );
  });

  it("rejects malformed bearer credentials with invalid_token", async () => {
    const baseUrl = await start();
    const response = await mcp(baseUrl, {}, "Bearer invalid token with spaces");
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain('error="invalid_token"');
  });

  it("advertises the intended issuer first and binds discovery to the exact MCP resource", async () => {
    const baseUrl = await start();
    const response = await fetch(`${baseUrl}/.well-known/oauth-protected-resource/mcp`);
    expect(await response.json()).toMatchObject({
      resource: "https://mcp.test/mcp",
      authorization_servers: ["https://issuer.test"],
      scopes_supported: ["mcp:read", "mcp:issues:write"],
    });
  });

  it("keeps discovery and tool-list responses within the hosted response budget", async () => {
    const baseUrl = await start();
    const discovery = await fetch(`${baseUrl}/.well-known/oauth-protected-resource/mcp`);
    const tools = await mcp(baseUrl, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    expect(Buffer.byteLength(await discovery.text())).toBeLessThan(512 * 1024);
    expect(Buffer.byteLength(await tools.text())).toBeLessThan(512 * 1024);
  });
});
