import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { SUPPORTED_PROTOCOL_VERSIONS } from "@modelcontextprotocol/sdk/types.js";
import { BugfenderClient } from "./client.js";
import { MAX_HTTP_RESPONSE_BYTES, SERVER_VERSION } from "./constants.js";
import { createBugfenderServer } from "./server.js";
import { MCP_SCOPES, oauthChallenge } from "./oauth.js";
import type { RuntimeConfig } from "./types.js";

const DEFAULT_HOST = "0.0.0.0";
const DEFAULT_PORT = 3002;
const DEFAULT_MAX_REQUEST_BYTES = 1024 * 1024;
const DEFAULT_MAX_CONCURRENCY = 100;
const DEFAULT_REQUEST_TIMEOUT_MS = 35_000;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10_000;
const DEFAULT_HOSTED_API_URL = "https://app.bugfender.com/api";
const DEFAULT_RESOURCE_URL = "https://mcp.bugfender.com/mcp";
const DEFAULT_AUTHORIZATION_SERVER_URL = "https://app.bugfender.com";
const DEFAULT_RESOURCE_DOCUMENTATION_URL = "https://docs.bugfender.com/docs/mcp/overview";
const DEFAULT_RESOURCE_POLICY_URL = "https://bugfender.com/privacy-policy/";
const DEFAULT_RESOURCE_TERMS_URL = "https://bugfender.com/terms-of-service/";
const PROTECTED_RESOURCE_METADATA_PATH = "/.well-known/oauth-protected-resource";
const OPENAI_APPS_CHALLENGE_PATH = "/.well-known/openai-apps-challenge";

// Keep this allowlist in sync with the tools registered in src/tools.
const METRIC_TOOL_NAMES = new Set([
  "count_devices",
  "count_devices_with_logs",
  "count_logs",
  "get_app",
  "get_app_summary",
  "get_crash_details",
  "get_crash_device_stats",
  "get_crash_stats",
  "get_crashes",
  "get_feedback",
  "get_issue",
  "get_issue_device_stats",
  "get_issue_devices",
  "get_issue_stats",
  "get_network_aggregates",
  "get_network_details",
  "get_sdk_snippet",
  "list_app_versions",
  "list_apps",
  "list_issues",
  "list_teams",
  "search_devices",
  "search_logs",
  "update_issue_status",
  "who_am_i",
]);

export type HostedHttpOptions = {
  apiUrl: string;
  host: string;
  port: number;
  maxRequestBytes: number;
  maxResponseBytes: number;
  maxConcurrency: number;
  requestTimeoutMs: number;
  shutdownTimeoutMs: number;
  resourceUrl: string;
  authorizationServerUrl: string;
  resourceDocumentationUrl: string;
  resourcePolicyUrl: string;
  resourceTermsUrl: string;
  openaiAppsChallengeToken?: string;
};

type ActiveRequest = {
  close: () => Promise<void>;
};

class HttpRequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

class RequestTimeoutError extends Error {}
class ResponseTooLargeError extends Error {}

type HttpMetrics = {
  active: number;
  durationSeconds: number;
  requests: Map<string, number>;
  toolInvocations: Map<string, number>;
  apiResponses: Map<string, number>;
  apiDurationSeconds: number;
  authFailures: Map<string, number>;
  truncations: Map<string, number>;
  saturation: Map<string, number>;
  clients: Map<string, number>;
};

function structuredLog(level: "info" | "error", event: string, fields: Record<string, unknown> = {}): void {
  console.error(JSON.stringify({ timestamp: new Date().toISOString(), level, event, ...fields }));
}

function recordRequest(metrics: HttpMetrics, method: string, path: string, status: number, durationMs: number): void {
  const key = `${method}\u0000${path}\u0000${status}`;
  metrics.requests.set(key, (metrics.requests.get(key) || 0) + 1);
  metrics.durationSeconds += durationMs / 1000;
}

function increment(metrics: Map<string, number>, key: string): void {
  metrics.set(key, (metrics.get(key) || 0) + 1);
}

function escapeLabel(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

function boundedLabel(value: unknown, fallback: string, pattern: RegExp, maxLength = 64): string {
  return typeof value === "string" && value.length <= maxLength && pattern.test(value) ? value : fallback;
}

function clientFamily(value: unknown): string {
  const name = boundedLabel(value, "other", /^[A-Za-z0-9_. -]+$/u, 48).toLowerCase();
  if (name.includes("claude")) return "claude";
  if (name.includes("codex") || name.includes("chatgpt") || name.includes("openai")) return "openai";
  if (name.includes("cursor")) return "cursor";
  if (name.includes("vscode") || name.includes("visual studio")) return "vscode";
  return "other";
}

function compatibleVersion(value: unknown): string {
  if (typeof value !== "string") return "unknown";
  const match = /^(\d)\.(0|[1-9]\d?)(?=\.|[-+]|$)/u.exec(value);
  return match ? `${match[1]}.${match[2]}` : "unknown";
}

function protocolFamily(value: unknown): string {
  return typeof value === "string" && SUPPORTED_PROTOCOL_VERSIONS.includes(value)
    ? value
    : "other";
}

function recordMcpMessage(metrics: HttpMetrics, body: unknown): void {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return;
  }
  const message = body as Record<string, unknown>;
  const params = message.params && typeof message.params === "object" && !Array.isArray(message.params)
    ? message.params as Record<string, unknown>
    : undefined;
  if (message.method === "tools/call") {
    const name = params?.name;
    if (typeof name === "string" && METRIC_TOOL_NAMES.has(name)) {
      increment(metrics.toolInvocations, name);
    }
  }
  if (message.method === "initialize") {
    const clientInfo = params?.clientInfo && typeof params.clientInfo === "object" && !Array.isArray(params.clientInfo)
      ? params.clientInfo as Record<string, unknown>
      : {};
    const name = clientFamily(clientInfo.name);
    const version = compatibleVersion(clientInfo.version);
    const protocol = protocolFamily(params?.protocolVersion);
    increment(metrics.clients, `${name}\u0000${version}\u0000${protocol}`);
  }
}

function prometheusMetrics(metrics: HttpMetrics): string {
  const lines = [
    "# HELP bugfender_mcp_http_requests_total HTTP requests handled by the hosted MCP service.",
    "# TYPE bugfender_mcp_http_requests_total counter",
  ];
  for (const [key, value] of [...metrics.requests.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const [method, path, status] = key.split("\u0000");
    lines.push(
      `bugfender_mcp_http_requests_total{method="${method}",path="${path}",status="${status}"} ${value}`,
    );
  }
  lines.push(
    "# HELP bugfender_mcp_http_requests_active HTTP requests currently being handled.",
    "# TYPE bugfender_mcp_http_requests_active gauge",
    `bugfender_mcp_http_requests_active ${metrics.active}`,
    "# HELP bugfender_mcp_http_request_duration_seconds_sum Total time spent handling HTTP requests.",
    "# TYPE bugfender_mcp_http_request_duration_seconds_sum counter",
    `bugfender_mcp_http_request_duration_seconds_sum ${metrics.durationSeconds}`,
    "# HELP bugfender_mcp_http_request_duration_seconds_count Number of timed HTTP requests.",
    "# TYPE bugfender_mcp_http_request_duration_seconds_count counter",
    `bugfender_mcp_http_request_duration_seconds_count ${[...metrics.requests.values()].reduce((sum, value) => sum + value, 0)}`,
    "# HELP bugfender_mcp_tool_invocations_total MCP tool calls by tool name. Tool arguments are never labels or log fields.",
    "# TYPE bugfender_mcp_tool_invocations_total counter",
  );
  for (const [tool, value] of [...metrics.toolInvocations.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    lines.push(`bugfender_mcp_tool_invocations_total{tool="${escapeLabel(tool)}"} ${value}`);
  }
  lines.push(
    "# HELP bugfender_mcp_api_responses_total Downstream Bugfender API responses by status.",
    "# TYPE bugfender_mcp_api_responses_total counter",
  );
  for (const [status, value] of [...metrics.apiResponses.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    lines.push(`bugfender_mcp_api_responses_total{status="${escapeLabel(status)}"} ${value}`);
  }
  lines.push(
    "# HELP bugfender_mcp_api_request_duration_seconds_sum Total time spent waiting for the Bugfender API.",
    "# TYPE bugfender_mcp_api_request_duration_seconds_sum counter",
    `bugfender_mcp_api_request_duration_seconds_sum ${metrics.apiDurationSeconds}`,
    "# HELP bugfender_mcp_api_request_duration_seconds_count Number of timed Bugfender API requests.",
    "# TYPE bugfender_mcp_api_request_duration_seconds_count counter",
    `bugfender_mcp_api_request_duration_seconds_count ${[...metrics.apiResponses.values()].reduce((sum, value) => sum + value, 0)}`,
    "# HELP bugfender_mcp_auth_failures_total Authentication failures that require authorization or reauthorization.",
    "# TYPE bugfender_mcp_auth_failures_total counter",
  );
  for (const [key, value] of [...metrics.authFailures.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const [stage, reason] = key.split("\u0000");
    lines.push(`bugfender_mcp_auth_failures_total{stage="${escapeLabel(stage)}",reason="${escapeLabel(reason)}"} ${value}`);
  }
  lines.push(
    "# HELP bugfender_mcp_response_truncations_total Responses truncated before returning to a client.",
    "# TYPE bugfender_mcp_response_truncations_total counter",
  );
  for (const [reason, value] of [...metrics.truncations.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    lines.push(`bugfender_mcp_response_truncations_total{reason="${escapeLabel(reason)}"} ${value}`);
  }
  lines.push(
    "# HELP bugfender_mcp_saturation_events_total Requests rejected or terminated by server limits.",
    "# TYPE bugfender_mcp_saturation_events_total counter",
  );
  for (const [reason, value] of [...metrics.saturation.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    lines.push(`bugfender_mcp_saturation_events_total{reason="${escapeLabel(reason)}"} ${value}`);
  }
  lines.push(
    "# HELP bugfender_mcp_client_initializations_total MCP client initialization count by compatible client metadata.",
    "# TYPE bugfender_mcp_client_initializations_total counter",
  );
  for (const [key, value] of [...metrics.clients.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const [name, version, protocol] = key.split("\u0000");
    lines.push(`bugfender_mcp_client_initializations_total{client="${escapeLabel(name)}",version="${escapeLabel(version)}",protocol="${escapeLabel(protocol)}"} ${value}`);
  }
  lines.push(
    "# HELP bugfender_mcp_build_info Build information for the hosted MCP service.",
    "# TYPE bugfender_mcp_build_info gauge",
    `bugfender_mcp_build_info{version="${escapeLabel(SERVER_VERSION)}"} 1`,
    "",
  );
  return lines.join("\n");
}

function positiveInteger(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined) {
    return fallback;
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return parsed;
}

function optionalSingleLineValue(value: string | undefined, name: string): string | undefined {
  if (value === undefined || value === "") {
    return undefined;
  }
  if (value.trim() !== value || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new Error(`${name} must be a non-empty single-line value without surrounding whitespace`);
  }
  return value;
}

function isLoopbackHostname(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}

function secureOrigin(value: string, name: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${name} must be a valid URL`);
  }
  if (
    (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopbackHostname(parsed.hostname)))
    || parsed.username !== ""
    || parsed.password !== ""
    || parsed.pathname !== "/"
    || parsed.search !== ""
    || parsed.hash !== ""
  ) {
    throw new Error(`${name} must be an HTTPS or loopback HTTP origin without credentials, path, query, or fragment`);
  }
  return parsed.origin;
}

function secureResourceUrl(value: string, name: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${name} must be a valid URL`);
  }
  if (
    (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopbackHostname(parsed.hostname)))
    || parsed.username !== ""
    || parsed.password !== ""
    || parsed.search !== ""
    || parsed.hash !== ""
    || parsed.pathname === "/"
    || parsed.pathname.endsWith("/")
  ) {
    throw new Error(`${name} must be an HTTPS or loopback HTTP endpoint URL without credentials, a trailing slash, query, or fragment`);
  }
  return parsed.toString();
}

export function loadHostedHttpOptions(env: NodeJS.ProcessEnv = process.env): HostedHttpOptions {
  return {
    apiUrl: env.BUGFENDER_API_URL || DEFAULT_HOSTED_API_URL,
    host: env.BUGFENDER_MCP_HOST || DEFAULT_HOST,
    port: positiveInteger(env.BUGFENDER_MCP_PORT, DEFAULT_PORT, "BUGFENDER_MCP_PORT"),
    maxRequestBytes: positiveInteger(
      env.BUGFENDER_MCP_MAX_REQUEST_BYTES,
      DEFAULT_MAX_REQUEST_BYTES,
      "BUGFENDER_MCP_MAX_REQUEST_BYTES",
    ),
    maxResponseBytes: positiveInteger(
      env.BUGFENDER_MCP_MAX_RESPONSE_BYTES,
      MAX_HTTP_RESPONSE_BYTES,
      "BUGFENDER_MCP_MAX_RESPONSE_BYTES",
    ),
    maxConcurrency: positiveInteger(
      env.BUGFENDER_MCP_MAX_CONCURRENCY,
      DEFAULT_MAX_CONCURRENCY,
      "BUGFENDER_MCP_MAX_CONCURRENCY",
    ),
    requestTimeoutMs: positiveInteger(
      env.BUGFENDER_MCP_REQUEST_TIMEOUT_MS,
      DEFAULT_REQUEST_TIMEOUT_MS,
      "BUGFENDER_MCP_REQUEST_TIMEOUT_MS",
    ),
    shutdownTimeoutMs: positiveInteger(
      env.BUGFENDER_MCP_SHUTDOWN_TIMEOUT_MS,
      DEFAULT_SHUTDOWN_TIMEOUT_MS,
      "BUGFENDER_MCP_SHUTDOWN_TIMEOUT_MS",
    ),
    resourceUrl: secureResourceUrl(
      env.BUGFENDER_MCP_RESOURCE_URL || DEFAULT_RESOURCE_URL,
      "BUGFENDER_MCP_RESOURCE_URL",
    ),
    authorizationServerUrl: secureOrigin(
      env.BUGFENDER_OAUTH_ISSUER || DEFAULT_AUTHORIZATION_SERVER_URL,
      "BUGFENDER_OAUTH_ISSUER",
    ),
    resourceDocumentationUrl:
      env.BUGFENDER_MCP_DOCUMENTATION_URL || DEFAULT_RESOURCE_DOCUMENTATION_URL,
    resourcePolicyUrl: env.BUGFENDER_MCP_PRIVACY_POLICY_URL || DEFAULT_RESOURCE_POLICY_URL,
    resourceTermsUrl: env.BUGFENDER_MCP_TERMS_URL || DEFAULT_RESOURCE_TERMS_URL,
    openaiAppsChallengeToken: optionalSingleLineValue(
      env.BUGFENDER_OPENAI_APPS_CHALLENGE_TOKEN,
      "BUGFENDER_OPENAI_APPS_CHALLENGE_TOKEN",
    ),
  };
}

function protectedResourceMetadataUrlForResource(resourceUrl: string): string {
  const resource = new URL(resourceUrl);
  const resourcePath = resource.pathname === "/" ? "" : resource.pathname;
  resource.pathname = `${PROTECTED_RESOURCE_METADATA_PATH}${resourcePath}`;
  return resource.toString();
}

function protectedResourceMetadataUrl(options: HostedHttpOptions): string {
  return protectedResourceMetadataUrlForResource(options.resourceUrl);
}

function bearerChallenge(options: HostedHttpOptions, invalidToken = false): string {
  return oauthChallenge(
    protectedResourceMetadataUrl(options),
    MCP_SCOPES,
    invalidToken ? "invalid_token" : undefined,
  );
}

function protectedResourceMetadata(options: HostedHttpOptions): Record<string, unknown> {
  return {
    resource: options.resourceUrl,
    resource_name: "Bugfender MCP",
    authorization_servers: [options.authorizationServerUrl],
    scopes_supported: [...MCP_SCOPES],
    bearer_methods_supported: ["header"],
    resource_documentation: options.resourceDocumentationUrl,
    resource_policy_uri: options.resourcePolicyUrl,
    resource_tos_uri: options.resourceTermsUrl,
  };
}

function bearerToken(req: IncomingMessage): string {
  const authorization = req.headers.authorization;
  if (!authorization) {
    throw new HttpRequestError(401, "Missing bearer token");
  }
  const match = /^Bearer ([^\s,]+)$/i.exec(authorization);
  if (!match || req.headersDistinct.authorization?.length !== 1) {
    throw new HttpRequestError(401, "Invalid bearer token");
  }
  return match[1];
}

async function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  const declaredLength = Number(req.headers["content-length"]);
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    req.resume();
    throw new HttpRequestError(413, "Request body too large");
  }

  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.byteLength;
    if (bytes > maxBytes) {
      req.resume();
      throw new HttpRequestError(413, "Request body too large");
    }
    chunks.push(buffer);
  }

  if (bytes === 0) {
    throw new HttpRequestError(400, "Request body is required");
  }

  try {
    return JSON.parse(Buffer.concat(chunks, bytes).toString("utf8")) as unknown;
  } catch {
    throw new HttpRequestError(400, "Request body must be valid JSON");
  }
}

async function limitedResponseBody(response: Response, maxBytes: number): Promise<Buffer> {
  if (!response.body) {
    return Buffer.alloc(0);
  }

  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        throw new ResponseTooLargeError("Response body too large");
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    if (bytes > maxBytes) {
      await reader.cancel().catch(() => undefined);
    }
  }
  return Buffer.concat(chunks, bytes);
}

async function sendWebResponse(res: ServerResponse, response: Response, maxBytes: number, scopeChallenge?: string): Promise<void> {
  const body = await limitedResponseBody(response, maxBytes);
  if (res.writableEnded || res.destroyed) {
    return;
  }
  res.statusCode = response.status;
  response.headers.forEach((value, name) => {
    if (name !== "content-length" && name !== "transfer-encoding" && name !== "connection") {
      res.setHeader(name, value);
    }
  });
  if (scopeChallenge) {
    res.statusCode = 403;
    res.setHeader("WWW-Authenticate", scopeChallenge);
  }
  res.setHeader("Content-Length", body.byteLength);
  res.end(body);
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers?: Record<string, string>): void {
  if (res.headersSent || res.destroyed) {
    return;
  }
  const encoded = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    "Cache-Control": "no-store",
    "Content-Length": encoded.byteLength,
    "Content-Type": "application/json",
    ...headers,
  });
  res.end(encoded);
}

function sendText(res: ServerResponse, status: number, body: string, contentType: string): void {
  if (res.headersSent || res.destroyed) {
    return;
  }
  const encoded = Buffer.from(body);
  res.writeHead(status, {
    "Cache-Control": "no-store",
    "Content-Length": encoded.byteLength,
    "Content-Type": contentType,
  });
  res.end(encoded);
}

function sendMcpError(
  res: ServerResponse,
  status: number,
  message: string,
  headers?: Record<string, string>,
  authenticationChallenge?: string,
): void {
  sendJson(
    res,
    status,
    {
      jsonrpc: "2.0",
      error: {
        code: authenticationChallenge ? -32001 : -32000,
        message,
        ...(authenticationChallenge
          ? { data: { _meta: { "mcp/www_authenticate": authenticationChallenge } } }
          : {}),
      },
      id: null,
    },
    headers,
  );
}

export function createHostedRuntimeConfig(
  token: string,
  apiUrl: string,
  resourceUrl: string,
  observability?: RuntimeConfig["observability"],
): RuntimeConfig {
  return {
    apiToken: token,
    apiUrl,
    configPath: "",
    persistRuntimeTokens: false,
    hostedOAuth: {
      protectedResourceMetadataUrl: protectedResourceMetadataUrlForResource(resourceUrl),
    },
    observability,
  };
}

function webRequest(req: IncomingMessage): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (Array.isArray(value)) {
      value.forEach((item) => headers.append(name, item));
    } else if (value !== undefined) {
      headers.set(name, value);
    }
  }
  return new Request(`http://localhost${req.url || "/mcp"}`, {
    method: req.method,
    headers,
  });
}

export type HostedHttpServer = {
  server: Server;
  shutdown: () => Promise<void>;
};

export function createHostedHttpServer(options: HostedHttpOptions): HostedHttpServer {
  let ready = true;
  let activeCount = 0;
  let shutdownPromise: Promise<void> | undefined;
  const activeRequests = new Set<ActiveRequest>();
  const metrics: HttpMetrics = {
    active: 0,
    durationSeconds: 0,
    requests: new Map(),
    toolInvocations: new Map(),
    apiResponses: new Map(),
    apiDurationSeconds: 0,
    authFailures: new Map(),
    truncations: new Map(),
    saturation: new Map(),
    clients: new Map(),
  };
  const observability: NonNullable<RuntimeConfig["observability"]> = {
    recordApiResponse: (status, durationMs) => {
      increment(metrics.apiResponses, String(status));
      metrics.apiDurationSeconds += durationMs / 1000;
    },
    recordAuthFailure: (stage, reason) => increment(metrics.authFailures, `${stage}\u0000${reason}`),
    recordTruncation: (reason) => increment(metrics.truncations, reason),
  };

  const server = createServer(async (req, res) => {
    const requestId = randomUUID();
    const startedAt = performance.now();
    const method = req.method || "UNKNOWN";
    // Route and label by pathname only. Query strings may contain sensitive values
    // and would otherwise create unbounded Prometheus label cardinality.
    const path = new URL(req.url || "/", "http://localhost").pathname;
    metrics.active += 1;
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Request-ID", requestId);
    res.once("finish", () => {
      const durationMs = performance.now() - startedAt;
      metrics.active -= 1;
      recordRequest(metrics, method, path, res.statusCode, durationMs);
      structuredLog("info", "http_request", {
        request_id: requestId,
        method,
        path,
        status: res.statusCode,
        duration_ms: Math.round(durationMs),
      });
    });

    if (path === "/healthz") {
      sendJson(res, 200, { status: "ok" });
      return;
    }
    if (path === "/readyz") {
      sendJson(res, ready ? 200 : 503, { status: ready ? "ready" : "shutting_down" });
      return;
    }
    if (path === "/metrics") {
      sendText(res, 200, prometheusMetrics(metrics), "text/plain; version=0.0.4; charset=utf-8");
      return;
    }
    if (path === OPENAI_APPS_CHALLENGE_PATH && options.openaiAppsChallengeToken !== undefined) {
      if (req.method !== "GET") {
        sendJson(res, 405, { error: "Method not allowed" }, { Allow: "GET" });
        return;
      }
      sendText(res, 200, options.openaiAppsChallengeToken, "text/plain; charset=utf-8");
      return;
    }
    const pathQualifiedProtectedResourceMetadataPath = new URL(
      protectedResourceMetadataUrl(options),
    ).pathname;
    if (
      path === PROTECTED_RESOURCE_METADATA_PATH
      || path === pathQualifiedProtectedResourceMetadataPath
    ) {
      if (req.method !== "GET") {
        sendJson(res, 405, { error: "Method not allowed" }, { Allow: "GET" });
        return;
      }
      sendJson(res, 200, protectedResourceMetadata(options));
      return;
    }
    if (path !== "/mcp") {
      sendJson(res, 404, { error: "Not found" });
      return;
    }
    if (req.method !== "POST") {
      sendMcpError(res, 405, "Method not allowed", { Allow: "POST" });
      return;
    }
    if (!ready) {
      sendMcpError(res, 503, "Server is shutting down", { "Retry-After": "1" });
      return;
    }
    if (activeCount >= options.maxConcurrency) {
      increment(metrics.saturation, "concurrency_limit");
      req.resume();
      sendMcpError(res, 503, "Server is busy", { "Retry-After": "1" });
      return;
    }

    activeCount += 1;
    let activeRequest: ActiveRequest | undefined;
    const validation = new AbortController();
    res.once("close", () => validation.abort());
    let timeout: NodeJS.Timeout;
    const deadline = new Promise<never>((_resolve, reject) => {
      timeout = setTimeout(() => {
        reject(new RequestTimeoutError());
        validation.abort();
      }, options.requestTimeoutMs);
      timeout.unref();
    });
    try {
      const operation = (async () => {
        const token = bearerToken(req);
        const parsedBody = await readJsonBody(req, options.maxRequestBytes);
        validation.signal.throwIfAborted();
        const config = createHostedRuntimeConfig(token, options.apiUrl, options.resourceUrl, observability);
        const client = new BugfenderClient(config);
        const valid = await client.validateHostedToken(options.resourceUrl, validation.signal).catch(() => {
          throw new HttpRequestError(503, "Token validation unavailable");
        });
        validation.signal.throwIfAborted();
        if (!valid) throw new HttpRequestError(401, "Invalid bearer token");

        recordMcpMessage(metrics, parsedBody);
        const { server: mcpServer } = createBugfenderServer(config, client);
        const transport = new WebStandardStreamableHTTPServerTransport({
          enableJsonResponse: true,
          sessionIdGenerator: undefined,
        });
        let closed = false;
        activeRequest = {
          close: async () => {
            if (closed) {
              return;
            }
            closed = true;
            await Promise.allSettled([transport.close(), mcpServer.close()]);
          },
        };
        activeRequests.add(activeRequest);
        await mcpServer.connect(transport);
        const response = await transport.handleRequest(webRequest(req), { parsedBody });
        await sendWebResponse(res, response, options.maxResponseBytes, config.hostedOAuth?.scopeChallenge);
      })();
      await Promise.race([operation, deadline]);
    } catch (error) {
      if (error instanceof HttpRequestError) {
        if (!req.complete) {
          req.resume();
        }
        const challenge = error.status === 401
          ? bearerChallenge(options, error.message === "Invalid bearer token")
          : undefined;
        if (error.status === 401) {
          observability.recordAuthFailure(
            "bearer",
            error.message === "Invalid bearer token" ? "invalid_token" : "missing_token",
          );
        }
        const headers = challenge
          ? { "WWW-Authenticate": challenge }
          : undefined;
        sendMcpError(
          res,
          error.status,
          error.status === 401 ? "Authentication required" : error.message,
          headers,
          challenge,
        );
      } else if (error instanceof RequestTimeoutError) {
        increment(metrics.saturation, "request_timeout");
        if (!req.complete) {
          req.resume();
        }
        sendMcpError(res, 504, "Request timed out");
      } else if (error instanceof ResponseTooLargeError) {
        increment(metrics.truncations, "http_response_limit");
        sendMcpError(res, 502, "Response body too large");
      } else {
        structuredLog("error", "http_request_failed", {
          request_id: requestId,
          error_name: error instanceof Error ? error.name : "unknown",
        });
        sendMcpError(res, 500, "Internal server error");
      }
    } finally {
      clearTimeout(timeout!);
      if (activeRequest) {
        activeRequests.delete(activeRequest);
        await activeRequest.close();
      }
      activeCount -= 1;
    }
  });

  server.requestTimeout = options.requestTimeoutMs + 5_000;
  server.headersTimeout = Math.min(server.requestTimeout, 60_000);
  server.keepAliveTimeout = 5_000;

  const shutdown = async (): Promise<void> => {
    if (shutdownPromise) {
      return shutdownPromise;
    }
    ready = false;
    shutdownPromise = new Promise<void>((resolve) => {
      const forceClose = setTimeout(() => {
        server.closeAllConnections();
        resolve();
      }, options.shutdownTimeoutMs);
      forceClose.unref();

      server.close(() => {
        clearTimeout(forceClose);
        resolve();
      });
      server.closeIdleConnections();
      void Promise.allSettled([...activeRequests].map((request) => request.close()));
    });
    return shutdownPromise;
  };

  return { server, shutdown };
}
