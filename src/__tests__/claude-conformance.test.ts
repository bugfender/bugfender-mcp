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

async function callWithApi(name: string, args: Record<string, unknown>, respond: (query: URLSearchParams, path: string) => Response) {
  const baseUrl = await start();
  const realFetch = globalThis.fetch.bind(globalThis);
  const queries: Record<string, string>[] = [];
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    if (url.origin !== "https://api.test") return realFetch(input, init);
    queries.push(Object.fromEntries(url.searchParams));
    return respond(url.searchParams, url.pathname);
  });
  try {
    const response = await mcp(baseUrl, {
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name, arguments: { app_id: "demo", ...args } },
    });
    return { queries, result: (await response.json()).result };
  } finally {
    spy.mockRestore();
  }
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

  it("uses the UTC calendar day for daily summaries with an explicit time zone", async () => {
    const { queries, result } = await callWithApi("get_app_summary", {
      date_range_start: "2026-01-02T00:15:00+02:00",
    }, () => Response.json({ App: "Demo", Crashes: 541 }));
    expect(queries).toEqual([{ date: "2026-01-01" }]);
    expect(result.structuredContent.data.Crashes).toBe(541);
  });

  it.each(["list_issues", "get_feedback"])("reads individual feedback through %s", async (name) => {
    const filters = name === "list_issues"
      ? { type: "feedback", query: "page load", content: "blank", issue_status: "open", version: 7 } : {};
    const { queries, result } = await callWithApi(name, {
      ...filters, date_range_start: "2026-01-01", page: 2, page_size: 1,
    }, (_, path) => {
      expect(path).toMatch(/\/app\/demo\/issues$/);
      return Response.json({ issues: [{ id: "individual", type: 2, created_at: "2026-01-02T00:00:00Z", private_data: "omit" }],
        item_count_is_accurate: true, page_index: 2, page_size: 1, total_pages: 3, item_count: 3 });
    });
    expect(JSON.stringify(result)).not.toContain("private_data");
    expect(queries[0]).toMatchObject({
      type: "user feedback", page: "2", page_size: "1", date_range_start: expect.stringMatching(/^2026-01-01T/),
      ...(name === "list_issues" ? { query: 'title:"page load" content:"blank"', issue_status: "open", version: "7" } : {}),
    });
    expect(result.structuredContent).toMatchObject({
      ok: true, data: [{ id: "individual" }], pagination: { current_page: 2, total_items: 3, has_next_page: true },
    });
  });

  it.each(["get_crash_details", "get_issue"])("keeps oversized traces readable in %s", async (name) => {
    const body = "😀\n".repeat(15000);
    const args = name === "get_issue" ? { issue_id: "group" } : { hash: "group" };
    const read = async (offset: number) => {
      const { result, queries } = await callWithApi(name, {
        ...args, date_range_start: "2026-01-01", body_offset: offset,
      }, (_, path) => Response.json(path.endsWith("/devices") ? { data: [] } : {
        hash: "group", count: 7, body, sample_issue_body: body, key: "secret", os: { key: ["iOS"], count: [7] },
      }));
      expect(queries.every(q => q.date_range_start.startsWith("2026-01-01T") && !("body_offset" in q))).toBe(true);
      const envelope = result.structuredContent;
      expect(Buffer.byteLength(JSON.stringify(envelope))).toBeLessThan(96 * 1024);
      const detail = envelope.data.details ?? envelope.data;
      expect(detail).toMatchObject({ count: 7, hash: "group", os: { labels: ["iOS"], count: [7] } });
      expect(detail).not.toHaveProperty("key");
      return { chunk: detail.body, next: envelope.pagination?.next_body_offset };
    };
    const first = await read(0);
    expect(first.next).toBeGreaterThan(0);
    const second = await read(first.next);
    expect(first.chunk + second.chunk).toBe(body);
    expect(second.next).toBeUndefined();
  });

  it.each(["get_crash_details", "get_issue"])("keeps the group body when %s has only a sample ID", async name => {
    const args = name === "get_issue" ? { issue_id: "group" } : { hash: "group" };
    const { result, queries } = await callWithApi(name, args, (_, path) => Response.json(
      path.endsWith("/devices") ? { data: [] } : { sample_uuid: "abc", sample_issue_body: "ABC", body: "Group trace" },
    ));
    const { data, warnings } = result.structuredContent;
    expect(data.details ?? data).toMatchObject({ sample_uuid: "abc", sample_issue_body: "", body: "Group trace" });
    expect(warnings[0].code).toBe("sample_unavailable");
    expect(queries).toHaveLength(name === "get_issue" ? 1 : 2);
  });

  const window = { date_range_start: "2026-01-01T12:00:00Z", date_range_end: "2026-01-01T12:10:00Z" };
  const row = { domain: "api.test", method: "POST", endpoint: "/events", total: 70, p95Ms: 200 };

  it.each(["2026-02-30", window.date_range_start])("rejects invalid or empty network ranges ending at %s", async end => {
    const { result, queries } = await callWithApi("get_network_aggregates", {
      ...window, date_range_end: end,
    }, () => Response.json({}));
    expect(queries).toHaveLength(0);
    expect(result.isError).toBe(true);
  });

  it.each(["get_network_aggregates", "get_network_details"])("uses the dashboard date preset for %s", async name => {
    const args = name === "get_network_details" ? { domain: row.domain } : {};
    const { queries } = await callWithApi(name, args, () => Response.json({}));
    const end = new Date(queries[0].date_range_end);
    end.setUTCHours(0, 0, 0, 0);
    end.setUTCDate(end.getUTCDate() - 30);
    expect(queries[0].date_range_start).toBe(end.toISOString());
  });

  it("shares the exclusive end of the last calendar day across filtered network calls", async () => {
    const { queries } = await callWithApi("get_network_aggregates", { os: "iOS", date_range_end: "2026-01-31" },
      (_, path) => Response.json(path.endsWith("/aggregates") ? { rows: [row] } : { total_from_metrics: 3 }));
    expect(queries).toHaveLength(2);
    for (const q of queries) expect(q).toMatchObject({
      date_range_start: "2026-01-01T00:00:00.000Z", date_range_end: "2026-02-01T00:00:00.000Z",
    });
  });

  it("distinguishes unavailable percentiles and sample-only model filters from measured chart values", async () => {
    const metrics = [{ total: 4, p95Ms: 0 }, { total: 0 }];
    const { result, queries } = await callWithApi("get_network_details", {
      ...window, domain: row.domain, device_model: "Example",
    }, () => Response.json({ metrics_over_time: metrics, chart_range_expanded: true }));
    expect(queries).toEqual([{ ...window, domain: row.domain, device_model: "Example" }]);
    expect(result.structuredContent.data.metrics_over_time).toEqual(metrics);
    expect(result.structuredContent.warnings).toMatchObject([
      { code: "samples_only" }, { code: "chart_range_expanded" }, { code: "missing_percentiles" },
    ]);
  });

  it("keeps zero percentiles and empty buckets without warnings", async () => {
    const metrics = [{ total: 1, p95Ms: 0, p99Ms: 0 }, { total: 0 }];
    const { result } = await callWithApi("get_network_details", { domain: row.domain, ...window },
      () => Response.json({ metrics_over_time: metrics }));
    expect(result.structuredContent).toEqual({ ok: true, data: { metrics_over_time: metrics } });
  });

  it("preserves ordinary network filters and aggregate metrics", async () => {
    const { result, queries } = await callWithApi("get_network_aggregates", { ...window, method: "POST", endpoint: "/events" },
      () => Response.json({ rows: [row], total_count: 1 }));
    expect(queries).toEqual([{ ...window, method: "POST", endpoint: "/events" }]);
    expect(result.structuredContent.data).toEqual({ rows: [row], total_count: 1 });
  });

  it("uses only filtered metrics for network dimensions, including combined filters", async () => {
    const dimensions = { device_udid: "demo", os: "Some OS", os_version: "17", app_version: "1.0" };
    const { result, queries } = await callWithApi("get_network_aggregates", { ...window, ...dimensions, method: "POST" },
      (_, path) => path.endsWith("/aggregates")
        ? Response.json({ rows: [row], total_count: 1 })
        : Response.json({ metrics_over_time: [{ total: 1 }, { total: 2 }], total_samples: 1 }));
    expect(queries).toEqual([{ ...window, method: "POST" }, {
      ...window, ...dimensions, method: "POST", endpoint: "/events", domain: "api.test", sample_page_size: "1",
    }]);
    expect(result.structuredContent.data).toEqual({ rows: [{ domain: "api.test", method: "POST", endpoint: "/events", total: 3 }] });
  });

  it("resumes at the first unexamined candidate even when a filtered page is empty", async () => {
    const { result, queries } = await callWithApi("get_network_aggregates", { ...window, os: "absent", cursor: 9 },
      (_, path) => path.endsWith("/aggregates")
        ? Response.json({ rows: Array.from({ length: 10 }, (_, n) => ({ ...row, endpoint: "/e" + n })), next_cursor: 19 })
        : Response.json({ metrics_over_time: [], total_samples: 0 }));
    expect(queries).toHaveLength(9);
    expect(result.structuredContent.data).toEqual({ rows: [], next_cursor: 17 });
  });

  it.each([{ query: "os:iOS" }, { os: "iOS", avg_duration_ms: ">30" }])("rejects ambiguous network filters %o", async filters => {
    const { result, queries } = await callWithApi("get_network_aggregates", { ...window, ...filters }, () => Response.json({}));
    expect(queries).toHaveLength(0);
    expect(result.isError).toBe(true);
  });

  it.each(["chart_unavailable", "chart_range_expanded"])("does not substitute samples when %s", async flag => {
    const { result } = await callWithApi("get_network_aggregates", { ...window, os: "Android" },
      (_, path) => Response.json(path.endsWith("/aggregates") ? { rows: [row] } : { [flag]: true, total_samples: 3 }));
    expect(result.isError).toBe(true);
  });

  it("fills version pages after removing numeric ID-only matches", async () => {
    const { result, queries } = await callWithApi("list_app_versions", { search: "42", page_size: 1 }, q =>
      Response.json(q.has("next_cursor")
        ? { data: [{ id: 41, version: "1", build: "42" }], next_cursor: null }
        : { data: [{ id: 42, version: "2", build: "1" }], next_cursor: 42, total_count: 1 }));
    expect(queries[1]).toEqual({ search: "42", page_size: "1", next_cursor: "42" });
    expect(result.structuredContent.data).toMatchObject({ data: [{ id: 41 }], total_count: 1, next_cursor: null });
  });

  it.each([["wanted", 1], ["absent", 0]])("checks issue device %s before reporting totals", async (device_udid, count) => {
    const { result, queries } = await callWithApi("get_issue_devices", { hash: "group", device_udid, page_size: 1 }, q => {
      const first = q.get("page") === "1";
      return Response.json({ data: [{ device_udid: first ? "other" : "wanted" }], pagination: { has_next_page: first, total_items: 2 } });
    });
    expect(queries).toHaveLength(2);
    expect(result.structuredContent.data.data).toHaveLength(count);
    expect(result.structuredContent.data.pagination).toMatchObject({ has_next_page: false, total_items: count });
  });

  const dayStats = { dates: ["2026-01-01"], values: [538], new_issues: { dates: ["2026-01-01"], values: [0] } };
  const events = {
    page_index: 1, page_size: 100, item_count_is_accurate: true, total_pages: 1, item_count: 3,
    issues: ["11:59:59", "12:00:00", "12:10:00"].map((time, i) => ({
      id: "event" + i, device_id: "one", type: 1, created_at: "2026-01-01T" + time + "Z",
    })),
  };

  it.each(["get_crash_stats", "get_issue_stats", "get_crash_device_stats", "get_issue_device_stats"])(
    "uses only dashboard group rollups for partial days in %s", async name => {
      const args = name.startsWith("get_issue") ? { ...window, type: "crash" } : window;
      const { result, queries } = await callWithApi(name, args, (_, path) => {
        expect(path).toMatch(name.includes("device") ? /issues-aggregation\/device-stats$/ : /issues-aggregation\/stats$/);
        return Response.json(dayStats);
      });
      expect(queries).toEqual([{ ...window, issue_type: "1" }]);
      expect(result.structuredContent.data).toEqual(dayStats);
      expect(result.structuredContent.warnings).toMatchObject([{ code: "daily_rollup" }]);
    });

  it("preserves daily device counts on both boundaries of a multi-day range", async () => {
    const { result, queries } = await callWithApi("get_issue_device_stats", {
      ...window, date_range_end: "2026-01-03T12:10:00Z",
    }, () => Response.json({ dates: ["2026-01-01", "2026-01-02", "2026-01-03"], values: [20, 33, 20] }));
    expect(queries).toHaveLength(1);
    expect(result.structuredContent.data.values).toEqual([20, 33, 20]);
  });

  it("returns no invented group membership for sub-day hash filters", async () => {
    const { result, queries } = await callWithApi("get_crash_stats", { ...window, hash: "h" }, () => Response.json(dayStats));
    expect(queries).toHaveLength(1);
    expect(result.structuredContent.warnings[0].code).toBe("daily_rollup");
  });

  it("preserves complete UTC day counts without event reads", async () => {
    const { result, queries } = await callWithApi("get_issue_stats", {
      date_range_start: "2026-01-01", date_range_end: "2026-01-01",
    }, () => Response.json(dayStats));
    expect(queries).toHaveLength(1);
    expect(result.structuredContent).toEqual({ ok: true, data: dayStats });
  });

  it("passes the version to the group API and discloses mixed-version counts", async () => {
    const { result, queries } = await callWithApi("get_issue_stats", {
      type: "crash", version: 42, date_range_start: "2026-01-01", date_range_end: "2026-01-01",
    }, () => Response.json(dayStats));
    expect(queries).toHaveLength(1);
    expect(queries[0]).toMatchObject({ issue_type: "1", app_version: "42" });
    expect(result.structuredContent.data).toEqual(dayStats);
    expect(result.structuredContent.warnings).toMatchObject([{ code: "group_version" }]);
  });

  it("combines feedback pages without using the group endpoint", async () => {
    const { result, queries } = await callWithApi("get_issue_device_stats", { ...window, type: "feedback" }, (q, path) => {
      expect(path).toMatch(/\/issues$/);
      const page = Number(q.get("page"));
      return Response.json({ ...events, page_index: page, total_pages: 2, item_count: 2,
        issues: [{ ...events.issues[page], type: 2, device_id: String(page) }] });
    });
    expect(queries.map(q => q.page)).toEqual(["1", "2"]);
    expect(result.structuredContent.data).toMatchObject({ dates: ["2026-01-01"], values: [2] });
  });

  it("uses an accurate single-day feedback total without fetching hundreds of pages", async () => {
    const { result, queries } = await callWithApi("get_issue_stats", { ...window, type: "feedback" }, () => Response.json({
      ...events, total_pages: 100, item_count: 10000, issues: [{ ...events.issues[1], type: 2 }],
    }));
    expect(queries).toHaveLength(1);
    expect(queries[0].type).toBe("user feedback");
    expect(result.structuredContent.data.values).toEqual([10000]);
  });

  it("does not retry or hide denied feedback access", async () => {
    const { result, queries } = await callWithApi("get_issue_stats", { ...window, type: "feedback" },
      () => Response.json({}, { status: 403 }));
    expect(queries).toHaveLength(1);
    expect(result.structuredContent.error.code).toBe("permission_denied");
  });

  it("returns an explicit error when a device lookup cannot finish", async () => {
    const { result, queries } = await callWithApi("get_issue_devices", { hash: "group", device_udid: "missing" },
      () => Response.json({ data: [], pagination: { has_next_page: true } }));
    expect(queries).toHaveLength(5);
    expect(result.isError).toBe(true);
  });

  it("refuses incomplete event pages instead of returning a partial total", async () => {
    const { result } = await callWithApi("get_issue_stats", { ...window, type: "feedback" },
      () => Response.json({ ...events, item_count: 5, issues: events.issues.map(e => ({ ...e, type: 2 })) }));
    expect(result.isError).toBe(true);
  });

  it("rejects a malformed feedback response instead of reporting zero feedback", async () => {
    const { result } = await callWithApi("get_feedback", {}, () => Response.json({ data: [] }));
    expect(result.isError).toBe(true);
  });

  it.each([undefined, "last_active"])("preserves unfiltered device activity sorting with order=%s", async order => {
    const { queries, result } = await callWithApi("search_devices", { order, page_size: 50 }, query => {
      if (query.get("order") === "last_active") return Response.json({}, { status: 400 });
      return Response.json({ devices: [{ model: "recent" }], next_cursor: "more" });
    });
    expect(queries).toEqual([
      { format: "json", page_size: "50", order: "last_active" },
      { format: "json", page_size: "50", order: "seen" },
    ]);
    expect(result.structuredContent).toMatchObject({ data: [{ model: "recent" }], pagination: { next_cursor: "more" } });
  });

  describe.each(["count_devices", "search_devices"])("%s on legacy servers", name => {
    it.each([
      { filters: {}, status: undefined },
      { filters: { enabled: null }, status: undefined },
      { filters: { erased: null }, status: undefined },
      { filters: { enabled: false }, status: "0" },
      { filters: { enabled: true }, status: "1" },
    ])("preserves iOS filtering with $filters", async ({ filters, status }) => {
      const search = name === "search_devices";
      const args = { os_name: "iOS", ...filters, ...(search ? { page_size: 50 } : {}) };
      const { queries, result } = await callWithApi(name, args, query => {
        if (query.has("query")) return Response.json({}, { status: 400 });
        return Response.json({ devices: [{ model: "demo" }], total_count: 7 });
      });
      const base = { format: "json", page_size: search ? "50" : "1" };
      expect(queries).toEqual([
        {
          ...base,
          query: 'os_name:"iOS"',
          ...(search && { order: "last_active" }),
          ...(status !== undefined && { enabled: String(filters.enabled) }),
        },
        {
          ...base,
          os_name: "iOS",
          ...(search && { order: "seen" }),
          ...(status !== undefined && { device_status: status }),
        },
      ]);
      expect(result.structuredContent.data).toEqual(search ? [{ model: "demo" }] : 7);
    });
  });

  it.each([{ enabled: null }, { os_name: "iOS", erased: false }])("does not retry a device count with no safe translation for %j", async filters => {
    const { queries, result } = await callWithApi("count_devices", filters, () => Response.json({}, { status: 400 }));
    expect(queries).toHaveLength(1);
    expect(result.isError).toBe(true);
  });

  describe.each(["modern", "legacy"])("search_logs on %s servers", server => {
    it.each([undefined, true, false])("preserves log navigation with include_last=%s", async include_last => {
      const data = [{ message: "before" }, { message: "payment failed" }, { message: "after" }];
      const pagination = {
        previous: "previous-page", next: "next-page", last: "last-page",
        anchor_index: 1,
        search_results: { current: 1, total: 3, previous: null, next: "next-match" },
      };
      const filters = { page_size: 3, include_context: true, text_highlight: "payment", date_range_start: "2026-01-02" };
      const { queries, result } = await callWithApi("search_logs", { ...filters, include_last }, query => {
        if (server === "legacy" && query.has("include_last")) return Response.json({}, { status: 400 });
        return Response.json({ data, ...pagination, out_of_retention_period: false });
      });
      const base = {
        page_size: "3", include_context: "true", text_highlight: "payment",
        date_range_start: "2026-01-02T00:00:00Z",
      };
      const first = include_last === undefined ? base : { ...base, include_last: String(include_last) };
      const retry = server === "legacy" && include_last !== undefined;
      expect(queries).toEqual(retry ? [first, base] : [first]);
      expect(result).toMatchObject({
        isError: false,
        structuredContent: {
          ok: true, data,
          pagination: { ...pagination, last: include_last === false ? null : pagination.last },
        },
      });
    });
  });

  it.each([[400, undefined], [403, false]] as const)("does not retry log error %s with include_last=%s", async (status, include_last) => {
    const { queries, result } = await callWithApi("search_logs", { include_last }, () => Response.json({}, { status }));
    expect(queries).toHaveLength(1);
    expect(result.isError).toBe(true);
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
      'Bearer resource_metadata="https://mcp.test/.well-known/oauth-protected-resource/mcp", scope="mcp:read mcp:issues:write"',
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
