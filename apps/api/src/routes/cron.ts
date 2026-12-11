import { timingSafeEqual } from "node:crypto";
import type { FastifyPluginAsync } from "fastify";
import { processRecurringExpenses } from "../recurring.js";
import { unauthorized } from "../errors.js";
import { config } from "../config.js";

export function verifyCronSecret(rawHeader: string | string[] | undefined): boolean {
  if (!config.cronSecret) return false;
  const provided = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  if (!provided) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(config.cronSecret);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export const cronRoutes: FastifyPluginAsync = async (app) => {
  app.post("/api/cron/process-recurring", async (request) => {
    const header = request.headers["x-cron-secret"] ?? request.headers.authorization?.replace(/^Bearer /i, "");
    if (!verifyCronSecret(header)) throw unauthorized("Acceso denegado");
    const result = await processRecurringExpenses(request.db);
    return { ok: true, ...result };
  });
};
