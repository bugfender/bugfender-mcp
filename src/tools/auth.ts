import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { operation } from "../api/operation.js";
import { z } from "zod";
import { normalizeCurrentUser, normalizeTeams } from "../domain/public-responses.js";
import { handleTool, ok } from "../envelope.js";
import { BugfenderApiError } from "../errors.js";
import type { ServerContext } from "../server-context.js";
import {
  readOnlyOAuthMetadata,
  readOnlyToolAnnotations,
  toolEnvelopeWithDataSchema,
} from "../tool-metadata.js";

const profile = operation("/api/me");
const currentUserSchema = z.object({
  public_id: z.string().optional().describe("Public identifier for the connected Bugfender user."),
  name: z.string().optional().describe("Display name of the connected user."),
  email: z.string().optional().describe("Email address of the connected user."),
  teams: z.array(z.object({
    name: z.string().optional().describe("Bugfender team name."),
    role: z.string().optional().describe("Connected user's role in this team."),
  })).describe("Teams available to the connected user."),
});

const teamSchema = z.object({
  name: z.string().optional().describe("Bugfender team name."),
  role: z.string().optional().describe("Connected user's team-level role; omitted for app-specific access."),
  active: z.boolean().optional().describe("Whether the team is active."),
  app_count: z.number().int().nonnegative().describe("Number of apps visible in this team."),
});

export function registerAuthTools(server: McpServer, context: ServerContext): void {
  server.registerTool(
    "who_am_i",
    {
      title: "Get Current Bugfender User",
      description: "Returns the connected user's public identity and team memberships.",
      inputSchema: z.strictObject(profile.fields),
      outputSchema: toolEnvelopeWithDataSchema(currentUserSchema),
      annotations: readOnlyToolAnnotations,
      _meta: readOnlyOAuthMetadata,
    },
    query => handleTool(context, async () => ok(normalizeCurrentUser(await context.client.getJson(profile.route, {}, query)))),
  );

  server.registerTool(
    "list_teams",
    {
      title: "List Bugfender Teams",
      description: "Lists accessible teams with the connected user's role and visible app count.",
      inputSchema: z.strictObject(profile.fields),
      outputSchema: toolEnvelopeWithDataSchema(z.array(teamSchema)),
      annotations: readOnlyToolAnnotations,
      _meta: readOnlyOAuthMetadata,
    },
    query =>
      handleTool(context, async () => {
        const me = await context.client.getJson(profile.route, {}, query);
        const apps = await context.client.getJson("/api/apps", {}, {}).catch(async (error: unknown) => {
          if (!(error instanceof BugfenderApiError) || error.status !== 404) throw error;
          const legacy = await context.client.getJson("/api/app/", {}, {});
          return legacy.map(app => {
            const id = app.team_id ?? app.team?.id;
            if (id === undefined) throw error;
            return { team_id: id };
          });
        });
        return ok(normalizeTeams(me.teams ?? [], apps));
      }),
  );
}
