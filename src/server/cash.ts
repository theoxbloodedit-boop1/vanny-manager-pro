import { and, desc, eq, sql } from "drizzle-orm";
import * as z from "zod";
import { withTenantDb } from "../db/tenant";
import { cashRegisters, cashSessions } from "../db/schema/cash";
import { sales } from "../db/schema/sales";
import { receivablePayments } from "../db/schema/receivables";
import { activityLog } from "../db/schema/sections";
import { money, notifySafe, SUPERVISORS } from "./notifications";
import { members } from "../db/schema/auth";
import { uuidv7 } from "../lib/uuid";
import { ApiError } from "./errors";
import { requireActiveOrg } from "./members";
import { authorize } from "./rbac/authorize";

const currency = z.enum(["USD", "CDF"]);

export async function listCashState(headers: Headers, branchId?: string | null) {
  const { userId, orgId } = await requireActiveOrg(headers);
  if (!branchId) throw new ApiError(400, "BRANCH_REQUIRED", "Choisissez une succursale.");
  return withTenantDb(orgId, async (db) => {
    await authorize(db, { userId, permission: "cash.view", branchId });
    const registers = await db.select().from(cashRegisters).where(and(eq(cashRegisters.isActive, true), eq(cashRegisters.branchId, branchId))).orderBy(cashRegisters.name);
    const sessions = await db.select().from(cashSessions).where(and(eq(cashSessions.status, "open"), eq(cashSessions.branchId, branchId))).orderBy(desc(cashSessions.openedAt));
    return { registers, sessions };
  });
}

export async function openCashSession(headers: Headers, raw: unknown) {
  const body = z.object({ branchId: z.string().uuid(), registerId: z.string().uuid().optional(), currency, openingFloatMinor: z.number().int().min(0), note: z.string().max(300).optional() }).parse(raw);
  const { userId, orgId } = await requireActiveOrg(headers);
  return withTenantDb(orgId, async (db) => {
    await authorize(db, { userId, permission: "cash.open", branchId: body.branchId });
    const [member] = await db.select({ id: members.id }).from(members).where(and(eq(members.userId, userId), eq(members.organizationId, orgId))).limit(1);
    if (!member) throw new ApiError(403, "FORBIDDEN", "Membre introuvable.");
    let registerId = body.registerId;
    if (registerId) {
      const [reg] = await db.select({ id: cashRegisters.id }).from(cashRegisters).where(and(eq(cashRegisters.id, registerId), eq(cashRegisters.branchId, body.branchId), eq(cashRegisters.isActive, true))).limit(1);
      if (!reg) throw new ApiError(404, "NOT_FOUND", "Caisse introuvable.");
    } else {
      const [reg] = await db.select({ id: cashRegisters.id }).from(cashRegisters).where(and(eq(cashRegisters.branchId, body.branchId), eq(cashRegisters.isActive, true))).limit(1);
      if (reg) registerId = reg.id;
      else {
        registerId = uuidv7();
        await db.insert(cashRegisters).values({ id: registerId, orgId, branchId: body.branchId, name: "Caisse principale", code: `MAIN-${body.branchId.slice(0, 8)}` });
      }
    }
    const id = uuidv7();
    try {
      await db.insert(cashSessions).values({ id, orgId, branchId: body.branchId, registerId, currency: body.currency, cashierMemberId: member.id, status: "open", openedAt: new Date(), openingFloatMinor: body.openingFloatMinor, note: body.note ?? null });
    } catch (e) {
      if (String(e).includes("cash_session_open_uq")) throw new ApiError(409, "SESSION_OPEN", "Une session est déjà ouverte sur cette caisse et cette devise.");
      throw e;
    }
    await db.insert(activityLog).values({ orgId, actorId: userId, action: "Caisse ouverte", detail: { sessionId: id, branchId: body.branchId, currency: body.currency, openingFloatMinor: body.openingFloatMinor } });
    return { id, registerId };
  });
}

export async function closeCashSession(headers: Headers, sessionId: string, raw: unknown) {
  const body = z.object({ countedMinor: z.number().int().min(0), note: z.string().max(300).optional() }).parse(raw);
  const { userId, orgId } = await requireActiveOrg(headers);
  return withTenantDb(orgId, async (db) => {
    const [session] = await db.select().from(cashSessions).where(and(eq(cashSessions.id, sessionId), eq(cashSessions.orgId, orgId))).limit(1);
    if (!session) throw new ApiError(404, "NOT_FOUND", "Session de caisse introuvable.");
    await authorize(db, { userId, permission: "cash.close", branchId: session.branchId });
    if (session.status !== "open") throw new ApiError(409, "INVALID_STATE", "Cette session est déjà fermée.");
    const [totals] = await db.select({ expected: sql<number>`coalesce(sum(case when ${sales.status} = 'completed' then ${sales.totalMinor} - ${sales.discountMinor} when ${sales.status} = 'refunded' then -(${sales.totalMinor} - ${sales.discountMinor}) else 0 end), 0)::bigint` }).from(sales).where(eq(sales.cashSessionId, session.id));
    const [collections] = await db.select({ total: sql<number>`coalesce(sum(${receivablePayments.amountMinor}), 0)::bigint` })
      .from(receivablePayments).where(eq(receivablePayments.cashSessionId, session.id));
    const expectedMinor = Number(session.openingFloatMinor) + Number(totals?.expected ?? 0) + Number(collections?.total ?? 0);
    const varianceMinor = body.countedMinor - expectedMinor;
    await db.update(cashSessions).set({ status: "closed", closedAt: new Date(), expectedMinor, countedMinor: body.countedMinor, varianceMinor, note: body.note ?? session.note }).where(eq(cashSessions.id, session.id));
    await db.insert(activityLog).values({ orgId, actorId: userId, action: "Caisse fermée", detail: { sessionId, expectedMinor, countedMinor: body.countedMinor, varianceMinor, currency: session.currency } });
    if (varianceMinor !== 0) {
      await notifySafe(db, {
        orgId, type: "cash.variance",
        title: `Écart de caisse : ${varianceMinor > 0 ? "+" : "−"}${money(Math.abs(varianceMinor), session.currency)}`,
        body: `Attendu ${money(expectedMinor, session.currency)}, compté ${money(body.countedMinor, session.currency)}.${body.note ? ` Note : ${body.note}` : ""}`,
        link: "/admin?section=cash",
        permission: SUPERVISORS, branchId: session.branchId, excludeUserId: userId,
      });
    }
    return { expectedMinor, countedMinor: body.countedMinor, varianceMinor };
  });
}
