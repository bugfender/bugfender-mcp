import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { operation } from "../api/operation.js";
import { handleTool, ok } from "../envelope.js";
import { BugfenderApiError } from "../errors.js";
import type { ServerContext } from "../server-context.js";
import { readOnlyOAuthMetadata, readOnlyToolAnnotations, toolEnvelopeSchema } from "../tool-metadata.js";
import { normalizeEndDate, normalizeStartDate } from "../utils/date.js";
import { clampPageSize } from "../utils/pagination.js";

const DEFAULT_LOG_PAGE_SIZE = 25;
const MAX_LOG_PAGE_SIZE = 100;

const logs = operation("/api/app/{id}/logs/paginated");
const count = operation("/api/app/{id}/logs/count");
const countDevices = operation("/api/app/{id}/logs/count-devices");

// MCP additionally accepts plain dates and converts them to UTC day boundaries.
const day = z.iso.date();
const dates = {
  date_range_start: logs.fields.date_range_start.or(day).describe("Inclusive start, as an RFC3339 timestamp or UTC date."),
  date_range_end: logs.fields.date_range_end.or(day).describe("Inclusive end, as an RFC3339 timestamp or UTC date."),
};
export function registerLogTools(
  server: McpServer,
  context: ServerContext,
): void {
  server.registerTool("search_logs", {
    title: "Search Bugfender Logs",
    description: "Searches an app's remote logs by text, device, time, severity, tags, or app version.",
    inputSchema: z.strictObject({
      ...logs.fields,
      ...dates,
      include_context: logs.fields.include_context.describe(
        "Include surrounding pages in the same data array. When present, pagination.anchor_index is the zero-based index where the requested page starts.",
      ),
    }),
    outputSchema: toolEnvelopeSchema,
    annotations: readOnlyToolAnnotations,
    _meta: readOnlyOAuthMetadata,
  }, (args) =>
    handleTool(context, async () => {
      const {
        app_id,
        date_range_start,
        date_range_end,
        page_size,
        include_last,
        ...filters
      } = args;
      const query = {
        ...filters,
        page_size: Math.min(clampPageSize(page_size ?? DEFAULT_LOG_PAGE_SIZE), MAX_LOG_PAGE_SIZE),
        date_range_start: normalizeStartDate(date_range_start),
        date_range_end: normalizeEndDate(date_range_end),
      };
      const result = await context.client.getJson(logs.route, { id: app_id }, { ...query, include_last })
        .catch((error: unknown) => {
          if (include_last === undefined || !(error instanceof BugfenderApiError) || error.status !== 400) throw error;
          return context.client.getJson(logs.route, { id: app_id }, query);
        });

      return ok(result.data ?? result, {
        previous: result.previous,
        next: result.next,
        last: include_last === false ? null : result.last,
        anchor_index: result.anchor_index,
        search_results: result.search_results,
      });
    }),
  );

  server.registerTool(
    "count_logs",
    {
      title: "Count Bugfender Logs",
      description: "Counts an app's logs matching text, device, time, severity, tags, or app-version filters.",
      // The count handler does not implement every filter declared by the shared log query DTO.
      inputSchema: z.strictObject({
        app_id: count.fields.app_id,
        text: count.fields.text.describe("Text to search for in log messages."),
        device_udid: count.fields.device_udid,
        ...dates,
        level: count.fields.level.describe("Minimum log severity. From most to least severe, the levels are Fatal (5), Error (2), Warning (1), Info (4), Debug (0), Trace (3)."),
        tags: count.fields.tags.describe("Log tags to filter by, such as ERROR or NETWORK."),
        app_version: count.fields.app_version.describe("App version ID returned by list_app_versions."),
      }),
      outputSchema: toolEnvelopeSchema,
      annotations: readOnlyToolAnnotations,
      _meta: readOnlyOAuthMetadata,
    },
    (args) =>
      handleTool(context, async () => {
        const { app_id, date_range_start, date_range_end, ...filters } = args;
        return ok(
          await context.client.getJson(count.route, { id: app_id }, {
            ...filters,
            date_range_start: normalizeStartDate(date_range_start),
            date_range_end: normalizeEndDate(date_range_end),
          }),
        );
      }),
  );

  server.registerTool(
    "count_devices_with_logs",
    {
      title: "Count Devices with Matching Logs",
      description: "Counts distinct devices whose logs contain text during an optional date range.",
      inputSchema: z.strictObject({
        app_id: countDevices.fields.app_id,
        text: countDevices.fields.text.nonoptional().describe("Text that must appear in a device's logs."),
        ...dates,
      }),
      outputSchema: toolEnvelopeSchema,
      annotations: readOnlyToolAnnotations,
      _meta: readOnlyOAuthMetadata,
    },
    (args) =>
      handleTool(context, async () => {
        const { app_id, date_range_start, date_range_end, ...filters } = args;
        return ok(
          await context.client.getJson(countDevices.route, { id: app_id }, {
            ...filters,
            date_range_start: normalizeStartDate(date_range_start),
            date_range_end: normalizeEndDate(date_range_end),
          }),
        );
      }),
  );
}
