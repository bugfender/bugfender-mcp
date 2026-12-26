import { operation } from "../api/operation.js";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { bodyOffset, dailyWarnings, issueDetails, issueSummaries } from "../domain/issue-results.js";
import { issueStatistics, issueTypes } from "./issues.js";
import { MAX_PAGE_SIZE } from "../constants.js";
import { handleTool, ok } from "../envelope.js";
import type { ServerContext } from "../server-context.js";
import { readOnlyOAuthMetadata, readOnlyToolAnnotations, toolEnvelopeSchema } from "../tool-metadata.js";
import { normalizeEndDate, normalizeStartDate } from "../utils/date.js";

const summary = operation("/api/app/{app_id}/issues-aggregation/summary");
const stats = operation("/api/app/{app_id}/issues-aggregation/stats");
const deviceStats = operation("/api/app/{app_id}/issues-aggregation/device-stats");
const affected = operation("/api/app/{app_id}/issues-aggregation/{hash}/devices");

export function registerCrashTools(server: McpServer, context: ServerContext): void {
  server.registerTool(
    "get_crashes",
    {
      title: "List Crash Groups",
      description: "Lists crash groups for an app and date range. Use list_issues when status filtering is required.",
      inputSchema: z.strictObject({
        app_id: summary.fields.app_id,
        limit: summary.fields.page_size.refine(n => n === undefined || n > 0, "Must be positive").default(20),
        date_range_start: summary.fields.date_range_start,
        date_range_end: summary.fields.date_range_end.optional(),
      }),
      outputSchema: toolEnvelopeSchema,
      annotations: readOnlyToolAnnotations,
      _meta: readOnlyOAuthMetadata,
    },
    ({ app_id, limit = 20, date_range_start, date_range_end }) =>
      handleTool(context, async () => {
        const result = await context.client.getJson(summary.route, { app_id }, {
          issue_type: issueTypes.value("crash"),
          date_range_start: normalizeStartDate(date_range_start),
          date_range_end: normalizeEndDate(date_range_end),
          page_size: typeof limit === "number" ? Math.min(limit, MAX_PAGE_SIZE) : MAX_PAGE_SIZE,
        });
        const crashes = (result.data ?? []).map((crash) => {
          if (typeof crash.body === "string" && crash.body.length > 300) {
            return { ...crash, body: crash.body.slice(0, 300) + "… (truncated, use get_crash_details for full stack trace)" };
          }
          return crash;
        });
        const warnings = dailyWarnings(normalizeStartDate(date_range_start), normalizeEndDate(date_range_end));
        return ok(issueSummaries(crashes.slice(0, limit)), undefined, warnings.length ? warnings : undefined);
      }),
  );

  server.registerTool(
    "get_crash_stats",
    {
      title: "Get Crash Statistics",
      description: "Returns daily crash totals for groups selected by last update. Use whole UTC days for complete totals.",
      inputSchema: z.strictObject({
        app_id: stats.fields.app_id,
        date_range_start: stats.fields.date_range_start,
        date_range_end: stats.fields.date_range_end.optional(),
        title: stats.fields.title.describe("Plain text to search for in crash titles."),
        hash: stats.fields.hash,
      }),
      outputSchema: toolEnvelopeSchema,
      annotations: readOnlyToolAnnotations,
      _meta: readOnlyOAuthMetadata,
    },
    ({ app_id, date_range_start, date_range_end, title, hash }) =>
      handleTool(context, () => issueStatistics(context, app_id, {
        type: "crash", query: title, hash, date_range_start,
        date_range_end: date_range_end ?? new Date().toISOString(),
      }, false)),
  );

  server.registerTool(
    "get_crash_device_stats",
    {
      title: "Get Crash Device Statistics",
      description: "Returns daily distinct device counts for crash groups selected by last update. Use get_crash_details for model and OS breakdowns.",
      inputSchema: z.strictObject({
        app_id: deviceStats.fields.app_id,
        date_range_start: deviceStats.fields.date_range_start,
        date_range_end: deviceStats.fields.date_range_end.optional(),
        title: deviceStats.fields.title.describe("Plain text to search for in crash titles."),
        hash: deviceStats.fields.hash,
      }),
      outputSchema: toolEnvelopeSchema,
      annotations: readOnlyToolAnnotations,
      _meta: readOnlyOAuthMetadata,
    },
    ({ app_id, date_range_start, date_range_end, title, hash }) =>
      handleTool(context, () => issueStatistics(context, app_id, {
        type: "crash", query: title, hash, date_range_start,
        date_range_end: date_range_end ?? new Date().toISOString(),
      }, true)),
  );

  server.registerTool("get_crash_details", {
    title: "Get Crash Details",
    description: "Returns full details and affected-device samples for a specific crash group.",
    inputSchema: z.strictObject({
      app_id: affected.fields.app_id,
      hash: affected.fields.hash,
      date_range_start: affected.fields.date_range_start,
      date_range_end: affected.fields.date_range_end,
      body_offset: bodyOffset,
      device_page_size: affected.fields.page_size.refine(n => n === undefined || n > 0, "Must be positive").default(25),
      device_page: affected.fields.page.refine(n => n === undefined || n > 0, "Must be positive").default(1),
    }),
    outputSchema: toolEnvelopeSchema,
    annotations: readOnlyToolAnnotations,
    _meta: readOnlyOAuthMetadata,
  }, ({ app_id, hash, body_offset, date_range_start, date_range_end, device_page_size = 25, device_page = 1 }) =>
    handleTool(context, async () => {
      const range = { date_range_start: normalizeStartDate(date_range_start), date_range_end: normalizeEndDate(date_range_end) };
      const [details, devices] = await Promise.all([
        context.client.getJson("/api/app/{app_id}/issues-aggregation/{hash}", { app_id, hash }, range),
        context.client.getJson(affected.route, { app_id, hash }, {
          ...range, page_size: Math.min(device_page_size, 100),
          page: device_page,
        }),
      ]);
      return issueDetails(details, body_offset, devices, dailyWarnings(range.date_range_start, range.date_range_end));
    }),
  );
}
