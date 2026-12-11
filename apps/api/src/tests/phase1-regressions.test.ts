import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../index.js";
import { createTestDb } from "./helpers/sqliteDb.js";
import { signToken } from "../auth.js";
import { claimGhostUser, expenseParticipantShares } from "../store.js";
import { runAutoAcceptJob } from "../jobs/autoAccept.js";

process.env.LOG_LEVEL = "silent";
process.env.RATE_LIMIT_MAX = "100000";

const G1 = "11111111-1111-4111-8111-111111111111";
const G2 = "22222222-2222-4222-8222-222222222222";
const U_ADMIN = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const U_MEM = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const U_EX = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const U_OUT = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const U_GHOST = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";

let app: FastifyInstance;
let db: ReturnType<typeof createTestDb>;

const auth = (userId: string) => ({
  authorization: `Bearer ${signToken({
    id: userId,
    email: `${userId}@test.dev`,
    name: userId,
    avatarUrl: null,
    emailVerified: true,
    phone: null,
    revolut: null,
    paypal: null,
    pinnedGroupIds: [],
    autoConfirmPayments: false,
  })}`,
});

beforeAll(async () => {
  db = createTestDb();
  app = await buildApp(db, { migrations: false });
  const now = new Date().toISOString();

  await db.prepare("INSERT INTO users (id, email, name, created_at) VALUES (?, 'a@t.dev', 'Admin', ?)").run(U_ADMIN, now);
  await db.prepare("INSERT INTO users (id, email, name, created_at) VALUES (?, 'm@t.dev', 'Miembro', ?)").run(U_MEM, now);
  await db.prepare("INSERT INTO users (id, email, name, created_at) VALUES (?, 'ex@t.dev', 'ExMiembro', ?)").run(U_EX, now);
  await db.prepare("INSERT INTO users (id, email, name, created_at) VALUES (?, 'o@t.dev', 'Ajeno', ?)").run(U_OUT, now);
  await db.prepare("INSERT INTO users (id, name, is_ghost, created_at) VALUES (?, 'Fantasma', 1, ?)").run(U_GHOST, now);

  await db.prepare("INSERT INTO groups (id, name, invite_token, creator_id, created_at) VALUES (?, 'G1', 'tok-p1-1', ?, ?)").run(G1, U_ADMIN, now);
  await db.prepare("INSERT INTO groups (id, name, invite_token, creator_id, created_at) VALUES (?, 'G2', 'tok-p1-2', ?, ?)").run(G2, U_OUT, now);

  await db.prepare("INSERT INTO group_members (group_id, user_id, role, status, joined_at) VALUES (?, ?, 'admin', 'active', ?)").run(G1, U_ADMIN, now);
  await db.prepare("INSERT INTO group_members (group_id, user_id, role, status, joined_at) VALUES (?, ?, 'member', 'active', ?)").run(G1, U_MEM, now);
  await db.prepare("INSERT INTO group_members (group_id, user_id, role, status, joined_at) VALUES (?, ?, 'admin', 'ex_member', ?)").run(G1, U_EX, now);
  await db.prepare("INSERT INTO group_members (group_id, user_id, role, status, joined_at) VALUES (?, ?, 'member', 'active', ?)").run(G1, U_GHOST, now);
  await db.prepare("INSERT INTO group_members (group_id, user_id, role, status, joined_at) VALUES (?, ?, 'admin', 'active', ?)").run(G2, U_OUT, now);
});

afterAll(async () => {
  await app?.close();
});

describe("Fase 1 — Regresiones críticas de seguridad y core", () => {
  it("POST /api/auth/register NO expone verificationUrl fuera de development", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/register",
      payload: { email: "nuevo@test.dev", password: "Password123!", name: "Nuevo" },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json<Record<string, unknown>>();
    expect(body.verificationUrl).toBeUndefined();
  });

  it("GET /api/groups/:groupId bloquea con 404 a ex-miembros y a usuarios ajenos", async () => {
    const exRes = await app.inject({ method: "GET", url: `/api/groups/${G1}`, headers: auth(U_EX) });
    expect(exRes.statusCode).toBe(404);

    const outRes = await app.inject({ method: "GET", url: `/api/groups/${G1}`, headers: auth(U_OUT) });
    expect(outRes.statusCode).toBe(404);

    const okRes = await app.inject({ method: "GET", url: `/api/groups/${G1}`, headers: auth(U_MEM) });
    expect(okRes.statusCode).toBe(200);
  });

  it("POST /api/groups/:groupId/expenses rechaza tiques supabase de otro grupo (IDOR)", async () => {
    const bad = await app.inject({
      method: "POST",
      url: `/api/groups/${G1}/expenses`,
      headers: auth(U_ADMIN),
      payload: {
        description: "Intento IDOR",
        amount: 20,
        payerId: U_ADMIN,
        participants: [U_ADMIN, U_MEM],
        receiptUrl: `supabase:${G2}/${U_OUT}/secret.jpg`,
      },
    });
    expect(bad.statusCode).toBe(400);

    const ok = await app.inject({
      method: "POST",
      url: `/api/groups/${G1}/expenses`,
      headers: auth(U_ADMIN),
      payload: {
        description: "Tique propio",
        amount: 20,
        payerId: U_ADMIN,
        participants: [U_ADMIN, U_MEM],
        receiptUrl: `supabase:${G1}/${U_ADMIN}/valid.jpg`,
      },
    });
    expect(ok.statusCode).toBe(200);
  });

  it("PATCH /api/expenses/:id preserva cuotas personalizadas (shares) al editar solo descripción", async () => {
    const createRes = await app.inject({
      method: "POST",
      url: `/api/groups/${G1}/expenses`,
      headers: auth(U_ADMIN),
      payload: {
        description: "Cena desigual",
        amount: 100,
        payerId: U_ADMIN,
        participants: [U_ADMIN, U_MEM],
        shares: { [U_ADMIN]: 70, [U_MEM]: 30 },
      },
    });
    expect(createRes.statusCode).toBe(200);
    const expenseId = createRes.json<{ expense: { id: string } }>().expense.id;

    // Editar solo descripción NO debe borrar las cuotas 70/30
    const patchDesc = await app.inject({
      method: "PATCH",
      url: `/api/expenses/${expenseId}`,
      headers: auth(U_ADMIN),
      payload: { description: "Cena desigual renombrada" },
    });
    expect(patchDesc.statusCode).toBe(200);
    const sharesAfter = await expenseParticipantShares(db, expenseId);
    expect(sharesAfter).toEqual({ [U_ADMIN]: 70, [U_MEM]: 30 });

    // Cambiar importe sin nuevas cuotas debe devolver 400
    const patchAmt = await app.inject({
      method: "PATCH",
      url: `/api/expenses/${expenseId}`,
      headers: auth(U_ADMIN),
      payload: { amount: 120 },
    });
    expect(patchAmt.statusCode).toBe(400);
  });

  it("claimGhostUser suma cuotas personalizadas en gastos compartidos sin perder dinero", async () => {
    const createRes = await app.inject({
      method: "POST",
      url: `/api/groups/${G1}/expenses`,
      headers: auth(U_ADMIN),
      payload: {
        description: "Gasto con fantasma",
        amount: 100,
        payerId: U_ADMIN,
        participants: [U_ADMIN, U_MEM, U_GHOST],
        shares: { [U_ADMIN]: 50, [U_MEM]: 20, [U_GHOST]: 30 },
      },
    });
    expect(createRes.statusCode).toBe(200);
    const expenseId = createRes.json<{ expense: { id: string } }>().expense.id;

    await claimGhostUser(db, U_GHOST, U_MEM);
    const sharesAfter = await expenseParticipantShares(db, expenseId);
    expect(sharesAfter).toEqual({ [U_ADMIN]: 50, [U_MEM]: 50 });
  });

  it("runAutoAcceptJob auto-acepta pagos vencidos sin violar FK en audit_log", async () => {
    const past = new Date(Date.now() - 60_000).toISOString();
    const now = new Date().toISOString();
    await db
      .prepare(
        `INSERT INTO payments (id, group_id, from_user_id, to_user_id, amount, status, created_by_id, created_at, auto_accept_at)
         VALUES ('pay-auto-1', ?, ?, ?, 15, 'pending', ?, ?, ?)`
      )
      .run(G1, U_MEM, U_ADMIN, U_MEM, now, past);

    const count = await runAutoAcceptJob(db);
    expect(count).toBe(1);

    const row = (await db.prepare("SELECT status FROM payments WHERE id = 'pay-auto-1'").get()) as { status: string };
    expect(row.status).toBe("accepted");

    const audit = (await db
      .prepare("SELECT actor_id, action FROM audit_log WHERE entity_id = 'pay-auto-1' AND action = 'auto_accepted'")
      .get()) as { actor_id: string | null; action: string } | undefined;
    expect(audit).toBeTruthy();
    expect(audit!.actor_id).toBeNull();
  });
});
