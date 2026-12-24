/** pharn-api's plans. How long each keeps its errors is in the migration of `purge_expired_errors`. */
export const PLAN_IDS = ["free", "starter", "team", "growth", "scale"] as const;

export type PlanId = (typeof PLAN_IDS)[number];
