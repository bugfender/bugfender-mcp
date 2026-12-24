import { bodyOffset, dailyWarnings, devicePage, issueDetails, issueSummaries, recountEvents } from "../domain/issue-results.js";
import { searchToken } from "../utils/http.js";
import { namedIssueEnum, operation } from "../api/operation.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { handleTool, ok } from "../envelope.js";
import { MCP_ISSUES_WRITE_SCOPE, oauthSecurityMetadata } from "../oauth.js";
import type { ServerContext } from "../server-context.js";
import { readOnlyOAuthMetadata, readOnlyToolAnnotations, toolEnvelopeSchema } from "../tool-metadata.js";
import { normalizeEndDate, normalizeStartDate } from "../utils/date.js";
import { clampPageSize } from "../utils/pagination.js";

const summary = operation("/api/app/{app_id}/issues-aggregation/summary");
const stats = operation("/api/app/{app_id}/issues-aggregation/stats");
const deviceStats = operation("/api/app/{app_id}/issues-aggregation/device-stats");
const detail = operation("/api/app/{app_id}/issues-aggregation/{hash}");
const affected = operation("/api/app/{app_id}/issues-aggregation/{hash}/devices");
const mutation = operation("/api/app/{app_id}/issues-aggregation/{hash}", "put");

export const issueTypes = namedIssueEnum("schema.IssueType");
const statuses = namedIssueEnum("schema.IssueStatus");
const versionWarning = {
  code: "group_version", message: "Version selection can include counts from other versions of the same group.",
};
const { hash: issue_id, ...detailFields } = detail.fields;

function groupFields<T extends typeof summary.fields | typeof stats.fields | typeof deviceStats.fields>(fields: T) {
  const { issue_type, status, title, body, query: _query, app_version, ...rest } = fields;
  return { ...rest, type: issueTypes.input.optional().describe("Filter by issue group type."),
    issue_status: statuses.input.optional().describe("Filter by issue status."),
    query: title.describe("Plain text to search for in issue titles."),
    content: body.describe("Plain text to search for in the issue body."),
    version: z.number().int().optional().describe("App version ID, sent as a backend version filter."),
  };
}

type IssueFilters = {
  type?: string;
  issue_status?: string;
  query?: string;
  content?: string;
  version?: number;
};

function issueFilters<T extends IssueFilters>({ type, issue_status, query, content, version, ...wire }: T) {
  return { ...wire, issue_type: type === undefined ? undefined : issueTypes.value(type),
    status: issue_status === undefined ? undefined : statuses.value(issue_status),
    title: query, body: content, app_version: version?.toString() };
}

function listIssuesQuery(args: IssueFilters & {
  date_range_start?: string; date_range_end?: string; page_size?: number; page?: number; order?: string;
}) {
  return {
    ...issueFilters(args),
    date_range_start: normalizeStartDate(args.date_range_start),
    date_range_end: normalizeEndDate(args.date_range_end),
    page_size: clampPageSize(args.page_size),
    page: args.page,
  };
}

function issueStatsQuery(args: IssueFilters & {
  date_range_start: string; date_range_end: string; hash?: string;
}) {
  const start = normalizeStartDate(args.date_range_start);
  const end = normalizeEndDate(args.date_range_end);
  if (!start || !end) throw new Error("Issue statistics require both start and end dates");
  return { ...issueFilters(args), date_range_start: start, date_range_end: end, hash: args.hash };
}

// Mirror the aggregation API's ParseQueryString. Only unquoted, unescaped spaces separate terms.
function aggregationTerms(value: string) {
  const terms: string[] = [];
  let term = "", quoted = false, escaped = false;
  for (const char of value) {
    if (escaped) {
      term += char;
      escaped = false;
    } else if (char === "\\") {
      escaped = true;
    } else if (char === '"') {
      quoted = !quoted;
    } else if (char === " " && !quoted) {
      if (term) terms.push(term);
      term = "";
    } else {
      term += char;
    }
  }
  if (term) terms.push(term);
  return terms;
}

function eventSearch({ type, query, content }: IssueFilters) {
  const tokens = (field: string, value?: string) => {
    if (!value) return [];
    if (type === "feedback") return [searchToken(field, value)];
    return aggregationTerms(value).map(term => {
      // The event API decodes operators and lists even inside quotes. Force phrase matching for literal terms.
      const literal = /^[*<>=]|\*$|^\[.*\]$/s.test(term) ? "=" + term : term;
      return searchToken(field, literal);
    });
  };
  return [...tokens("title", query), ...tokens("content", content)].join(" ");
}

type StatsArgs = Parameters<typeof issueStatsQuery>[0];

export async function issueStatistics(context: ServerContext, app_id: string, args: StatsArgs, devices: boolean) {
  const query = issueStatsQuery(args);
  const start = Date.parse(query.date_range_start);
  const end = Date.parse(query.date_range_end);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) throw new Error("Invalid issue date range.");
  const warnings = dailyWarnings(query.date_range_start, query.date_range_end);
  const feedback = args.type === "feedback";
  if (feedback && args.hash) throw new Error("Invalid feedback filter: individual feedback has no group hash.");

  const result = feedback ? { dates: [] as string[], values: [] as number[], out_of_retention_period: false }
    : await context.client.getJson(devices ? deviceStats.route : stats.route, { app_id }, query);
  if (args.hash && args.version !== undefined) warnings.push(versionWarning);
  if (!feedback && (args.hash || (!warnings.length && args.version === undefined))) {
    return ok(result, undefined, warnings.length ? warnings : undefined);
  }

  const types = feedback ? ["user feedback" as const] : (["issue", "crash"] as const).filter(t => !args.type || t === args.type);
  return recountEvents(context.client, app_id, result, devices, start, end, types, {
    query: eventSearch(args), version: args.version, issue_status: args.issue_status,
  });
}

async function issuePage(context: ServerContext, app_id: string, args: Parameters<typeof listIssuesQuery>[0]) {
  const query = listIssuesQuery(args);
  if (args.type === "feedback") {
    const result = await context.client.getIssueEvents(app_id, {
      type: "user feedback", page: args.page ?? 1, page_size: query.page_size,
      date_range_start: query.date_range_start, date_range_end: query.date_range_end,
      version: args.version, issue_status: args.issue_status, order: args.order,
      query: eventSearch(args),
    });
    return ok(issueSummaries(result.issues), {
      current_page: result.page_index, page_size: result.page_size, total_pages: result.total_pages,
      total_items: result.item_count, item_count_is_accurate: result.item_count_is_accurate,
      has_next_page: result.page_index < result.total_pages, has_prev_page: result.page_index > 1,
      out_of_retention_period: result.out_of_retention_period,
    });
  }
  const warnings = dailyWarnings(query.date_range_start, query.date_range_end);
  if (args.version !== undefined) warnings.push(versionWarning);
  const result = await context.client.getJson(summary.route, { app_id }, query);
  return ok(issueSummaries(result.data ?? []), {
    out_of_retention_period: result.out_of_retention_period,
    current_page: result.pagination?.current_page,
    page_size: result.pagination?.page_size,
    total_pages: result.pagination?.total_pages,
    total_items: result.pagination?.total_items,
    has_next_page: result.pagination?.has_next_page,
    has_prev_page: result.pagination?.has_prev_page,
  }, warnings.length ? warnings : undefined);
}

export function registerIssueTools(server: McpServer, context: ServerContext): void {
  server.registerTool(
    "list_issues",
    {
      title: "List Issue Groups",
      description: "Lists issue and crash groups or individual feedback entries for an app with status, date, content, and version filters.",
      inputSchema: z.strictObject({
        ...groupFields(summary.fields),
        page_size: summary.fields.page_size.refine(n => n === undefined || n > 0, "Must be positive"),
        page: summary.fields.page.refine(n => n === undefined || n > 0, "Must be positive"),
      }),
      outputSchema: toolEnvelopeSchema,
      annotations: readOnlyToolAnnotations,
      _meta: readOnlyOAuthMetadata,
    },
    ({ app_id, ...args }) => handleTool(context, () => issuePage(context, app_id, args)),
  );

  server.registerTool(
    "get_issue",
    {
      title: "Get Issue Details",
      description: "Returns full details for one issue group within an optional date range.",
      inputSchema: z.strictObject({ ...detailFields, issue_id, body_offset: bodyOffset }),
      outputSchema: toolEnvelopeSchema,
      annotations: readOnlyToolAnnotations,
      _meta: readOnlyOAuthMetadata,
    },
    ({ app_id, issue_id, date_range_start, date_range_end, body_offset }) =>
      handleTool(context, async () => {
        const start = normalizeStartDate(date_range_start);
        const end = normalizeEndDate(date_range_end);
        const result = await context.client.getJson(detail.route, { app_id, hash: issue_id }, {
          date_range_start: start, date_range_end: end,
        });
        return issueDetails(result, body_offset, undefined, dailyWarnings(start, end));
      }),
  );

  server.registerTool(
    "update_issue_status",
    {
      title: "Update Issue Status",
      description: "Changes an issue group's status to new, open, in progress, resolved, closed, muted, or invalid.",
      inputSchema: z.strictObject({
        app_id: mutation.fields.app_id,
        issue_id: mutation.fields.hash,
        status: statuses.input.describe("New issue status."),
      }),
      outputSchema: toolEnvelopeSchema,
      annotations: {
        readOnlyHint: false,
        openWorldHint: true,
        destructiveHint: true,
        idempotentHint: true,
      },
      _meta: oauthSecurityMetadata([MCP_ISSUES_WRITE_SCOPE]),
    },
    ({ app_id, issue_id, status }) =>
      handleTool(context, async () => {
        await context.client.updateIssueStatus({ app_id, hash: issue_id }, {
          status: statuses.value(status),
        });
        return ok({ app_id, issue_id, status: status.trim().toLowerCase() });
      }, [MCP_ISSUES_WRITE_SCOPE]),
  );

  server.registerTool(
    "get_feedback",
    {
      title: "List User Feedback",
      description: "Lists individual user feedback entries for an app and optional date range.",
      inputSchema: z.strictObject({
        app_id: summary.fields.app_id,
        date_range_start: summary.fields.date_range_start,
        date_range_end: summary.fields.date_range_end,
        page_size: summary.fields.page_size.refine(n => n === undefined || n > 0, "Must be positive"),
        page: summary.fields.page.refine(n => n === undefined || n > 0, "Must be positive"),
      }),
      outputSchema: toolEnvelopeSchema,
      annotations: readOnlyToolAnnotations,
      _meta: readOnlyOAuthMetadata,
    },
    ({ app_id, ...args }) => handleTool(context, () => issuePage(context, app_id, { ...args, type: "feedback" })),
  );

  server.registerTool(
    "get_issue_stats",
    {
      title: "Get Issue Statistics",
      description: "Returns aggregate statistics for issue groups matching the supplied filters.",
      inputSchema: z.strictObject({
        ...groupFields(stats.fields),
      }),
      outputSchema: toolEnvelopeSchema,
      annotations: readOnlyToolAnnotations,
      _meta: readOnlyOAuthMetadata,
    },
    ({ app_id, ...args }) =>
      handleTool(context, () => issueStatistics(context, app_id, args, false)),
  );

  server.registerTool(
    "get_issue_device_stats",
    {
      title: "Get Issue Device Statistics",
      description: "Returns daily distinct device counts. Use get_issue for model and OS breakdowns.",
      inputSchema: z.strictObject({
        ...groupFields(deviceStats.fields),
      }),
      outputSchema: toolEnvelopeSchema,
      annotations: readOnlyToolAnnotations,
      _meta: readOnlyOAuthMetadata,
    },
    ({ app_id, ...args }) =>
      handleTool(context, () => issueStatistics(context, app_id, args, true)),
  );

  server.registerTool(
    "get_issue_devices",
    {
      title: "List Devices Affected by an Issue",
      description: "Lists devices affected by one issue group with date, device, OS, version, sorting, and pagination filters.",
      inputSchema: z.strictObject({
        ...affected.fields,
        page_size: affected.fields.page_size.refine(n => n === undefined || n > 0, "Must be positive"),
        page: affected.fields.page.refine(n => n === undefined || n > 0, "Must be positive"),
      }),
      outputSchema: toolEnvelopeSchema,
      annotations: readOnlyToolAnnotations,
      _meta: readOnlyOAuthMetadata,
    },
    ({ app_id, hash, date_range_start, date_range_end, ...filters }) =>
      handleTool(context, () => devicePage(context.client, { app_id, hash }, {
        ...filters, date_range_start: normalizeStartDate(date_range_start),
        date_range_end: normalizeEndDate(date_range_end),
      })),
  );
}
