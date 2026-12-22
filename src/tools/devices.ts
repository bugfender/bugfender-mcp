import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { operation } from "../api/operation.js";
import type { ApiResponse } from "../client.js";
import { handleTool, ok } from "../envelope.js";
import type { ServerContext } from "../server-context.js";
import { readOnlyOAuthMetadata, readOnlyToolAnnotations, toolEnvelopeSchema } from "../tool-metadata.js";
import { searchToken as token } from "../utils/http.js";
import { clampPageSize } from "../utils/pagination.js";
import { BugfenderApiError } from "../errors.js";

const listing = operation("/api/app/{id}/devices");
// Format and pagination are controlled by the tool. Everything else is a backend filter.
const { format: _format, next_cursor, page_size, order, ...backendFilters } = listing.fields;
const filters = {
  ...backendFilters,
  device_id: z.string().optional().describe("Unsupported by the device listing API; omit this filter."),
  name: z.string().optional().describe("Filter by device name. Use * as suffix wildcard (e.g. iPhone*)."),
  model: z.string().optional().describe("Filter by device model."),
  os_name: z.string().optional().describe("Filter by operating system name."),
  os_version: z.string().optional().describe("Filter by OS version string."),
  current_app_version: z.union([z.string(), z.number().int()]).optional().describe("Filter by app version ID returned by list_app_versions."),
  device_key_values: z.string().optional().describe("Filter by a custom key=value pair (e.g. tier=pro). Use query for compound filters."),
};
const search = {
  ...filters,
  order,
  page_size: page_size.refine(n => n === undefined || n > 0),
  next_cursor,
};
type DeviceInput = Omit<z.infer<z.ZodObject<typeof search>>, "app_id">;
type Version = ApiResponse<"/api/app/{id}">["versions"][number];

export async function deviceQuery(f: DeviceInput, lookupVersions: () => Promise<Version[]>) {
  if (f.device_id !== undefined) throw new Error("Invalid device_id filter: the device list API does not support UID or prefix searches.");
  const terms: string[] = [];
  for (const [key, value] of Object.entries({ name: f.name, model: f.model, os_name: f.os_name, os_version: f.os_version })) {
    if (value) terms.push(token(key, value));
  }
  if (f.device_key_values !== undefined) {
    const pair = /^([\w.-]+)=([^\s"\\=]+)$/.exec(f.device_key_values);
    if (!pair) throw new Error("Invalid device_key_values: use key=value or use query for compound or quoted values.");
    terms.push(token(`custom_${pair[1]}`, pair[2]));
  }
  if (f.query && (terms.length || f.current_app_version !== undefined)) {
    throw new Error("Invalid filter combination: use query or individual device search fields, not both.");
  }
  if (f.current_app_version !== undefined) {
    const id = String(f.current_app_version);
    const version = (await lookupVersions()).find(v => String(v.id) === id);
    if (!version || !version.version || !version.build) throw new Error("Invalid current_app_version: use a version ID with a version and build from list_app_versions, or use query.");
    terms.push(token("app_version", version.version), token("app_build", version.build));
  }
  const { name, model, os_name, os_version, device_id, current_app_version, device_key_values, ...wire } = f;
  return {
    ...wire,
    format: "json" as const,
    query: f.query || terms.join(" ") || undefined,
    enabled: f.enabled,
    order: f.order === "last_active" ? undefined : f.order,
    page_size: Math.min(clampPageSize(f.page_size), 100),
    next_cursor: f.next_cursor,
  };
}

export function registerDeviceTools(server: McpServer, context: ServerContext): void {
  async function devices(id: string, input: DeviceInput) {
    const query = await deviceQuery(input, async () => (await context.client.getJson("/api/app/{id}", { id }, {})).versions);
    try {
      return await context.client.getJson(listing.route, { id }, query);
    } catch (error) {
      if (!(error instanceof BugfenderApiError) || error.status !== 400 ||
          input.query || input.date_range_start || input.date_range_end || input.erased !== undefined ||
          !(query.query || query.order || query.enabled !== undefined)) throw error;
      const orders = { name_asc: "nameaz", name_desc: "nameza", last_active: "seen" } as const;
      return context.client.getLegacyDevices(id, {
        format: "json", page_size: query.page_size, next_cursor: query.next_cursor,
        order: input.order && orders[input.order],
        device_name: input.name, device_model: input.model,
        os_name: input.os_name, os_version: input.os_version,
        device_key_values: input.device_key_values, version: input.current_app_version,
        device_status: input.enabled === undefined ? undefined : Number(input.enabled),
      });
    }
  }
  server.registerTool("search_devices", {
    title: "Search App Devices",
    description: "Searches devices observed by a Bugfender app using device, platform, version, and custom-data filters.",
    inputSchema: z.strictObject(search),
    outputSchema: toolEnvelopeSchema,
    annotations: readOnlyToolAnnotations,
    _meta: readOnlyOAuthMetadata,
  }, ({ app_id, ...input }) => handleTool(context, async () => {
    const result = await devices(app_id, input);
    return ok(result.devices, { next_cursor: result.next_cursor });
  }));
  server.registerTool("count_devices", {
    title: "Count App Devices",
    description: "Counts devices observed by a Bugfender app that match the supplied filters.",
    inputSchema: z.strictObject(filters),
    outputSchema: toolEnvelopeSchema,
    annotations: readOnlyToolAnnotations,
    _meta: readOnlyOAuthMetadata,
  }, ({ app_id, ...input }) => handleTool(context, async () => {
    const result = await devices(app_id, { ...input, page_size: 1 });
    if (typeof result.total_count !== "number") throw new Error("Missing device count");
    return ok(result.total_count);
  }));
}
