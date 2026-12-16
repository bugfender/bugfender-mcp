import type { ApiResponse } from "../client.js";

type Profile = ApiResponse<"/api/me">;
type Membership = Pick<Profile["teams"][number], "id" | "name" | "current_user_role" | "is_team_active">;
type AppListItem = ApiResponse<"/api/app/">[number];
type Summary = ApiResponse<"/api/app/{id}/daily-summary">;

function copyDefined<T extends object>(source: T, keys: readonly (keyof T)[]) {
  return Object.fromEntries(keys.flatMap(key => source[key] === undefined ? [] : [[key, source[key]]]));
}

function identity(team: Pick<Membership, "name" | "current_user_role">) {
  return { name: team.name, ...(team.current_user_role && team.current_user_role !== "none" ? { role: team.current_user_role } : {}) };
}

export function normalizeCurrentUser<T extends Pick<Profile, "public_id" | "name" | "email"> & { teams: readonly Membership[] }>(user: T) {
  return { ...copyDefined(user, ["public_id", "name", "email"]), teams: (user.teams ?? []).map(identity) };
}

export function normalizeTeams<T extends Membership>(teams: readonly T[], apps: readonly Pick<ApiResponse<"/api/apps">[number], "team_id">[]) {
  const counts = new Map<number, number>();
  for (const { team_id } of apps) counts.set(team_id, (counts.get(team_id) ?? 0) + 1);
  return teams.map(team => ({ ...identity(team), active: team.is_team_active, app_count: counts.get(team.id) ?? 0 }));
}

const appStatsFields = [
  "total_devices",
  "active_devices_yesterday",
  "active_devices_today",
  "logs_yesterday",
  "logs_today",
  "errors_yesterday",
  "errors_today",
  "open_crashes_yesterday",
  "open_crashes_today",
  "open_issues_yesterday",
  "open_issues_today",
  "open_feedback_yesterday",
  "open_feedback_today",
] as const;

const platforms: Record<number, string> = {
  [-1]: "unknown",
  0: "ios",
  1: "android",
  3: "web",
  5: "flutter",
};

export function normalizeApps<T extends AppListItem>(value: readonly T[]) {
  return value.map(app => ({
    ...copyDefined(app, ["public_app_id", "name"]),
    ...(typeof app.operating_system === "number" ? { platform: platforms[app.operating_system] ?? "unknown" } : {}),
    ...(app.team?.name === undefined ? {} : { team_name: app.team.name }),
    ...(app.stats ? { stats: copyDefined(app.stats, appStatsFields) } : {}),
  }));
}

export function publicAppDetails(app: ApiResponse<"/api/app/{id}">) {
  // New backend fields are private by default; never forward storage settings or upload tokens.
  return copyDefined(app, [
    "public_app_id", "name", "operating_system", "has_devices", "data_collection_enabled", "debug_mode",
    "device_name_format", "device_name_hidden", "date_format", "time_zone", "languages", "os_names", "os_versions",
    "versions", "github_active", "log_viewer_display_options",
  ]);
}

const diagnosticTextLimit = 240;

export function sanitizeDiagnosticText(value: unknown): string {
  const text = typeof value === "string" ? value : String(value ?? "");
  const sanitized = text
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, "[REDACTED_JWT]")
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[REDACTED_EMAIL]")
    .replace(/(["'](?:access_token|refresh_token|api_key|apikey|password|secret|token)["']\s*:\s*["'])[^"']+/gi, "$1[REDACTED]")
    .replace(/([?&\s](?:access_token|refresh_token|api_key|apikey|password|secret|token)\s*[=:]\s*)[^\s&"']+/gi, "$1[REDACTED]")
    .replace(/\s+/g, " ")
    .trim();

  return sanitized.length <= diagnosticTextLimit
    ? sanitized
    : `${sanitized.slice(0, diagnosticTextLimit - 1)}…`;
}

export function normalizeAppSummary<T extends Summary>(summary: T) {
  const items = (value: Extract<Summary, { App: string }>["TopIssues"]) => (value ?? []).map(item => ({
    Title: sanitizeDiagnosticText(item.Title), Count: item.Count,
  }));
  const normal = "App" in summary;
  return {
    App: normal ? summary.App : summary.app_name,
    ActiveDevices: normal ? summary.ActiveDevices : summary.active_devices,
    Crashes: normal ? summary.Crashes : summary.crashes,
    Feedback: normal ? summary.Feedback : summary.feedback,
    Issues: normal ? summary.Issues : summary.issues,
    Logs: normal ? summary.Logs : summary.logs,
    Sessions: normal ? undefined : summary.sessions,
    TopCrashes: items(normal ? summary.TopCrashes : summary.top_crashes),
    TopFeedback: items(normal ? summary.TopFeedback : summary.top_feedback),
    TopIssues: items(normal ? summary.TopIssues : summary.top_issues),
  };
}
