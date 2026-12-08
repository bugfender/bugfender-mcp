import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { operation } from "../api/operation.js";
import { handleTool, ok } from "../envelope.js";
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
    inputSchema: z.strictObject({ ...logs.fields, ...dates }),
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
        ...filters
      } = args;
      const result = await context.client.getJson(logs.route, { id: app_id }, {
        ...filters,
        page_size: Math.min(clampPageSize(page_size ?? DEFAULT_LOG_PAGE_SIZE), MAX_LOG_PAGE_SIZE),
        date_range_start: normalizeStartDate(date_range_start),
        date_range_end: normalizeEndDate(date_range_end),
      });

      return ok(result.data ?? result, {
        previous: result.previous,
        next: result.next,
        last: result.last,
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
        app_id: count.fields.app_id, text: count.fields.text, device_udid: count.fields.device_udid,
        ...dates, level: count.fields.level, tags: count.fields.tags, app_version: count.fields.app_version,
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
      inputSchema: z.strictObject({ app_id: countDevices.fields.app_id, text: countDevices.fields.text.nonoptional(), ...dates }),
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
