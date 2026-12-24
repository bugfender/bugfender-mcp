import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { operation } from "../api/operation.js";
import { handleTool, ok } from "../envelope.js";
import type { ServerContext } from "../server-context.js";
import { readOnlyOAuthMetadata, readOnlyToolAnnotations, toolEnvelopeSchema } from "../tool-metadata.js";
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

const aggregateInput = z.strictObject({
  ...aggregates.fields,
  cursor: aggregates.fields.cursor.refine(n => n === undefined || n >= 0).describe("Row offset from next_cursor."),
  device_udid: details.fields.device_udid, app_version: details.fields.app_version,
  os: details.fields.os, os_version: details.fields.os_version,
});

// The aggregate endpoint silently ignores device dimensions. Its cursor is a row
// offset, so a bounded slice can be resumed even if every candidate was excluded.
const candidateLimit = 8;
async function networkPage(context: ServerContext, args: z.infer<typeof aggregateInput>) {
  const { app_id: id, date_range_start, date_range_end, device_udid, app_version, os, os_version, ...filters } = args;
  const dates = {
    date_range_start: normalizeStartDate(date_range_start),
    date_range_end: normalizeEndDate(date_range_end),
  };
  const dimensions = { device_udid, app_version, os, os_version };
  const filtered = Object.values(dimensions).some(Boolean);
  if (/(?:^|\s)[!-]?(?:device_udid|device_model|app_version|os|os_version)\s*:/i.test(filters.query ?? "")) {
    throw new Error("Invalid network query: use the individual device filters or get_network_details.");
  }
  if (filtered && (filters.query || filters.order || filters.avg_duration_ms || filters.status_2xx_pct ||
    filters.status_3xx_pct || filters.status_4xx_pct || filters.status_5xx_pct)) {
    throw new Error("Invalid network filter combination: device filters support method, endpoint, domain_search and dates only.");
  }
  const page = await context.client.getJson(aggregates.route, { id }, { ...filters, ...dates });
  if (!filtered) return ok(page);

  const candidates = (page.rows ?? []).slice(0, candidateLimit);
  const rows = [];
  let outsideRetention = page.out_of_retention_period;
  for (let i = 0; i < candidates.length; i += 2) {
    const matches = await Promise.all(candidates.slice(i, i + 2).map(async ({ domain, endpoint, method }) => {
      const result = await context.client.getJson(details.route, { id }, {
        domain, endpoint, method, ...dates, ...dimensions, sample_page_size: 1,
      });
      outsideRetention ||= result.out_of_retention_period;
      const buckets = result.metrics_over_time ?? [];
      const total = result.total_from_metrics ?? buckets.reduce((sum, bucket) => sum + bucket.total, 0);
      if (result.chart_unavailable || result.chart_range_expanded || !Number.isSafeInteger(total) || total < 0 ||
          (!total && result.total_samples > 0) || (!result.metrics_over_time && result.total_from_metrics == null && result.total_samples !== 0)) {
        throw new Error("Invalid network metrics for this range. Use get_network_details to inspect samples and chart availability.");
      }
      // Unfiltered percentages, averages and percentiles cannot be carried over.
      return total > 0 ? { domain, endpoint, method, total } : undefined;
    }));
    for (const match of matches) if (match) rows.push(match);
  }
  const next_cursor = page.rows?.length > candidateLimit
    ? (filters.cursor ?? 0) + candidateLimit : page.next_cursor;
  return ok({ rows, next_cursor, out_of_retention_period: outsideRetention }, undefined, [{
    code: "filtered_counts",
    message: "Device filters return request counts only. Follow next_cursor even on empty pages. Use get_network_details for per-interval metrics.",
  }]);
}

export function registerNetworkTools(server: McpServer, context: ServerContext): void {
  server.registerTool(
    "get_network_aggregates",
    {
      title: "Get Network Request Aggregates",
      description: "Returns network performance and failures. Device filters return counts only. Continue with next_cursor even on empty pages.",
      inputSchema: aggregateInput,
      outputSchema: toolEnvelopeSchema,
      annotations: readOnlyToolAnnotations,
      _meta: readOnlyOAuthMetadata,
    },
    args => handleTool(context, () => networkPage(context, args)),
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
