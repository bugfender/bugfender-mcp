import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { normalizeApps, normalizeAppSummary, publicAppDetails } from "../domain/public-responses.js";
import { operation } from "../api/operation.js";
import { clampPageSize } from "../utils/pagination.js";
import { sdkSnippet } from "../domain/snippets.js";
import { handleTool, ok } from "../envelope.js";
import type { ServerContext } from "../server-context.js";
import {
  readOnlyOAuthMetadata,
  readOnlyToolAnnotations,
  toolEnvelopeSchema,
  toolEnvelopeWithDataSchema,
} from "../tool-metadata.js";

const list = operation("/api/app/");
const detail = operation("/api/app/{id}");
const versions = operation("/api/app/{id}/versions");
const daily = operation("/api/app/{id}/daily-summary");

const appStatsSchema = z.object({
  total_devices: z.number().optional().describe("Devices active in the last 30 days."),
  active_devices_yesterday: z.number().optional(),
  active_devices_today: z.number().optional(),
});

const appSummarySchema = z.object({
  public_app_id: z.string().optional().describe("Public app ID used by other Bugfender tools."),
  name: z.string().optional().describe("Application name."),
  platform: z.enum(["ios", "android", "web", "flutter", "unknown"]).optional().describe("Human-readable app platform."),
  team_name: z.string().optional().describe("Name of the team that owns the app."),
  stats: appStatsSchema.optional().describe("Device activity in the last 30 days, yesterday and today."),
});

const dailySummaryItemSchema = z.object({
  Title: z.string().optional().describe("Sanitized diagnostic title, limited to 240 characters."),
  Count: z.number().optional(),
});

const dailyAppSummarySchema = z.object({
  App: z.string().optional(),
  ActiveDevices: z.number().optional(),
  Crashes: z.number().optional(),
  Feedback: z.number().optional(),
  Issues: z.number().optional(),
  Logs: z.number().optional(),
  Sessions: z.number().optional(),
  TopCrashes: z.array(dailySummaryItemSchema),
  TopFeedback: z.array(dailySummaryItemSchema),
  TopIssues: z.array(dailySummaryItemSchema),
});

const versionInput = z.strictObject({
  ...versions.fields,
  page_size: versions.fields.page_size.refine(n => n === undefined || n > 0).describe("Maximum versions per page."),
});

async function versionPage(context: ServerContext, { app_id: id, ...query }: z.infer<typeof versionInput>) {
  const search = query.search?.trim().toLowerCase();
  if (!search) return ok(await context.client.getJson(versions.route, { id }, query));

  // The backend count searches version/build, but the row query also matches numeric IDs.
  const limit = clampPageSize(query.page_size);
  const first = await context.client.getJson(versions.route, { id }, { ...query, search, page_size: limit });
  let page = first;
  const data = [];
  const seen = new Set([query.next_cursor]);
  for (let i = 0; ; i++) {
    for (const row of page.data ?? []) {
      if ([row.version, row.build].some(value => value?.toLowerCase().includes(search))) data.push(row);
    }
    if (!page.next_cursor || data.length >= limit || i === 4) break;
    if (seen.has(page.next_cursor)) throw new Error("Invalid repeated version cursor.");
    seen.add(page.next_cursor);
    page = await context.client.getJson(versions.route, { id }, {
      search, next_cursor: page.next_cursor, page_size: limit - data.length,
    });
  }
  const next_cursor = page.next_cursor;
  const complete = !query.next_cursor && !next_cursor;
  return ok({ ...first, data, next_cursor, ...(complete && { total_count: data.length, total_count_is_accurate: true }) });
}

export function registerAppTools(server: McpServer, context: ServerContext): void {
  server.registerTool("list_apps", {
    title: "List Bugfender Apps",
    description: "Lists accessible apps with 30-day active device counts. Use get_app_summary for daily activity and reliability counts.",
    inputSchema: z.strictObject(list.fields),
    outputSchema: toolEnvelopeWithDataSchema(z.array(appSummarySchema)),
    annotations: readOnlyToolAnnotations,
    _meta: readOnlyOAuthMetadata,
  }, query =>
    handleTool(context, async () => ok(normalizeApps(await context.client.getJson(list.route, {}, query)), undefined, [{
      code: "daily_summary", message: "total_devices counts devices active in the last 30 days. Use count_devices for all recorded devices and get_app_summary for daily metrics.",
    }])),
  );

  server.registerTool("get_app", {
    title: "Get Bugfender App",
    description: "Returns configuration and summary details for one Bugfender app without returning its app key.",
    inputSchema: z.strictObject(detail.fields),
    outputSchema: toolEnvelopeSchema,
    annotations: readOnlyToolAnnotations,
    _meta: readOnlyOAuthMetadata,
  }, ({ app_id, ...query }) =>
    handleTool(context, async () => ok(publicAppDetails(await context.client.getJson(detail.route, { id: app_id }, query)))),
  );

  server.registerTool("list_app_versions", {
    title: "List App Versions",
    description: "Lists recorded versions for a Bugfender app for use in version-based investigation filters.",
    inputSchema: versionInput,
    outputSchema: toolEnvelopeSchema,
    annotations: readOnlyToolAnnotations,
    _meta: readOnlyOAuthMetadata,
  }, args => handleTool(context, () => versionPage(context, args)),
  );

  server.registerTool(
    "get_sdk_snippet",
    {
      title: "Get Bugfender SDK Snippet",
      description: "Generates a client-side Bugfender SDK setup snippet, including the selected app's SDK key, for a supported platform.",
      inputSchema: z.strictObject({
        app_id: detail.fields.app_id,
        platform: z.enum(["ios", "android", "web", "flutter"]).describe("Target SDK platform."),
      }),
      outputSchema: toolEnvelopeSchema,
      annotations: readOnlyToolAnnotations,
      _meta: readOnlyOAuthMetadata,
    },
    ({ app_id, platform }) =>
      handleTool(context, async () => {
        const app = await context.client.getJson(detail.route, { id: app_id }, {});
        return ok({ platform, snippet: sdkSnippet(platform, app.key) });
      }),
  );

  server.registerTool(
    "get_app_summary",
    {
      title: "Get Daily App Summary",
      description: "Returns the app's daily summary in UTC. Counts can differ from issue groups selected by last update.",
      inputSchema: z.strictObject({
        app_id: daily.fields.app_id,
        date_range_start: z.union([z.iso.date(), z.iso.datetime({ offset: true })]).optional()
          .describe("UTC day to summarize as YYYY-MM-DD or an ISO 8601 timestamp. Defaults to yesterday."),
      }),
      outputSchema: toolEnvelopeWithDataSchema(dailyAppSummarySchema),
      annotations: readOnlyToolAnnotations,
      _meta: readOnlyOAuthMetadata,
    },
    ({ app_id, date_range_start }) =>
      handleTool(context, async () => {
        const time = date_range_start === undefined ? Date.now() - 86_400_000 : Date.parse(date_range_start);
        const date = new Date(time).toISOString().slice(0, 10);
        return ok(normalizeAppSummary(await context.client.getJson(daily.route, { id: app_id }, { date })));
      }),
  );
}
