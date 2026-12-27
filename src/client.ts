import { z } from "zod";
import type { paths } from "./api/backend.gen.js";
import { saveConfig } from "./config.js";
import { BugfenderApiError } from "./errors.js";
import type { RuntimeConfig } from "./types.js";
import { REQUEST_TIMEOUT_MS, SERVER_VERSION } from "./constants.js";
import { paramsToSearch, parseRetryAfter, withJitter } from "./utils/http.js";
import { tryParseJson } from "./utils/json.js";

const userAgent = `bugfender-mcp/${SERVER_VERSION}`;

type ApiPath = Extract<keyof paths, `/api/${string}`>;
type JsonGet = { responses: { 200: { content: { "application/json": unknown } } } };
type GetPath = { [P in ApiPath]: paths[P] extends { get: JsonGet } ? P : never }[ApiPath];
type Operation<P extends GetPath> = Extract<paths[P]["get"], JsonGet>;
type Query<P extends GetPath> = NonNullable<Operation<P>["parameters"]["query"]>;
type Params<P extends GetPath> = NonNullable<Operation<P>["parameters"]["path"]>;
type OrEmpty<T> = [T] extends [never] ? Record<never, never> : T;
export type ApiResponse<P extends GetPath> = Operation<P>["responses"][200]["content"]["application/json"];
const statusRoute = "/api/app/{app_id}/issues-aggregation/{hash}";
type StatusUpdate = paths[typeof statusRoute]["put"];
const refreshRoute = "/api/mcp/refresh";
type Refresh = paths[typeof refreshRoute]["post"];
const validateRoute = "/api/mcp/validate";
type Validate = paths[typeof validateRoute]["post"];

// The JSON issue list uses the same filters as the export. Until it appears in the
// MCP snapshot, keep this one compatibility read scoped to the app and validate its shape.
type IssueQuery = NonNullable<paths["/api/app/{id}/issues/download"]["get"]["parameters"]["query"]>;
export type IssueEventQuery = IssueQuery & Required<Pick<IssueQuery, "type" | "page" | "page_size">>;
const issueList = z.object({
  issues: z.array(z.object({
    id: z.string().min(1), created_at: z.string(), updated_at: z.string().optional(),
    type: z.number(), status: z.number().optional(), device_id: z.string().nullish(),
    version: z.string().optional(), title: z.string().optional(), body_summary: z.string().optional(),
  })).nullable().transform(rows => rows ?? []),
  page_index: z.number().int(), page_size: z.number().int().positive(), total_pages: z.number().int().nonnegative(),
  item_count: z.number().int().nonnegative(), item_count_is_accurate: z.boolean(),
  out_of_retention_period: z.boolean().optional(),
});

function apiPath(route: ApiPath, values: Record<string, unknown>) {
  return route.slice("/api".length).replace(/\{([^}]+)\}/g, (_, key: string) => {
    if (!Object.hasOwn(values, key)) throw new Error(`Missing path parameter: ${key}`);
    // URL parsers normalize dot segments even when percent-encoded.
    const value = String(values[key]);
    if (!value || value === "." || value === "..") throw new Error(`Invalid path parameter: ${key}`);
    return encodeURIComponent(value);
  });
}

export class BugfenderClient {
  private readonly config: RuntimeConfig;
  private readonly apiUrl: string;
  private readonly configPath: string;
  private readonly persistRuntimeTokens: boolean;
  private apiToken?: string;
  private refreshToken?: string;
  private seedRefreshToken?: string;

  constructor(config: RuntimeConfig) {
    this.config = config;
    this.apiUrl = config.apiUrl.replace(/\/+$/, "");
    this.configPath = config.configPath;
    this.persistRuntimeTokens = config.persistRuntimeTokens;
    this.apiToken = config.apiToken;
    this.refreshToken = config.refreshToken;
    this.seedRefreshToken = config.seedRefreshToken;
  }

  get hasToken(): boolean {
    return Boolean(this.apiToken || this.refreshToken);
  }

  // Only an explicit 204 authorizes dispatch. Never follow redirects, refresh, or retry.
  async validateHostedToken(resource: string, signal: AbortSignal): Promise<boolean> {
    const payload = { resource } satisfies Validate["requestBody"]["content"]["application/json"];
    const body = JSON.stringify(payload);
    const startedAt = performance.now();
    let response: Response;
    try {
      response = await fetch(this.apiUrl + apiPath(validateRoute, {}), {
        method: "POST",
        headers: this.buildHeaders({ body }),
        body,
        signal,
        redirect: "error",
      });
    } catch (error) {
      this.config.observability?.recordApiResponse("network_error", performance.now() - startedAt);
      throw error;
    }
    this.config.observability?.recordApiResponse(response.status, performance.now() - startedAt);
    await response.body?.cancel();
    if (response.status === 401) return false;
    if (response.status !== 204) throw new BugfenderApiError("Token validation unavailable", response.status, null);
    return true;
  }

  // A spread query must not bypass excess-key checking: the API rejects unknown parameters.
  getJson<P extends GetPath, Q extends Record<string, unknown>>(
    route: P,
    params: OrEmpty<Params<NoInfer<P>>>,
    query: Q & OrEmpty<Query<NoInfer<P>>> & Record<Exclude<keyof Q, keyof OrEmpty<Query<NoInfer<P>>>>, never>,
  ): Promise<ApiResponse<P>> {
    const path = apiPath(route, params);
    const search = paramsToSearch(query).toString();
    return this.#request(search ? `${path}?${search}` : path, { method: "GET" });
  }

  async getIssueEvents(id: string, query: IssueEventQuery) {
    const path = apiPath("/api/app/{id}", { id }) + "/issues?" + paramsToSearch(query);
    const response = await this.#request(path, { method: "GET" });
    const parsed = issueList.safeParse(response);
    if (!parsed.success) throw new Error("Invalid issue event response. The API did not return a usable event page.");
    const result = parsed.data;
    const expectedType = { issue: 0, crash: 1, "user feedback": 2 }[query.type];
    if (result.issues.some(row => row.type !== expectedType)) throw new Error("Invalid issue type returned by API.");
    return result;
  }

  getLegacyDevices(id: string, query: {
    format: "json"; page_size: number; next_cursor?: string;
    order?: "seen" | "nameaz" | "nameza";
    device_name?: string; device_model?: string; os_name?: string; os_version?: string;
    device_key_values?: string; device_status?: number; version?: string | number;
  }) {
    const route = "/api/app/{id}/devices";
    return this.#request<ApiResponse<typeof route>>(
      apiPath(route, { id }) + "?" + paramsToSearch(query), { method: "GET" },
    );
  }

  async updateIssueStatus(path: StatusUpdate["parameters"]["path"], body: StatusUpdate["requestBody"]["content"]["application/json"]): Promise<void> {
    await this.#request<StatusUpdate["responses"][200]["content"]["application/json"]>(apiPath(statusRoute, path), { method: "PUT", body: JSON.stringify(body) });
  }

  async #request<T>(path: string, init: RequestInit): Promise<T> {
    if (!this.apiToken && !this.refreshToken) {
      throw new BugfenderApiError("Missing Bugfender token", 401, null);
    }

    const requestUrl = `${this.apiUrl}${path}`;
    let refreshAttempted = false;
    let transientRetries = 0;
    while (true) {
      const startedAt = performance.now();
      let response: Response;
      let text: string;
      try {
        response = await fetch(requestUrl, { ...init, headers: this.buildHeaders(init), signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
        text = await response.text();
      } catch (error) {
        this.config.observability?.recordApiResponse("network_error", performance.now() - startedAt);
        const cause = error instanceof Error && error.cause instanceof Error ? error.cause : null;
        console.error(JSON.stringify({
          timestamp: new Date().toISOString(),
          level: "error",
          event: "bugfender_api_fetch_failed",
          method: init.method,
          error_name: error instanceof Error ? error.name : "unknown",
          cause_name: cause?.name,
          cause_code: cause && "code" in cause ? cause.code : undefined,
        }));
        throw error;
      }
      this.config.observability?.recordApiResponse(response.status, performance.now() - startedAt);
      const body = text ? tryParseJson(text) : null;

      if (response.ok) {
        return body as T;
      }

      if (response.status === 401 && !refreshAttempted && this.refreshToken) {
        refreshAttempted = true;
        const refreshed = await this.tryRefreshToken();
        if (refreshed) {
          continue;
        }
        throw new BugfenderApiError("Bugfender MCP token expired", 401, {
          code: "refresh_expired",
          message: "Your Bugfender MCP token expired and could not be refreshed automatically.",
        });
      }

      const retryable = init.method === "GET" && (response.status === 429 || response.status >= 500);
      if (retryable && transientRetries < 2) {
        const retryAfter = response.headers.get("Retry-After");
        const delay = parseRetryAfter(retryAfter) ?? withJitter(transientRetries === 0 ? 500 : 1500);
        transientRetries += 1;
        await new Promise((resolve) => setTimeout(resolve, delay));
        continue;
      }

      const insufficientScope = response.status === 403 &&
        /\berror="insufficient_scope"/i.test(response.headers.get("WWW-Authenticate") ?? "");
      throw new BugfenderApiError(`Bugfender API request failed for ${path}`, response.status, body, insufficientScope);
    }
  }

  private buildHeaders(init: RequestInit): Headers {
    const headers = new Headers(init.headers);
    headers.set("Accept", "application/json");
    headers.set("Accept-Encoding", "identity");
    headers.set("User-Agent", userAgent);
    if (init.body) {
      headers.set("Content-Type", "application/json");
    }
    if (this.apiToken) {
      headers.set("Authorization", `Bearer ${this.apiToken}`);
    }
    return headers;
  }

  private async tryRefreshToken(): Promise<boolean> {
    if (!this.refreshToken) {
      return false;
    }

    try {
      const payload = { refresh_token: this.refreshToken } satisfies Refresh["requestBody"]["content"]["application/json"];
      const response = await fetch(this.apiUrl + apiPath(refreshRoute, {}), {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "User-Agent": userAgent,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });

      const text = await response.text();
      const body = text ? tryParseJson(text) : null;
      if (!response.ok || !body || typeof body !== "object") {
        return false;
      }

      const tokens = body as Partial<Refresh["responses"][200]["content"]["application/json"]>;
      const nextApiToken = typeof tokens.api_token === "string" ? tokens.api_token : null;
      const nextRefreshToken = typeof tokens.refresh_token === "string" ? tokens.refresh_token : null;
      if (!nextApiToken) {
        return false;
      }

      this.apiToken = nextApiToken;
      if (nextRefreshToken) {
        this.refreshToken = nextRefreshToken;
      }
      this.persistTokens();
      return true;
    } catch (error) {
      console.error(JSON.stringify({
        timestamp: new Date().toISOString(),
        level: "error",
        event: "bugfender_token_refresh_failed",
        error_name: error instanceof Error ? error.name : "unknown",
      }));
      return false;
    }
  }

  private persistTokens(): void {
    if (!this.persistRuntimeTokens) {
      return;
    }

    saveConfig({
      apiToken: this.apiToken,
      refreshToken: this.refreshToken,
      apiUrl: this.apiUrl,
      configPath: this.configPath,
      seedRefreshToken: this.seedRefreshToken,
      persistRuntimeTokens: true,
    });
  }
}
