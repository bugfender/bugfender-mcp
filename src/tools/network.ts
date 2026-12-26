import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { operation } from "../api/operation.js";
import { handleTool, ok } from "../envelope.js";
import type { ServerContext } from "../server-context.js";
import { readOnlyOAuthMetadata, readOnlyToolAnnotations, toolEnvelopeSchema } from "../tool-metadata.js";
import type { Warning } from "../types.js";
import { normalizeStartDate } from "../utils/date.js";

const aggregates = operation("/api/app/{id}/network/aggregates");
const details = operation("/api/app/{id}/network/details");
const networkDate = z.union([z.iso.date(), z.iso.datetime({ offset: true })]).optional();
const networkDates = {
  date_range_start: networkDate.describe("Inclusive start as a UTC date or RFC3339 timestamp."),
  date_range_end: networkDate.describe("Inclusive UTC calendar date or exclusive RFC3339 timestamp."),
};

function networkRange(start?: string, end?: string) {
  const day = 86_400_000;
  const now = Date.now();
  const until = end ? Date.parse(end) : now;
  const date_range_start = normalizeStartDate(start) ??
    new Date((Math.floor(Math.min(now, until) / day) - 30) * day).toISOString();
  // The network API excludes the upper bound. Include the last second of date-only inputs.
  const date_range_end = end?.length === 10
    ? new Date(until + day).toISOString() : end ?? new Date(now).toISOString();
  if (!(Date.parse(date_range_start) < Date.parse(date_range_end))) {
    throw new Error("Invalid network date range. Start must precede the exclusive end.");
  }
  return { date_range_start, date_range_end };
}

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
  ...networkDates,
  cursor: aggregates.fields.cursor.refine(n => n === undefined || n >= 0).describe("Row offset from next_cursor."),
  device_udid: details.fields.device_udid, app_version: details.fields.app_version,
  os: details.fields.os, os_version: details.fields.os_version,
});

// The aggregate endpoint silently ignores device dimensions. Its cursor is a row
// offset, so a bounded slice can be resumed even if every candidate was excluded.
const candidateLimit = 8;
async function networkPage(context: ServerContext, args: z.infer<typeof aggregateInput>) {
  const { app_id: id, date_range_start, date_range_end, device_udid, app_version, os, os_version, ...filters } = args;
  const dates = networkRange(date_range_start, date_range_end);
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
      description: "Returns network performance and failures. Defaults to the last 30 days in UTC. Device filters return counts only. Continue with next_cursor even on empty pages.",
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
      description: "Returns metrics and request samples for a domain and endpoint. Defaults to the last 30 days in UTC. Device model filters apply only to samples.",
      inputSchema: z.strictObject({ ...details.fields, ...networkDates,
        sample_page: details.fields.sample_page.refine(n => n === undefined || n > 0),
        sample_page_size: details.fields.sample_page_size.refine(n => n === undefined || n > 0),
      }),
      outputSchema: toolEnvelopeSchema,
      annotations: readOnlyToolAnnotations,
      _meta: readOnlyOAuthMetadata,
    },
    ({ app_id, date_range_start, date_range_end, sample_page_size, ...filters }) =>
      handleTool(context, async () => {
        const result = await context.client.getJson(details.route, { id: app_id }, {
          ...filters, ...networkRange(date_range_start, date_range_end),
          sample_page_size: clampSamplePageSize(sample_page_size),
        });
        const warnings: Warning[] = [];
        if (filters.device_model || /(?:^|\s)[!-]?device_model\s*:/i.test(filters.query ?? "")) {
          warnings.push({ code: "samples_only", message: "Device model filters apply to samples only. Chart metrics cover all models." });
        }
        if (result.chart_unavailable) {
          warnings.push({ code: "chart_unavailable", message: "Chart metrics are unavailable. Sample counts cannot replace request totals." });
        } else if (result.chart_range_expanded) {
          warnings.push({ code: "chart_range_expanded", message: "The chart includes complete rollup intervals outside the requested range." });
        }
        if (result.metrics_over_time?.some(b => b.total > 0 && (b.p95Ms == null || b.p99Ms == null))) {
          warnings.push({ code: "missing_percentiles", message: "Some intervals lack latency percentiles. Treat missing p95 or p99 values as unknown." });
        }
        return ok(result, undefined, warnings.length ? warnings : undefined);
      }),
  );
}
