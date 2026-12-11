import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../index.js";
import { createTestDb } from "./helpers/sqliteDb.js";
import { hashPassword, signToken, verifyPassword } from "../auth.js";
import { nextRun } from "../recurring.js";
import { getGroupBalances } from "../services.js";

process.env.LOG_LEVEL = "silent";
process.env.RATE_LIMIT_MAX = "100000";

const G1 = "11111111-1111-4111-8111-222222222201";
const G_RAW = "11111111-1111-4111-8111-222222222202";
const U_ADMIN = "aaaaaaaa-aaaa-4aaa-8aaa-222222222201";
const U_MEM = "bbbbbbbb-bbbb-4bbb-8bbb-222222222202";
const U_GHOST = "eeeeeeee-eeee-4eee-8eee-222222222203";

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
  const pwHash = await hashPassword("Secreto123!");

  await db
    .prepare(
      "INSERT INTO users (id, email, name, password_hash, verify_token, reset_token, created_at) VALUES (?, 'admin@p2.dev', 'Admin', ?, 'secret-verify-tok', 'secret-reset-tok', ?)"
    )
    .run(U_ADMIN, pwHash, now);
  await db
    .prepare("INSERT INTO users (id, email, name, password_hash, created_at) VALUES (?, 'mem@p2.dev', 'Miembro', ?, ?)")
    .run(U_MEM, pwHash, now);
  await db
    .prepare("INSERT INTO users (id, name, is_ghost, created_at) VALUES (?, 'Fantasma', 1, ?)")
    .run(U_GHOST, now);

  await db
    .prepare(
      "INSERT INTO groups (id, name, currency, invite_token, creator_id, enabled_extras, simplify_debts, created_at) VALUES (?, 'Grupo P2', 'EUR', 'tok-p2-1', ?, '[\"common_pot\"]', 1, ?)"
    )
    .run(G1, U_ADMIN, now);
  await db
    .prepare(
      "INSERT INTO groups (id, name, currency, invite_token, creator_id, simplify_debts, created_at) VALUES (?, 'Grupo Raw', 'EUR', 'tok-p2-2', ?, 0, ?)"
    )
    .run(G_RAW, U_ADMIN, now);

  for (const g of [G1, G_RAW]) {
    await db
      .prepare("INSERT INTO group_members (group_id, user_id, role, status, joined_at) VALUES (?, ?, 'admin', 'active', ?)")
      .run(g, U_ADMIN, now);
    await db
      .prepare("INSERT INTO group_members (group_id, user_id, role, status, joined_at) VALUES (?, ?, 'member', 'active', ?)")
      .run(g, U_MEM, now);
  }
  await db
    .prepare("INSERT INTO group_members (group_id, user_id, role, status, joined_at) VALUES (?, ?, 'member', 'active', ?)")
    .run(G1, U_GHOST, now);
});

afterAll(async () => {
  await app?.close();
});

describe("Fase 2 — Seguridad, integridad financiera y concurrencia", () => {
  it("hashPassword y verifyPassword funcionan de forma asíncrona", async () => {
    const h = await hashPassword("ClaveSegura99!");
    expect(await verifyPassword("ClaveSegura99!", h)).toBe(true);
    expect(await verifyPassword("Incorrecta", h)).toBe(false);
  });

  it("GET /api/users/me/export omite password_hash, verify_token y reset_token", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/users/me/export",
      headers: auth(U_ADMIN),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.profile.id).toBe(U_ADMIN);
    expect(body.profile.email).toBe("admin@p2.dev");
    expect(body.profile.password_hash).toBeUndefined();
    expect(body.profile.verify_token).toBeUndefined();
    expect(body.profile.reset_token).toBeUndefined();
  });

  it("DELETE /api/notifications/unsubscribe no borra la suscripción push de otro usuario (IDOR)", async () => {
    const now = new Date().toISOString();
    const endpoint = "https://push.example.com/sub-admin-1";
    await db
      .prepare("INSERT INTO push_subscriptions (id, user_id, endpoint, keys, created_at) VALUES (?, ?, ?, '{}', ?)")
      .run("sub-1", U_ADMIN, endpoint, now);

    const res = await app.inject({
      method: "DELETE",
      url: "/api/notifications/unsubscribe",
      headers: auth(U_MEM),
      payload: { endpoint },
    });
    expect(res.statusCode).toBe(200);

    const stillThere = await db
      .prepare("SELECT id FROM push_subscriptions WHERE endpoint = ?")
      .get(endpoint);
    expect(stillThere).toBeTruthy();

    const ownRes = await app.inject({
      method: "DELETE",
      url: "/api/notifications/unsubscribe",
      headers: auth(U_ADMIN),
      payload: { endpoint },
    });
    expect(ownRes.statusCode).toBe(200);
    const gone = await db
      .prepare("SELECT id FROM push_subscriptions WHERE endpoint = ?")
      .get(endpoint);
    expect(gone).toBeUndefined();
  });

  it("POST /api/groups/:groupId/claim-ghost rechaza a miembros no-admin con 403", async () => {
    const res = await app.inject({
      method: "POST",
      url: `/api/groups/${G1}/claim-ghost`,
      headers: auth(U_MEM),
      payload: { ghostUserId: U_GHOST },
    });
    expect(res.statusCode).toBe(403);
  });

  it("GET /api/debug/cache-metrics devuelve 404 sin secreto válido fuera de development", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/debug/cache-metrics",
    });
    expect(res.statusCode).toBe(404);
  });

  it("POST /api/cron/process-recurring rechaza peticiones sin secreto o con secreto inválido", async () => {
    const noSecret = await app.inject({
      method: "POST",
      url: "/api/cron/process-recurring",
    });
    expect(noSecret.statusCode).toBe(401);

    const wrongSecret = await app.inject({
      method: "POST",
      url: "/api/cron/process-recurring",
      headers: { "x-cron-secret": "incorrecto" },
    });
    expect(wrongSecret.statusCode).toBe(401);
  });

  it("nextRun recorta fin de mes correctamente (31 ene → 28 feb / 29 feb bisiesto)", () => {
    expect(nextRun("2025-01-31T10:00:00.000Z", "monthly")).toBe("2025-02-28T10:00:00.000Z");
    expect(nextRun("2024-01-31T10:00:00.000Z", "monthly")).toBe("2024-02-29T10:00:00.000Z");
    expect(nextRun("2024-02-29T10:00:00.000Z", "yearly")).toBe("2025-02-28T10:00:00.000Z");
  });

  it("buildRawTransfers netea deudas cruzadas y preserva sobrepagos en modo sin simplificar", async () => {
    // Gasto 1: Admin paga 100 entre Admin y Miembro -> Miembro debe 50 a Admin
    const e1 = await app.inject({
      method: "POST",
      url: `/api/groups/${G_RAW}/expenses`,
      headers: auth(U_ADMIN),
      payload: {
        description: "Cena",
        amount: 100,
        currency: "EUR",
        payerId: U_ADMIN,
        participants: [U_ADMIN, U_MEM],
      },
    });
    expect(e1.statusCode).toBe(200);

    // Gasto 2: Miembro paga 60 entre Admin y Miembro -> Admin debe 30 a Miembro
    // Neto esperado: Miembro debe 20 a Admin (no dos transferencias cruzadas)
    const e2 = await app.inject({
      method: "POST",
      url: `/api/groups/${G_RAW}/expenses`,
      headers: auth(U_MEM),
      payload: {
        description: "Copas",
        amount: 60,
        currency: "EUR",
        payerId: U_MEM,
        participants: [U_ADMIN, U_MEM],
      },
    });
    expect(e2.statusCode).toBe(200);

    const bal1 = await getGroupBalances(db, G_RAW);
    expect(bal1.transfers).toHaveLength(1);
    expect(bal1.transfers[0]).toMatchObject({
      fromUserId: U_MEM,
      toUserId: U_ADMIN,
      amount: 20,
    });

    // Sobrepago: Miembro paga 35 a Admin (en vez de 20) -> ahora Admin debe 15 a Miembro
    const now = new Date().toISOString();
    await db
      .prepare(
        "INSERT INTO payments (id, group_id, from_user_id, to_user_id, amount, status, created_by_id, created_at) VALUES (?, ?, ?, ?, ?, 'accepted', ?, ?)"
      )
      .run("pay-over-1", G_RAW, U_MEM, U_ADMIN, 35, U_MEM, now);

    const bal2 = await getGroupBalances(db, G_RAW);
    expect(bal2.transfers).toHaveLength(1);
    expect(bal2.transfers[0]).toMatchObject({
      fromUserId: U_ADMIN,
      toUserId: U_MEM,
      amount: 15,
    });
  });

  it("PATCH /api/groups/:groupId bloquea cambiar la divisa si ya existen gastos", async () => {
    const eRes = await app.inject({
      method: "POST",
      url: `/api/groups/${G1}/expenses`,
      headers: auth(U_ADMIN),
      payload: {
        description: "Alquiler",
        amount: 50,
        currency: "EUR",
        payerId: U_ADMIN,
        participants: [U_ADMIN, U_MEM],
      },
    });
    expect(eRes.statusCode).toBe(200);

    const patchRes = await app.inject({
      method: "PATCH",
      url: `/api/groups/${G1}`,
      headers: auth(U_ADMIN),
      payload: { currency: "USD" },
    });
    expect(patchRes.statusCode).toBe(409);
  });

  it("POST /api/groups/:groupId/members/:userId/role bloquea degradar al último admin activo", async () => {
    const res = await app.inject({
      method: "POST",
      url: `/api/groups/${G1}/members/${U_ADMIN}/role`,
      headers: auth(U_ADMIN),
      payload: { role: "member" },
    });
    expect(res.statusCode).toBe(409);
  });

  it("DELETE /api/groups/:groupId/common-pot/contributions/:id bloquea dejar el bote en negativo", async () => {
    const addRes = await app.inject({
      method: "POST",
      url: `/api/groups/${G1}/common-pot/contributions`,
      headers: auth(U_ADMIN),
      payload: { amount: 100, note: "Aporte inicial" },
    });
    expect(addRes.statusCode).toBe(200);
    const contribId = addRes.json().contribution.id as string;

    // Gasto pagado con el bote de 60 -> saldo actual del bote = 40
    const expRes = await app.inject({
      method: "POST",
      url: `/api/groups/${G1}/expenses`,
      headers: auth(U_ADMIN),
      payload: {
        description: "Supermercado bote",
        amount: 60,
        currency: "EUR",
        paidFromPot: true,
        participants: [U_ADMIN, U_MEM],
      },
    });
    expect(expRes.statusCode).toBe(200);

    // Intentar borrar el aporte de 100 dejaría el bote en -60 -> debe dar 409
    const delRes = await app.inject({
      method: "DELETE",
      url: `/api/groups/${G1}/common-pot/contributions/${contribId}`,
      headers: auth(U_ADMIN),
    });
    expect(delRes.statusCode).toBe(409);
  });
});
