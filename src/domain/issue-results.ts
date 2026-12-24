import { z } from "zod";
import type { ApiResponse, BugfenderClient, IssueEventQuery } from "../client.js";
import { MAX_PAGE_SIZE, MAX_TOOL_RESULT_BYTES } from "../constants.js";
import { ok } from "../envelope.js";
import type { paths } from "../api/backend.gen.js";
import type { Warning } from "../types.js";
import { clampPageSize } from "../utils/pagination.js";

type Details = ApiResponse<"/api/app/{app_id}/issues-aggregation/{hash}">;
type Devices = ApiResponse<"/api/app/{app_id}/issues-aggregation/{hash}/devices">;

export function dailyWarnings(start?: string, end?: string): Warning[] {
  const partialStart = start && Date.parse(start) % 86400000 !== 0;
  const partialEnd = end && Date.parse(end) % 86400000 < 86399000;
  return partialStart || partialEnd ? [{
    code: "daily_rollup",
    message: "Groups and affected devices use daily records selected by last update. A partial day can include earlier events or miss groups updated later. Do not treat these as exact window totals.",
  }] : [];
}

// 'key' is normally a credential. Only these three breakdowns contain public labels.
function breakdown(value: Details["os"]) {
  if (!Array.isArray(value?.key) || !value.key.every(label => typeof label === "string")) return value;
  return { labels: value.key, count: value.count, id: value.id };
}

export const bodyOffset = z.number().int().nonnegative().optional()
  .describe("Continue a long trace with pagination.next_body_offset from the previous call.");

// Map the shared cursor to each field independently, both when cutting a page
// and when resuming it. A code point above U+FFFF spans two UTF-16 units.
function bodyBoundary(text: string, offset: number) {
  if (offset >= text.length) return text.length;
  return (text.codePointAt(offset - 1) ?? 0) > 0xffff ? offset - 1 : offset;
}

export function issueDetails(raw: Details, offset = 0, devices?: Devices, warnings: Warning[] = []) {
  const details = { ...raw, os: breakdown(raw.os), device: breakdown(raw.device), app_version: breakdown(raw.app_version) };
  const body = raw.body ?? "";
  const sample = raw.sample_issue_body ?? "";
  const length = Math.max(body.length, sample.length);
  const bodyStart = bodyBoundary(body, offset);
  const sampleStart = bodyBoundary(sample, offset);
  if (Math.max(bodyStart, sampleStart) !== offset) throw new Error("Invalid body_offset. Use pagination.next_body_offset.");

  const data = () => devices ? { details, devices } : details;
  if (devices && Buffer.byteLength(JSON.stringify(devices)) > MAX_TOOL_RESULT_BYTES / 3) {
    devices = { ...devices, data: devices.data.map(({ user_data: _custom, ...device }) => device) };
    warnings.push({ code: "device_fields_omitted", message: "Custom device fields omitted. Request a smaller device page to include them." });
  }
  // Budget the escaped JSON, reserving room for pagination and warnings.
  const fits = (end: number) => {
    details.body = body.slice(bodyStart, bodyBoundary(body, end));
    details.sample_issue_body = sample.slice(sampleStart, bodyBoundary(sample, end));
    return Buffer.byteLength(JSON.stringify(data())) <= MAX_TOOL_RESULT_BYTES - 1024;
  };
  if (fits(length)) return ok(data(), undefined, warnings.length ? warnings : undefined);
  let low = offset, high = Math.min(length, offset + MAX_TOOL_RESULT_BYTES);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(mid)) low = mid;
    else high = mid - 1;
  }
  const next = Math.max(bodyBoundary(body, low), bodyBoundary(sample, low));
  if (next <= offset) throw new Error("Invalid page size for this issue. Request fewer devices or a narrower range.");
  fits(next);
  warnings.push({ code: "truncated", message: "Continue both body fields with body_offset set to pagination.next_body_offset." });
  return ok(data(), { next_body_offset: next }, warnings);
}

export function issueSummaries<T extends { title?: string; body?: string; body_summary?: string }>(rows: T[]) {
  if (Buffer.byteLength(JSON.stringify(rows)) < MAX_TOOL_RESULT_BYTES - 1024) return rows;
  const limit = Math.min(300, Math.floor(10000 / rows.length));
  const preview = (value?: string) => value && value.length > limit ? value.slice(0, limit) + "…" : value;
  return rows.map(row => ({ ...row, title: preview(row.title), body: preview(row.body),
    body_summary: preview(row.body_summary), truncated: true }));
}

const affected = "/api/app/{app_id}/issues-aggregation/{hash}/devices";
type DeviceParams = paths[typeof affected]["get"]["parameters"];

export async function devicePage(client: BugfenderClient, path: DeviceParams["path"], query: NonNullable<DeviceParams["query"]>) {
  const warnings = dailyWarnings(query.date_range_start, query.date_range_end);
  const page_size = clampPageSize(query.page_size);
  if (!query.device_udid) {
    return ok(await client.getJson(affected, path, { ...query, page_size }), undefined, warnings.length ? warnings : undefined);
  }

  // Older APIs accept device_udid but paginate unfiltered rows. Each UDID occurs once per group.
  for (let page = 1; page <= 5; page++) {
    const result = await client.getJson(affected, path, { ...query, page_size: MAX_PAGE_SIZE, page });
    const row = result.data?.find(device => device.device_udid === query.device_udid);
    if (!row && result.pagination.has_next_page) continue;
    const requested = query.page ?? 1;
    return ok({ ...result, data: row && requested === 1 ? [row] : [], pagination: {
      current_page: requested, page_size, total_items: row ? 1 : 0, total_pages: row ? 1 : 0,
      has_next_page: false, has_prev_page: requested > 1 && !!row,
    } }, undefined, warnings.length ? warnings : undefined);
  }
  throw new Error("Invalid device search range: more than five pages. Narrow the date range or add device filters.");
}

// The group API selects full-day records by last update. Only boundary days
// need recounting. The event API does not expose group membership.
type Stats = ApiResponse<"/api/app/{app_id}/issues-aggregation/stats">;
const day = 86_400_000;
const dayKey = (time: number) => new Date(time).toISOString().slice(0, 10);
const maxEventPages = 8;

function eventRanges(start: number, end: number, allDays: boolean): [number, number][] {
  const first = Math.floor(start / day) * day;
  const last = Math.floor(end / day) * day;
  if (allDays || first === last) return [[start, end]];
  const ranges: [number, number][] = [];
  if (first !== start) ranges.push([start, first + day - 1]);
  if (end < last + day - 1000) ranges.push([last, end]);
  return ranges;
}

export async function recountEvents(client: BugfenderClient, id: string, result: Stats, devices: boolean,
  start: number, end: number, types: IssueEventQuery["type"][],
  filters: Pick<IssueEventQuery, "issue_status" | "query" | "version">) {
  const feedback = types.includes("user feedback");
  if (feedback) {
    if (end - start > 365 * day) throw new Error("Invalid feedback range: request at most one year.");
    for (let date = Math.floor(start / day) * day; date <= end; date += day) {
      result.dates.push(dayKey(date));
      result.values.push(0);
    }
  }

  // Retention can shorten either end of the contiguous UTC series. Clip each
  // recount separately so an expired boundary does not replace a full day's count.
  const retained = result.out_of_retention_period ? result.dates : undefined;
  if (retained?.length === 0) return ok(result);
  const seriesStart = retained ? Date.parse(retained[0]) : start;
  const seriesEnd = retained ? Date.parse(retained[retained.length - 1]) + day - 1 : end;

  // A group can span versions. Its daily count is not a version-specific count.
  const allDays = feedback || filters.version !== undefined;
  const buckets = new Map<string, Set<string>>();
  const exactTotals = new Map<string, number>();
  if (allDays) for (const date of result.dates) buckets.set(date, new Set());
  let remainingPages = maxEventPages;
  for (const [rangeStart, rangeEnd] of eventRanges(start, end, allDays)) {
    const from = Math.max(rangeStart, seriesStart);
    const to = Math.min(rangeEnd, seriesEnd);
    if (from > to) continue;
    const firstDay = dayKey(from);
    buckets.set(firstDay, new Set());
    for (const type of types) {
      const seen = new Set<string>();
      for (let page = 1; ; page++) {
        if (--remainingPages < 0) throw new Error("Invalid range for exact event counts: narrow the dates or add filters.");
        const events = await client.getIssueEvents(id, {
          ...filters, type, page, page_size: 100,
          date_range_start: new Date(from).toISOString(), date_range_end: new Date(to).toISOString(),
        });
        if (events.out_of_retention_period) result.out_of_retention_period = true;
        if (events.page_index !== page && events.issues.length) throw new Error("Invalid issue event page.");
        // The API leaves item_count_is_accurate false when a search has no hits.
        if (page === 1 && events.page_index === 1 && events.total_pages === 0 &&
            events.item_count === 0 && events.issues.length === 0) break;
        // A reliable total for one UTC day needs no further pages. Distinct devices
        // and multi-day series still require the complete event list.
        if (page === 1 && !devices && firstDay === dayKey(to) && events.item_count_is_accurate &&
            events.total_pages > 1 && events.issues.length && events.item_count > events.issues.length &&
            events.issues.every(e => Date.parse(e.created_at) >= from && Date.parse(e.created_at) <= to)) {
          exactTotals.set(firstDay, (exactTotals.get(firstDay) ?? 0) + events.item_count);
          break;
        }
        for (const event of events.issues) {
          const time = Date.parse(event.created_at);
          if (!Number.isFinite(time)) throw new Error("Invalid issue event time.");
          seen.add(event.id);
          if (time < from || time > to) continue;
          const key = devices ? event.device_id : event.id;
          if (!key) throw new Error("Invalid device count: some events have no device ID.");
          const date = dayKey(time);
          if (!buckets.has(date)) buckets.set(date, new Set());
          buckets.get(date)!.add(key);
        }
        if (events.total_pages <= page) {
          if (!events.item_count_is_accurate || seen.size !== events.item_count) {
            throw new Error("Invalid event count: incomplete pages. Narrow the date range.");
          }
          break;
        }
      }
    }
  }
  for (const [date, events] of buckets) {
    const index = result.dates.indexOf(date);
    if (index < 0) throw new Error("Invalid issue statistics date returned by API.");
    result.values[index] = events.size + (exactTotals.get(date) ?? 0);
  }
  return ok(result);
}
