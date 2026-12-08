import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { operation } from "../api/operation.js";
import { handleTool, ok } from "../envelope.js";
import type { ServerContext } from "../server-context.js";
import { readOnlyOAuthMetadata, readOnlyToolAnnotations, toolEnvelopeSchema } from "../tool-metadata.js";
import { searchToken } from "../utils/http.js";
import { normalizeEndDate, normalizeStartDate } from "../utils/date.js";

const aggregates = operation("/api/app/{id}/network/aggregates");
const details = operation("/api/app/{id}/network/details");

function clampSamplePageSize(value?: number): number | undefined {
  if (typeof value !== "number") {
    return undefined;
  }
  if (value <= 0) {
    return undefined;
  }
  return Math.min(value, 100);
}

export function registerNetworkTools(server: McpServer, context: ServerContext): void {
  server.registerTool(
    "get_network_aggregates",
    {
      title: "Get Network Request Aggregates",
      description: "Returns aggregated network request performance and failure data for a Bugfender app.",
      inputSchema: z.strictObject({
        ...aggregates.fields,
        device_udid: details.fields.device_udid, app_version: details.fields.app_version,
        os: details.fields.os, os_version: details.fields.os_version,
      }),
      outputSchema: toolEnvelopeSchema,
      annotations: readOnlyToolAnnotations,
      _meta: readOnlyOAuthMetadata,
    },
    ({ app_id, date_range_start, date_range_end, device_udid, app_version, os, os_version, query, ...filters }) =>
      handleTool(context, async () =>
        ok(
          await context.client.getJson(aggregates.route, { id: app_id }, {
            ...filters,
            query: [query, ...Object.entries({ device_udid, app_version, os, os_version }).flatMap(([k, v]) => v ? [searchToken(k, v)] : [])].filter(Boolean).join(" "),
            date_range_start: normalizeStartDate(date_range_start),
            date_range_end: normalizeEndDate(date_range_end),
          }),
        ),
      ),
  );

  server.registerTool(
    "get_network_details",
    {
      title: "Get Network Request Details",
      description: "Returns metrics and request samples for a domain and endpoint observed by a Bugfender app.",
      inputSchema: z.strictObject({ ...details.fields,
        sample_page: details.fields.sample_page.refine(n => n === undefined || n > 0),
        sample_page_size: details.fields.sample_page_size.refine(n => n === undefined || n > 0),
      }),
      outputSchema: toolEnvelopeSchema,
      annotations: readOnlyToolAnnotations,
      _meta: readOnlyOAuthMetadata,
    },
    ({ app_id, date_range_start, date_range_end, sample_page_size, ...filters }) =>
      handleTool(context, async () =>
        ok(
          await context.client.getJson(details.route, { id: app_id }, {
            ...filters,
            date_range_start: normalizeStartDate(date_range_start),
            date_range_end: normalizeEndDate(date_range_end),
            sample_page_size: clampSamplePageSize(sample_page_size),
          }),
        ),
      ),
  );
}
