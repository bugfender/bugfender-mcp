import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { BugfenderClient } from "../client.js";
import { SERVER_VERSION } from "../constants.js";
import { BugfenderApiError } from "../errors.js";

vi.mock("../config.js", () => ({
  saveConfig: vi.fn(),
}));

function makeClient(overrides?: Partial<ConstructorParameters<typeof BugfenderClient>[0]>) {
  return new BugfenderClient({
    apiUrl: "https://api.test",
    configPath: "/tmp/test.json",
    persistRuntimeTokens: true,
    apiToken: "tok_api",
    refreshToken: "tok_refresh",
    ...overrides,
  });
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

describe("BugfenderClient", () => {
  let fetchSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("successful requests", () => {
    it("makes GET requests and returns parsed JSON", async () => {
      fetchSpy.mockResolvedValueOnce(jsonResponse({ items: [1, 2] }));
      const client = makeClient();
      const result = await client.getJson("/api/app/{id}/versions", { id: "app-1" }, {});
      expect(result).toEqual({ items: [1, 2] });
      expect(fetchSpy).toHaveBeenCalledOnce();
      const [url] = fetchSpy.mock.calls[0];
      expect(url).toBe("https://api.test/app/app-1/versions");
    });

    it("does not retry a write on uncertain server failure", async () => {
      fetchSpy.mockResolvedValueOnce(jsonResponse({}, 503));
      await expect(makeClient().updateIssueStatus({ app_id: "a", hash: "h" }, { status: 3 })).rejects.toThrow(BugfenderApiError);
      expect(fetchSpy).toHaveBeenCalledOnce();
    });

    it("makes PUT requests with JSON body", async () => {
      fetchSpy.mockResolvedValueOnce(jsonResponse({ ok: true }));
      const client = makeClient();
      await client.updateIssueStatus({ app_id: "app-1", hash: "hash-1" }, { status: 3 });
      const [url, init] = fetchSpy.mock.calls[0];
      expect(url).toBe("https://api.test/app/app-1/issues-aggregation/hash-1");
      expect(init.method).toBe("PUT");
      expect(init.body).toBe(JSON.stringify({ status: 3 }));
    });
  });

  describe("buildHeaders", () => {
    it("sets Authorization when token is present", async () => {
      fetchSpy.mockResolvedValueOnce(jsonResponse({}));
      const client = makeClient({ apiToken: "my-token" });
      await client.getJson("/api/me", {}, {});
      const [, init] = fetchSpy.mock.calls[0];
      const headers = init.headers as Headers;
      expect(headers.get("Authorization")).toBe("Bearer my-token");
      expect(headers.get("Accept-Encoding")).toBe("identity");
    });

    it("sets Content-Type for writes", async () => {
      fetchSpy.mockResolvedValueOnce(jsonResponse({}));
      const client = makeClient();
      await client.updateIssueStatus({ app_id: "a", hash: "h" }, { status: 1 });
      const [, init] = fetchSpy.mock.calls[0];
      const headers = init.headers as Headers;
      expect(headers.get("Content-Type")).toBe("application/json");
    });

    it("does not set Content-Type for GET requests", async () => {
      fetchSpy.mockResolvedValueOnce(jsonResponse({}));
      const client = makeClient();
      await client.getJson("/api/me", {}, {});
      const [, init] = fetchSpy.mock.calls[0];
      const headers = init.headers as Headers;
      expect(headers.get("Content-Type")).toBeNull();
    });
  });

  describe("retry logic", () => {
    it("retries on 429 up to 3 attempts", async () => {
      fetchSpy
        .mockResolvedValueOnce(jsonResponse({}, 429))
        .mockResolvedValueOnce(jsonResponse({}, 429))
        .mockResolvedValueOnce(jsonResponse({ ok: true }));
      const client = makeClient();
      const result = await client.getJson("/api/me", {}, {});
      expect(result).toEqual({ ok: true });
      expect(fetchSpy).toHaveBeenCalledTimes(3);
    });

    it("retries on 500", async () => {
      fetchSpy
        .mockResolvedValueOnce(jsonResponse({}, 500))
        .mockResolvedValueOnce(jsonResponse({ ok: true }));
      const client = makeClient();
      const result = await client.getJson("/api/me", {}, {});
      expect(result).toEqual({ ok: true });
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    });

    it("does not retry on 400", async () => {
      fetchSpy.mockResolvedValueOnce(jsonResponse({ error: "bad" }, 400));
      const client = makeClient();
      await expect(client.getJson("/api/me", {}, {})).rejects.toThrow(BugfenderApiError);
      expect(fetchSpy).toHaveBeenCalledOnce();
    });

    it("does not retry on 404", async () => {
      fetchSpy.mockResolvedValueOnce(jsonResponse({}, 404));
      const client = makeClient();
      await expect(client.getJson("/api/me", {}, {})).rejects.toThrow(BugfenderApiError);
      expect(fetchSpy).toHaveBeenCalledOnce();
    });

    it("throws after exhausting retries on 429", async () => {
      fetchSpy
        .mockResolvedValueOnce(jsonResponse({}, 429))
        .mockResolvedValueOnce(jsonResponse({}, 429))
        .mockResolvedValueOnce(jsonResponse({}, 429));
      const client = makeClient();
      await expect(client.getJson("/api/me", {}, {})).rejects.toThrow(BugfenderApiError);
      expect(fetchSpy).toHaveBeenCalledTimes(3);
    });
  });

  describe("token refresh", () => {
    it("refreshes token on 401 and retries original request", async () => {
      fetchSpy
        // First request: 401
        .mockResolvedValueOnce(jsonResponse({}, 401))
        // Refresh call
        .mockResolvedValueOnce(jsonResponse({ api_token: "new_api", refresh_token: "new_refresh" }))
        // Retried original request
        .mockResolvedValueOnce(jsonResponse({ data: "ok" }));
      const client = makeClient();
      const result = await client.getJson("/api/me", {}, {});
      expect(result).toEqual({ data: "ok" });
      expect(fetchSpy).toHaveBeenCalledTimes(3);
      // Verify the refresh call went to /mcp/refresh
      const [refreshUrl] = fetchSpy.mock.calls[1];
      expect(refreshUrl).toBe("https://api.test/mcp/refresh");
      for (const [, init] of fetchSpy.mock.calls) {
        expect(new Headers(init.headers).get("User-Agent")).toBe(`bugfender-mcp/${SERVER_VERSION}`);
      }
    });

    it.each([{ statuses: [429] }, { statuses: [503, 429] }])("refreshes on 401 after $statuses", async ({ statuses }) => {
      for (const status of statuses) {
        fetchSpy.mockResolvedValueOnce(jsonResponse({}, status, { "Retry-After": "0" }));
      }
      fetchSpy
        .mockResolvedValueOnce(jsonResponse({}, 401))
        .mockResolvedValueOnce(jsonResponse({ api_token: "new_api" }))
        .mockResolvedValueOnce(jsonResponse({ public_id: "me" }));

      await expect(makeClient().getJson("/api/me", {}, {})).resolves.toEqual({ public_id: "me" });
      expect(fetchSpy.mock.calls.at(-2)?.[0]).toBe("https://api.test/mcp/refresh");
      const [url, init] = fetchSpy.mock.calls.at(-1)!;
      expect(url).toBe("https://api.test/me");
      expect(init.headers.get("Authorization")).toBe("Bearer new_api");
    });

    it("stops after one refresh if the new token also returns 401", async () => {
      fetchSpy
        .mockResolvedValueOnce(jsonResponse({}, 401))
        .mockResolvedValueOnce(jsonResponse({ api_token: "new_api" }))
        .mockResolvedValueOnce(jsonResponse({}, 401));

      await expect(makeClient().getJson("/api/me", {}, {})).rejects.toMatchObject({ status: 401 });
      expect(fetchSpy).toHaveBeenCalledTimes(3);
    });

    it("calls persistTokens (saveConfig) after successful refresh", async () => {
      const { saveConfig } = await import("../config.js");
      fetchSpy
        .mockResolvedValueOnce(jsonResponse({}, 401))
        .mockResolvedValueOnce(jsonResponse({ api_token: "new_api", refresh_token: "new_refresh" }))
        .mockResolvedValueOnce(jsonResponse({ ok: true }));
      const client = makeClient();
      await client.getJson("/api/me", {}, {});
      expect(saveConfig).toHaveBeenCalled();
    });

    it("throws token_expired error when refresh fails", async () => {
      fetchSpy
        .mockResolvedValueOnce(jsonResponse({}, 401))
        .mockResolvedValueOnce(jsonResponse({}, 401));
      const client = makeClient();
      await expect(client.getJson("/api/me", {}, {})).rejects.toThrow("token expired");
    });

    it("logs to console.error when refresh throws", async () => {
      const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      fetchSpy
        .mockResolvedValueOnce(jsonResponse({}, 401))
        // Refresh call throws a network error
        .mockRejectedValueOnce(new Error("network error"));
      const client = makeClient();
      await expect(client.getJson("/api/me", {}, {})).rejects.toThrow("token expired");
      expect(consoleSpy).toHaveBeenCalledOnce();
      const entry = JSON.parse(consoleSpy.mock.calls[0][0] as string) as Record<string, unknown>;
      expect(entry).toMatchObject({
        level: "error",
        event: "bugfender_token_refresh_failed",
        error_name: "Error",
      });
      expect(consoleSpy.mock.calls[0][0]).not.toContain("network error");
    });
  });

  describe("timeout", () => {
    it("passes AbortSignal.timeout to fetch", async () => {
      fetchSpy.mockResolvedValueOnce(jsonResponse({}));
      const client = makeClient();
      await client.getJson("/api/me", {}, {});
      const [, init] = fetchSpy.mock.calls[0];
      expect(init.signal).toBeDefined();
    });
  });

  it("does not log request paths, query values, tokens, or raw network error messages", async () => {
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    fetchSpy.mockRejectedValueOnce(new Error("failed for token=secret and customer-log-payload"));
    const client = makeClient();

    await expect(client.getJson("/api/app/{app_id}/issues-aggregation/summary", { app_id: "private-app" }, { query: "customer-log-payload" })).rejects.toThrow();

    const entry = consoleSpy.mock.calls[0][0] as string;
    expect(entry).toContain('"event":"bugfender_api_fetch_failed"');
    expect(entry).not.toContain("private-app");
    expect(entry).not.toContain("private-issue");
    expect(entry).not.toContain("secret");
    expect(entry).not.toContain("customer-log-payload");
  });

  describe("auth requirement", () => {
    it("throws 401 BugfenderApiError when no tokens and requireAuth is true", async () => {
      const client = makeClient({ apiToken: undefined, refreshToken: undefined });
      await expect(client.getJson("/api/me", {}, {})).rejects.toThrow(BugfenderApiError);
    });

    it("posts refresh JSON without forwarding the expired bearer", async () => {
      fetchSpy.mockResolvedValueOnce(jsonResponse({}, 401))
        .mockResolvedValueOnce(jsonResponse({ api_token: "new", refresh_token: "rotated" }))
        .mockResolvedValueOnce(jsonResponse({ public_id: "me" }));
      await makeClient().getJson("/api/me", {}, {});
      const [url, init] = fetchSpy.mock.calls[1];
      expect(url).toBe("https://api.test/mcp/refresh");
      expect(init.method).toBe("POST");
      expect(JSON.parse(init.body)).toEqual({ refresh_token: "tok_refresh" });
      expect(new Headers(init.headers).get("authorization")).toBeNull();
    });
  });
});
