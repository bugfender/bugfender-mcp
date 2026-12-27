import type { AddressInfo } from "node:net";
import { request } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createHostedHttpServer,
  createHostedRuntimeConfig,
  loadHostedHttpOptions,
  type HostedHttpOptions,
  type HostedHttpServer,
} from "../http-server.js";

const servers: HostedHttpServer[] = [];
const validate = vi.fn<(init: RequestInit) => Response | Promise<Response>>();
const api = vi.fn<(url: URL, init: RequestInit) => Response | Promise<Response>>();

beforeEach(() => {
  validate.mockReset().mockImplementation(() => new Response(null, { status: 204 }));
  api.mockReset().mockImplementation(() => { throw new Error("Unexpected Bugfender API call"); });
  const realFetch = globalThis.fetch.bind(globalThis);
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init = {}) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin !== "https://api.test") return realFetch(input, init);
    return url.pathname === "/mcp/validate" ? validate(init) : api(url, init);
  });
});

function options(overrides: Partial<HostedHttpOptions> = {}): HostedHttpOptions {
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
    authorizationServerUrl: "https://dashboard.test",
    resourceDocumentationUrl: "https://docs.test/mcp",
    resourcePolicyUrl: "https://www.test/privacy",
    resourceTermsUrl: "https://www.test/terms",
    ...overrides,
  };
}

async function start(overrides: Partial<HostedHttpOptions> = {}): Promise<string> {
  const hosted = createHostedHttpServer(options(overrides));
  servers.push(hosted);
  await new Promise<void>((resolve, reject) => {
    hosted.server.once("error", reject);
    hosted.server.listen(0, "127.0.0.1", resolve);
  });
  const address = hosted.server.address() as AddressInfo;
  return `http://127.0.0.1:${address.port}`;
}

function postMcp(baseUrl: string, method: string, params: object = {}) {
  return fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      Accept: "application/json, text/event-stream",
      Authorization: "Bearer presented-token",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.allSettled(servers.splice(0).map((hosted) => hosted.shutdown()));
});

describe("hosted HTTP server", () => {
  it("serves liveness and readiness checks without authentication", async () => {
    const baseUrl = await start();

    const health = await fetch(`${baseUrl}/healthz`);
    const readiness = await fetch(`${baseUrl}/readyz`);

    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ status: "ok" });
    expect(readiness.status).toBe(200);
    expect(await readiness.json()).toEqual({ status: "ready" });
    expect(validate).not.toHaveBeenCalled();

    const metrics = await fetch(`${baseUrl}/metrics`);
    expect(metrics.status).toBe(200);
    const body = await metrics.text();
    expect(body).toContain("bugfender_mcp_http_requests_total");
    expect(body).not.toContain("bugfender_mcp_refresh_total");
  });

  it("serves the configured OpenAI domain-verification token as exact plain text", async () => {
    const token = "challenge-token_123";
    const baseUrl = await start({ openaiAppsChallengeToken: token });

    const response = await fetch(`${baseUrl}/.well-known/openai-apps-challenge`);

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.text()).toBe(token);

    const postResponse = await fetch(`${baseUrl}/.well-known/openai-apps-challenge`, {
      method: "POST",
    });
    expect(postResponse.status).toBe(405);
    expect(postResponse.headers.get("allow")).toBe("GET");
  });

  it("does not expose the OpenAI challenge endpoint when no token is configured", async () => {
    const baseUrl = await start();
    const response = await fetch(`${baseUrl}/.well-known/openai-apps-challenge`);

    expect(response.status).toBe(404);
  });

  it("requires a bearer token on the MCP endpoint", async () => {
    const baseUrl = await start();
    const response = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", method: "initialize", id: 1, params: {} }),
    });

    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toBe(
      'Bearer resource_metadata="https://mcp.test/.well-known/oauth-protected-resource/mcp", scope="mcp:read mcp:issues:write"',
    );
    const body = await response.json() as { error?: { data?: { _meta?: Record<string, string> } } };
    expect(body.error?.data?._meta?.["mcp/www_authenticate"]).toBe(
      response.headers.get("www-authenticate"),
    );
    const metrics = await fetch(`${baseUrl}/metrics`).then((result) => result.text());
    expect(metrics).toContain('bugfender_mcp_auth_failures_total{stage="bearer",reason="missing_token"} 1');
    expect(validate).not.toHaveBeenCalled();
  });

  it("publishes OAuth protected-resource metadata at the path-qualified URL and compatibility alias", async () => {
    const baseUrl = await start();
    const response = await fetch(`${baseUrl}/.well-known/oauth-protected-resource/mcp`);

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const metadata = await response.json();
    expect(metadata).toEqual({
      resource: "https://mcp.test/mcp",
      resource_name: "Bugfender MCP",
      authorization_servers: ["https://dashboard.test"],
      scopes_supported: ["mcp:read", "mcp:issues:write"],
      bearer_methods_supported: ["header"],
      resource_documentation: "https://docs.test/mcp",
      resource_policy_uri: "https://www.test/privacy",
      resource_tos_uri: "https://www.test/terms",
    });

    const compatibilityResponse = await fetch(`${baseUrl}/.well-known/oauth-protected-resource`);
    expect(compatibilityResponse.status).toBe(200);
    expect(await compatibilityResponse.json()).toEqual(metadata);
    expect(validate).not.toHaveBeenCalled();
  });

  it("rejects malformed authorization with an invalid-token challenge", async () => {
    const baseUrl = await start();
    const response = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        Authorization: "Basic invalid",
        "Content-Type": "application/json",
      },
      body: "{}",
    });

    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toBe(
      'Bearer resource_metadata="https://mcp.test/.well-known/oauth-protected-resource/mcp", scope="mcp:read mcp:issues:write", error="invalid_token"',
    );
    expect(validate).not.toHaveBeenCalled();
  });

  it("rejects ambiguous bearer headers before contacting the backend", async () => {
    const baseUrl = await start();
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const req = request(`${baseUrl}/mcp`, {
        method: "POST",
        headers: { Authorization: ["Bearer first", "Bearer second"], "Content-Type": "application/json" },
      }, response => {
        response.resume();
        resolve(response.statusCode);
      });
      req.once("error", reject);
      req.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }));
    });
    expect(status).toBe(401);
    expect(validate).not.toHaveBeenCalled();
  });

  it.each([
    ["initialize", {}],
    ["ping", {}],
    ["tools/list", {}],
    ["tools/call", { name: "who_am_i", arguments: {} }],
    ["tools/call", { name: "update_issue_status", arguments: {} }],
    ["resources/list", {}],
    ["resources/templates/list", {}],
    ["resources/read", { uri: "bugfender://app/demo/logs" }],
  ] as const)("rejects an invalid bearer before dispatching %s %j", async (method, params) => {
    validate.mockReturnValue(Response.json({ detail: "private rejection reason" }, { status: 401 }));
    const baseUrl = await start();
    const response = await postMcp(baseUrl, method, params);
    expect(response.status).toBe(401);
    const challenge = response.headers.get("WWW-Authenticate");
    expect(challenge).toContain('error="invalid_token"');
    expect(challenge).toContain('resource_metadata="https://mcp.test/.well-known/oauth-protected-resource/mcp"');
    const body = await response.json();
    expect(body.error.data._meta["mcp/www_authenticate"]).toBe(challenge);
    expect(body.result).toBeUndefined();
    expect(JSON.stringify(body)).not.toMatch(/private rejection reason|presented-token/);
    expect(validate).toHaveBeenCalledTimes(1);
    expect(api).not.toHaveBeenCalled();
    const metrics = await fetch(`${baseUrl}/metrics`).then(r => r.text());
    expect(metrics).toContain('bugfender_mcp_auth_failures_total{stage="bearer",reason="invalid_token"} 1');
    expect(metrics).not.toContain("bugfender_mcp_tool_invocations_total{");
    expect(metrics).not.toContain("bugfender_mcp_client_initializations_total{");
  });

  it("revalidates the same token on each tool listing and observes revocation", async () => {
    const baseUrl = await start({ apiUrl: "https://api.test/" });
    const first = await postMcp(baseUrl, "tools/list");
    expect(first.status).toBe(200);
    expect((await first.json()).result.tools.length).toBeGreaterThan(0);
    validate.mockReturnValue(new Response(null, { status: 401 }));
    const second = await postMcp(baseUrl, "tools/list");
    expect(second.status).toBe(401);
    expect(validate).toHaveBeenCalledTimes(2);
    for (const [init] of validate.mock.calls) {
      expect(init.method).toBe("POST");
      expect(new Headers(init.headers).get("Authorization")).toBe("Bearer presented-token");
      expect(init.body).toBe(JSON.stringify({ resource: "https://mcp.test/mcp" }));
      expect(init.redirect).toBe("error");
    }
    expect(api).not.toHaveBeenCalled();
  });

  it.each([200, 302, 404, 429, 500, "network error"])(
    "fails closed without challenging the client when validation returns %s", async status => {
      if (typeof status === "string") validate.mockRejectedValue(new Error("private network error"));
      else validate.mockReturnValue(new Response("private response", { status }));
      const baseUrl = await start();
      const response = await postMcp(baseUrl, "tools/call", { name: "who_am_i", arguments: {} });
      expect(response.status).toBe(503);
      expect(response.headers.has("WWW-Authenticate")).toBe(false);
      expect(await response.text()).not.toMatch(/private|presented-token|mcp\/www_authenticate/);
      expect(validate).toHaveBeenCalledTimes(1);
      expect(api).not.toHaveBeenCalled();
    },
  );

  it("cancels validation at the request deadline and never dispatches a late success", async () => {
    let finish!: (response: Response) => void;
    validate.mockReturnValue(new Promise(resolve => { finish = resolve; }));
    const baseUrl = await start({ requestTimeoutMs: 50 });
    const response = await postMcp(baseUrl, "tools/call", { name: "who_am_i", arguments: {} });
    expect(response.status).toBe(504);
    expect(validate.mock.calls[0][0].signal?.aborted).toBe(true);
    finish(new Response(null, { status: 204 }));
    await new Promise(resolve => setImmediate(resolve));
    expect(api).not.toHaveBeenCalled();
  });

  it("handles MCP initialize over stateless Streamable HTTP", async () => {
    const baseUrl = await start();
    const response = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        Accept: "application/json, text/event-stream",
        Authorization: "Bearer request-token",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          capabilities: {},
          clientInfo: { name: "test", version: "1.0.0" },
          protocolVersion: "2025-06-18",
        },
      }),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("mcp-session-id")).toBeNull();
    const body = await response.json() as { result?: { serverInfo?: { name?: string } } };
    expect(body.result?.serverInfo?.name).toBe("bugfender");
  });

  it("publishes complete review metadata for every tool", async () => {
    const baseUrl = await start();
    const response = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        Accept: "application/json, text/event-stream",
        Authorization: "Bearer request-token",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });

    expect(response.status).toBe(200);
    const body = await response.json() as {
      result?: {
        tools?: Array<{
          name: string;
          title?: string;
          description?: string;
          inputSchema?: { properties?: Record<string, { description?: string }> };
          outputSchema?: {
            properties?: Record<string, unknown>;
            anyOf?: Array<{ properties?: Record<string, unknown> }>;
          };
          annotations?: {
            readOnlyHint?: boolean;
            openWorldHint?: boolean;
            destructiveHint?: boolean;
          };
          _meta?: Record<string, unknown>;
        }>;
      };
    };
    const tools = body.result?.tools ?? [];
    expect(tools.length).toBeGreaterThan(0);

    for (const tool of tools) {
      expect(tool.name).toMatch(/^[a-z][a-z0-9_]*$/);
      expect(tool.name.length, `${tool.name} exceeds Anthropic's 64-character limit`).toBeLessThanOrEqual(64);
      expect(tool.title?.trim()).toBeTruthy();
      expect(tool.description?.trim()).toBeTruthy();
      const outputVariants = [tool.outputSchema, ...(tool.outputSchema?.anyOf ?? [])];
      expect(
        outputVariants.some((schema) => schema?.properties && "ok" in schema.properties),
        `${tool.name} must publish the normalized envelope output schema: ${JSON.stringify(tool.outputSchema)}`,
      ).toBe(true);
      expect(tool.annotations?.openWorldHint).toBe(true);
      for (const [field, schema] of Object.entries(tool.inputSchema?.properties ?? {})) {
        expect(schema.description, `${tool.name}.${field} needs a description`).toBeTruthy();
      }

      if (tool.name === "update_issue_status") {
        expect(tool._meta?.securitySchemes).toEqual([{ type: "oauth2", scopes: ["mcp:issues:write"] }]);
        expect(tool.annotations).toMatchObject({
          readOnlyHint: false,
          openWorldHint: true,
          destructiveHint: true,
        });
      } else {
        expect(tool._meta?.securitySchemes).toEqual([{ type: "oauth2", scopes: ["mcp:read"] }]);
        expect(tool.annotations).toMatchObject({
          readOnlyHint: true,
          openWorldHint: true,
          destructiveHint: false,
        });
      }
    }
  });

  it("returns an MCP OAuth challenge if the token expires after validation", async () => {
    api.mockReturnValue(Response.json({ message: "internal authentication detail" }, { status: 401 }));
    const baseUrl = await start();
    const response = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        Accept: "application/json, text/event-stream",
        Authorization: "Bearer expired-token",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "who_am_i", arguments: {} },
      }),
    });

    const body = await response.json() as {
      result?: { isError?: boolean; content?: Array<{ text?: string }>; _meta?: Record<string, string> };
    };
    expect(body.result?.isError).toBe(true);
    expect(body.result?._meta?.["mcp/www_authenticate"]).toBe(
      'Bearer resource_metadata="https://mcp.test/.well-known/oauth-protected-resource/mcp", scope="mcp:read", error="invalid_token"',
    );
    expect(JSON.stringify(body)).not.toContain("internal authentication detail");
    expect(JSON.stringify(body)).not.toContain("expired-token");
  });

  it.each(["body", "header"])("requests write scope when the API reports insufficient scope via %s", async source => {
    api.mockImplementation((_, init) => {
      expect(init.headers).toEqual(expect.any(Headers));
      expect((init.headers as Headers).get("Authorization")).toBe("Bearer read-only-token");
      const headers = new Headers();
      if (source === "header") headers.set("WWW-Authenticate", 'Bearer error="insufficient_scope"');
      return Response.json({
        message: source === "body" ? "The OAuth token does not grant access to this MCP operation" : undefined,
        detail: "private authorization detail",
      }, { status: 403, headers });
    });
    const baseUrl = await start();
    const response = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        Accept: "application/json, text/event-stream",
        Authorization: "Bearer read-only-token",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "update_issue_status",
          arguments: { app_id: "app-id", issue_id: "issue-id", status: "resolved" },
        },
      }),
    });

    const body = await response.json() as {
      result?: { isError?: boolean; structuredContent?: unknown; _meta?: Record<string, string> };
    };
    expect(body.result?.isError).toBe(true);
    expect(response.status).toBe(403);
    expect(response.headers.get("WWW-Authenticate")).toBe(body.result?._meta?.["mcp/www_authenticate"]);
    expect(body.result?._meta?.["mcp/www_authenticate"]).toBe(
      'Bearer resource_metadata="https://mcp.test/.well-known/oauth-protected-resource/mcp", scope="mcp:read mcp:issues:write", error="insufficient_scope"',
    );
    expect(body.result?.structuredContent).toEqual({
      ok: false,
      error: { code: "insufficient_scope", message: "Insufficient permission" },
    });
    expect(JSON.stringify(body)).not.toContain("private authorization detail");
    expect(JSON.stringify(body)).not.toContain("read-only-token");
  });

  it("rejects oversized requests before MCP handling", async () => {
    const baseUrl = await start({ maxRequestBytes: 32 });
    const response = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        Authorization: "Bearer request-token",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ value: "x".repeat(64) }),
    });

    expect(response.status).toBe(413);
    expect(validate).not.toHaveBeenCalled();
  });

  it("rejects MCP responses larger than the configured limit", async () => {
    const baseUrl = await start({ maxResponseBytes: 16 });
    const response = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        Accept: "application/json, text/event-stream",
        Authorization: "Bearer request-token",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          capabilities: {},
          clientInfo: { name: "test", version: "1.0.0" },
          protocolVersion: "2025-11-25",
        },
      }),
    });

    expect(response.status).toBe(502);
    const metrics = await fetch(`${baseUrl}/metrics`).then((result) => result.text());
    expect(metrics).toContain('bugfender_mcp_response_truncations_total{reason="http_response_limit"} 1');
    expect(metrics).toContain('bugfender_mcp_client_initializations_total{client="other",version="1.0",protocol="2025-11-25"} 1');
  });

  it("enforces the concurrency limit", async () => {
    const baseUrl = await start({ maxConcurrency: 1 });
    const pending = request(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        Authorization: "Bearer first-token",
        "Content-Type": "application/json",
        "Transfer-Encoding": "chunked",
      },
    });
    pending.on("error", () => undefined);
    pending.write("{");
    await new Promise((resolve) => setTimeout(resolve, 20));

    const response = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        Authorization: "Bearer second-token",
        "Content-Type": "application/json",
      },
      body: "{}",
    });

    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe("1");
    const metrics = await fetch(`${baseUrl}/metrics`).then((result) => result.text());
    expect(metrics).toContain('bugfender_mcp_saturation_events_total{reason="concurrency_limit"} 1');
    pending.destroy();
  });

  it.each([404, 403])("handles app discovery status %i in list_teams", async status => {
    const paths: string[] = [];
    api.mockImplementation(url => {
      paths.push(url.pathname);
      if (url.pathname === "/me") return Response.json({ teams: [{ id: 7, name: "Demo" }] });
      if (url.pathname === "/apps") return Response.json({}, { status });
      return Response.json([{ team_id: 7, key: "private" }, { team_id: 8 }]);
    });
    const baseUrl = await start();
    const response = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { Accept: "application/json, text/event-stream", Authorization: "Bearer test-token", "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_teams", arguments: {} } }),
    });
    const result = (await response.json()).result.structuredContent;
    expect(paths).toEqual(["/me", "/apps", ...(status === 404 ? ["/app/"] : [])]);
    if (status === 404) expect(result).toEqual({ ok: true, data: [{ name: "Demo", app_count: 1 }] });
    else expect(result.ok).toBe(false);
  });

  it("keeps concurrent users' bearer credentials isolated", async () => {
    api.mockImplementation(async (_, init) => {
      const headers = new Headers(init.headers);
      const authorization = headers.get("Authorization");
      await new Promise((resolve) => setTimeout(resolve, authorization === "Bearer first-user-token" ? 20 : 5));
      const caller = authorization === "Bearer first-user-token" ? "first" : "second";
      return new Response(JSON.stringify({ public_id: caller, name: `${caller} user` }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    const baseUrl = await start();
    const callTool = async (id: number, token: string, name = "who_am_i") => {
      const response = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          Accept: "application/json, text/event-stream",
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: { name, arguments: {} },
        }),
      });
      return response.json() as Promise<{
        result?: { structuredContent?: { ok?: boolean; data?: { public_id?: string } } };
      }>;
    };

    const [first, second] = await Promise.all([
      callTool(1, "first-user-token"),
      callTool(2, "second-user-token"),
    ]);

    expect(first.result?.structuredContent).toEqual({
      ok: true,
      data: { public_id: "first", name: "first user", teams: [] },
    });
    expect(second.result?.structuredContent).toEqual({
      ok: true,
      data: { public_id: "second", name: "second user", teams: [] },
    });
    await callTool(3, "first-user-token", "unregistered_tool");
    const metrics = await fetch(`${baseUrl}/metrics`).then((result) => result.text());
    expect(metrics).not.toContain('tool="unregistered_tool"');
    expect(metrics).toContain('bugfender_mcp_tool_invocations_total{tool="who_am_i"} 2');
    expect(metrics).toContain('bugfender_mcp_api_responses_total{status="200"} 2');
    expect(metrics).toContain('bugfender_mcp_api_responses_total{status="204"} 3');
    expect(validate.mock.calls.map(([init]) => new Headers(init.headers).get("Authorization")).sort())
      .toEqual(["Bearer first-user-token", "Bearer first-user-token", "Bearer second-user-token"]);
  });

  it("times out the complete request, including body receipt", async () => {
    const baseUrl = await start({ requestTimeoutMs: 50 });
    const status = await new Promise<number>((resolve, reject) => {
      const pending = request(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          Authorization: "Bearer request-token",
          "Content-Type": "application/json",
          "Transfer-Encoding": "chunked",
        },
      });
      pending.once("error", reject);
      pending.once("response", (response) => {
        response.resume();
        response.once("end", () => {
          pending.destroy();
          resolve(response.statusCode || 0);
        });
      });
      pending.write("{");
    });

    expect(status).toBe(504);
  });
});

describe("hosted configuration", () => {
  it("creates isolated non-persisting runtime configuration", () => {
    const first = createHostedRuntimeConfig("first-token", "https://api.test/", "https://mcp.test/mcp");
    const second = createHostedRuntimeConfig("second-token", "https://api.test/", "https://mcp.test/mcp");

    expect(first).not.toBe(second);
    expect(first.apiToken).toBe("first-token");
    expect(second.apiToken).toBe("second-token");
    expect(first.refreshToken).toBeUndefined();
    expect(first.persistRuntimeTokens).toBe(false);
    expect(first.configPath).toBe("");
    expect(first.hostedOAuth?.protectedResourceMetadataUrl)
      .toBe("https://mcp.test/.well-known/oauth-protected-resource/mcp");
  });

  it("loads limits from environment and rejects invalid values", () => {
    expect(loadHostedHttpOptions({}).port).toBe(3002);
    expect(loadHostedHttpOptions({}).apiUrl).toBe("https://app.bugfender.com/api");
    expect(loadHostedHttpOptions({}).resourceUrl).toBe("https://mcp.bugfender.com/mcp");
    expect(loadHostedHttpOptions({}).authorizationServerUrl).toBe("https://app.bugfender.com");
    const loaded = loadHostedHttpOptions({
      BUGFENDER_MCP_PORT: "4000",
      BUGFENDER_MCP_MAX_CONCURRENCY: "7",
      BUGFENDER_OPENAI_APPS_CHALLENGE_TOKEN: "challenge-token_123",
    });
    expect(loaded.port).toBe(4000);
    expect(loaded.maxConcurrency).toBe(7);
    expect(loaded.openaiAppsChallengeToken).toBe("challenge-token_123");
    expect(() => loadHostedHttpOptions({ BUGFENDER_MCP_PORT: "nope" })).toThrow(
      "BUGFENDER_MCP_PORT must be a positive integer",
    );
    expect(loadHostedHttpOptions({ BUGFENDER_MCP_RESOURCE_URL: "https://mcp.test/mcp" }).resourceUrl)
      .toBe("https://mcp.test/mcp");
    expect(loadHostedHttpOptions({
      BUGFENDER_MCP_RESOURCE_URL: "http://localhost:3002/mcp",
      BUGFENDER_OAUTH_ISSUER: "http://127.0.0.1:3000",
    })).toMatchObject({
      resourceUrl: "http://localhost:3002/mcp",
      authorizationServerUrl: "http://127.0.0.1:3000",
    });
    expect(() => loadHostedHttpOptions({ BUGFENDER_MCP_RESOURCE_URL: "https://mcp.test" }))
      .toThrow("BUGFENDER_MCP_RESOURCE_URL must be an HTTPS or loopback HTTP endpoint URL");
    expect(() => loadHostedHttpOptions({ BUGFENDER_MCP_RESOURCE_URL: "https://mcp.test/mcp/" }))
      .toThrow("BUGFENDER_MCP_RESOURCE_URL must be an HTTPS or loopback HTTP endpoint URL");
    expect(() => loadHostedHttpOptions({ BUGFENDER_MCP_RESOURCE_URL: "http://mcp.test/mcp" }))
      .toThrow("BUGFENDER_MCP_RESOURCE_URL must be an HTTPS or loopback HTTP endpoint URL");
    expect(() => loadHostedHttpOptions({ BUGFENDER_OAUTH_ISSUER: "http://dashboard.test" }))
      .toThrow("BUGFENDER_OAUTH_ISSUER must be an HTTPS or loopback HTTP origin");
    expect(() => loadHostedHttpOptions({
      BUGFENDER_OPENAI_APPS_CHALLENGE_TOKEN: " challenge-token_123",
    })).toThrow(
      "BUGFENDER_OPENAI_APPS_CHALLENGE_TOKEN must be a non-empty single-line value without surrounding whitespace",
    );
  });
});
