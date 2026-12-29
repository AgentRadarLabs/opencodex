import type { ManagementContext } from "./context";

/** Remembered sessions derive from the admin token, so casual-path consent guards give them admin-token parity. */
export function hasHumanDashboardSession(ctx: Pick<ManagementContext, "principal" | "guiSessionIssuance">): boolean {
  return ctx.principal === "gui-session" && ctx.guiSessionIssuance !== "remembered-admin";
}

/**
 * AgentRadar gateways (OPENCODEX_AGENTRADAR=1): the admin token may also spend a free Claude reset or a ChatGPT reset credit. There
 * the token is a random value made at each start and held only by the gateway's own front, which calls the spend routes only for a
 * request the AgentRadar app signed after a human confirmed the spend in the app. Everywhere else the admin token stays refused.
 */
export function isAgentRadarFrontSpend(ctx: Pick<ManagementContext, "principal">): boolean {
  return process.env.OPENCODEX_AGENTRADAR === "1" && ctx.principal === "admin-token";
}
