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
  date_range_start?: string; date_range_end?: string; page_size?: number; page?: number;
}) {
  return {
    ...issueFilters(args),
    date_range_start: normalizeStartDate(args.date_range_start),
    date_range_end: normalizeEndDate(args.date_range_end),
    page_size: clampPageSize(args.page_size),
    page: args.page,
  };
}

export function issueStatsQuery(args: IssueFilters & {
  date_range_start: string; date_range_end: string; hash?: string;
}) {
  const start = normalizeStartDate(args.date_range_start);
  const end = normalizeEndDate(args.date_range_end);
  if (!start || !end) throw new Error("Issue statistics require both start and end dates");
  return { ...issueFilters(args), date_range_start: start, date_range_end: end, hash: args.hash };
}

async function issuePage(context: ServerContext, app_id: string, args: Parameters<typeof listIssuesQuery>[0]) {
  const result = await context.client.getJson(summary.route, { app_id }, listIssuesQuery(args));
  return ok(result.data ?? [], {
    out_of_retention_period: result.out_of_retention_period,
    current_page: result.pagination?.current_page,
    page_size: result.pagination?.page_size,
    total_pages: result.pagination?.total_pages,
    total_items: result.pagination?.total_items,
    has_next_page: result.pagination?.has_next_page,
    has_prev_page: result.pagination?.has_prev_page,
  });
}

export function registerIssueTools(server: McpServer, context: ServerContext): void {
  server.registerTool(
    "list_issues",
    {
      title: "List Issue Groups",
      description: "Lists issue, crash, or feedback groups for an app with status, date, content, and version filters.",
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
      inputSchema: z.strictObject({ ...detailFields, issue_id }),
      outputSchema: toolEnvelopeSchema,
      annotations: readOnlyToolAnnotations,
      _meta: readOnlyOAuthMetadata,
    },
    ({ app_id, issue_id, date_range_start, date_range_end, ...query }) =>
      handleTool(context, async () =>
        ok(
          await context.client.getJson(detail.route, { app_id, hash: issue_id }, {
            ...query, date_range_start: normalizeStartDate(date_range_start),
            date_range_end: normalizeEndDate(date_range_end),
          }),
        ),
      ),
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
      description: "Lists user-feedback issue groups for an app and optional date range.",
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
      handleTool(context, async () => {
        return ok(await context.client.getJson(stats.route, { app_id }, issueStatsQuery(args)));
      }),
  );

  server.registerTool(
    "get_issue_device_stats",
    {
      title: "Get Issue Device Statistics",
      description: "Returns device-model and operating-system statistics for matching issue groups.",
      inputSchema: z.strictObject({
        ...groupFields(deviceStats.fields),
      }),
      outputSchema: toolEnvelopeSchema,
      annotations: readOnlyToolAnnotations,
      _meta: readOnlyOAuthMetadata,
    },
    ({ app_id, ...args }) =>
      handleTool(context, async () => {
        return ok(await context.client.getJson(deviceStats.route, { app_id }, issueStatsQuery(args)));
      }),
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
    ({ app_id, hash, date_range_start, date_range_end, page_size, ...filters }) =>
      handleTool(context, async () =>
        ok(
          await context.client.getJson(affected.route, { app_id, hash }, {
            ...filters,
            date_range_start: normalizeStartDate(date_range_start),
            date_range_end: normalizeEndDate(date_range_end),
            page_size: clampPageSize(page_size),
          }),
        ),
      ),
  );
}
