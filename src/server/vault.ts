/**
 * ADR-0022 — COFFRE-FORT (vault) service layer.
 *
 * A per-organization safe where the business accumulates money gradually to
 * pay its obligations (factures, loyer, impôt) at the end of the month —
 * without stress.
 *
 * Concepts:
 *   - vaultEntries   : deposit / withdrawal / payment movements (append-only)
 *   - vaultObligations: payables (facture, loyer, ...) with a target amount,
 *                       a due date and a running paid amount.
 *
 * The vault balance is DERIVED: sum(deposits) - sum(withdrawals) -
 * sum(payments). It is never stored, so it can never drift.
 *
 * Authorization: `vault.view` to read, `vault.deposit` to move money in/out,
 * `vault.manage` to create/modify obligations. Runs inside `withTenantDb`
 * so RLS scopes every read/write to the caller's own org.
 */
import { eq, and, desc, sql } from "drizzle-orm";
import * as z from "zod";
import { withTenantDb } from "../db/tenant";
import { vaultEntries, vaultObligations } from "../db/schema/vault";
import { organizations } from "../db/schema/org";
import { activityLog } from "../db/schema/sections";
import { ApiError } from "./errors";
import { requireActiveOrg } from "./members";
import { authorize } from "./rbac/authorize";

const currencyEnum = z.enum(["USD", "CDF"]);

const obligationBody = z.object({
  title: z.string().min(1).max(120),
  kind: z.enum(["expense", "rent", "invoice", "tax"]).optional(),
  amountMinor: z.number().int().min(1).max(100_000_000_000),
  currency: currencyEnum,
  dueAt: z.string().datetime().nullable().optional(),
  note: z.string().max(200).nullable().optional(),
  /** 0028 — recreate it for next month once fully paid (rent, salaries…). */
  repeatMonthly: z.boolean().optional(),
});

const depositBody = z.object({
  amountMinor: z.number().int().min(1).max(100_000_000_000),
  currency: currencyEnum,
  note: z.string().max(200).nullable().optional(),
});

const withdrawalBody = z.object({
  amountMinor: z.number().int().min(1).max(100_000_000_000),
  currency: currencyEnum,
  note: z.string().max(200).nullable().optional(),
});

const payBody = z.object({
  obligationId: z.string().uuid(),
  amountMinor: z.number().int().min(1).max(100_000_000_000),
  note: z.string().max(200).nullable().optional(),
});

const vaultGoalsBody = z.object({
  goalUsdMinor: z.number().int().min(0).max(100_000_000_000),
  goalCdfMinor: z.number().int().min(0).max(100_000_000_000),
});

export interface Obligation {
  id: string;
  title: string;
  kind: string;
  amountMinor: number;
  currency: string;
  dueAt: string | null;
  paidMinor: number;
  status: string;
  repeatMonthly: boolean;
  note: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface VaultEntry {
  id: string;
  kind: string;
  amountMinor: number;
  currency: string;
  obligationId: string | null;
  note: string | null;
  createdAt: Date;
}

export interface VaultSummary {
  balanceUsdMinor: number;
  balanceCdfMinor: number;
  openObligations: number;
  openObligationsUsdMinor: number;
  openObligationsCdfMinor: number;
  overdueObligations: number;
  goalUsdMinor: number;
  goalCdfMinor: number;
}

/** Read the vault summary + obligations + recent entries. */
export async function getVault(headers: Headers) {
  const { userId, orgId } = await requireActiveOrg(headers);
  return withTenantDb(orgId, async (db) => {
    await authorize(db, { userId, permission: "vault.view" });

    // The feed is capped; the balance is not. Aggregate across the complete ledger.
    const [entries, balanceRows, obligations, orgSettings] = await Promise.all([
      db
        .select({
          id: vaultEntries.id,
          kind: vaultEntries.kind,
          amountMinor: vaultEntries.amountMinor,
          currency: vaultEntries.currency,
          obligationId: vaultEntries.obligationId,
          note: vaultEntries.note,
          createdAt: vaultEntries.createdAt,
        })
        .from(vaultEntries)
        .orderBy(desc(vaultEntries.createdAt))
        .limit(100),
      db
        .select({
          currency: vaultEntries.currency,
          balanceMinor: sql<number>`coalesce(sum(case when ${vaultEntries.kind} = 'deposit' then ${vaultEntries.amountMinor} else -${vaultEntries.amountMinor} end), 0)::bigint`,
        })
        .from(vaultEntries)
        .groupBy(vaultEntries.currency),
      db
        .select({
          id: vaultObligations.id,
          title: vaultObligations.title,
          kind: vaultObligations.kind,
          amountMinor: vaultObligations.amountMinor,
          currency: vaultObligations.currency,
          dueAt: vaultObligations.dueAt,
          paidMinor: vaultObligations.paidMinor,
          status: vaultObligations.status,
          repeatMonthly: vaultObligations.repeatMonthly,
          note: vaultObligations.note,
          createdAt: vaultObligations.createdAt,
          updatedAt: vaultObligations.updatedAt,
        })
        .from(vaultObligations)
        // Unpaid first, the most urgent on top; paid ones (history) after.
        .orderBy(
          sql`case when ${vaultObligations.status} = 'paid' then 1 else 0 end`,
          sql`${vaultObligations.dueAt} asc nulls last`,
          desc(vaultObligations.updatedAt),
        )
        .limit(200),
      db
        .select({
          goalUsdMinor: organizations.vaultGoalUsdMinor,
          goalCdfMinor: organizations.vaultGoalCdfMinor,
        })
        .from(organizations)
        .where(eq(organizations.id, orgId))
        .limit(1),
    ]);
    const balanceUsd = Number(balanceRows.find((row) => row.currency === "USD")?.balanceMinor ?? 0);
    const balanceCdf = Number(balanceRows.find((row) => row.currency === "CDF")?.balanceMinor ?? 0);

    let openObligations = 0;
    let openUsd = 0;
    let openCdf = 0;
    let overdue = 0;
    const now = Date.now();
    for (const o of obligations) {
      if (o.status === "paid") continue;
      openObligations += 1;
      const remaining = o.amountMinor - o.paidMinor;
      if (o.currency === "USD") openUsd += remaining;
      else openCdf += remaining;
      if (o.dueAt && new Date(o.dueAt).getTime() < now) overdue += 1;
    }

    return {
      summary: {
        balanceUsdMinor: balanceUsd,
        balanceCdfMinor: balanceCdf,
        openObligations,
        openObligationsUsdMinor: openUsd,
        openObligationsCdfMinor: openCdf,
        overdueObligations: overdue,
        goalUsdMinor: Number(orgSettings[0]?.goalUsdMinor ?? 0),
        goalCdfMinor: Number(orgSettings[0]?.goalCdfMinor ?? 0),
      } as VaultSummary,
      obligations: obligations as Obligation[],
      entries: entries as VaultEntry[],
    };
  });
}

/** Update the owner's per-currency savings targets. Zero clears that target. */
export async function updateVaultGoals(headers: Headers, raw: unknown) {
  const body = vaultGoalsBody.parse(raw);
  const { userId, orgId } = await requireActiveOrg(headers);
  return withTenantDb(orgId, async (db) => {
    await authorize(db, { userId, permission: "vault.manage" });
    const rows = await db
      .update(organizations)
      .set({
        vaultGoalUsdMinor: body.goalUsdMinor,
        vaultGoalCdfMinor: body.goalCdfMinor,
        updatedAt: new Date(),
      })
      .where(eq(organizations.id, orgId))
      .returning({ id: organizations.id });
    if (!rows.length) throw new ApiError(404, "NOT_FOUND", "Organisation introuvable.");
    return { goalUsdMinor: body.goalUsdMinor, goalCdfMinor: body.goalCdfMinor };
  });
}

/** Serialize money-out operations per tenant wallet currency. */
async function lockVaultCurrency(
  db: import("../db/tenant").TenantDb,
  orgId: string,
  currency: "USD" | "CDF",
): Promise<void> {
  await db.execute(
    sql`select pg_advisory_xact_lock(hashtext('vanny-vault:' || ${orgId} || ':' || ${currency}))`,
  );
}

async function getVaultBalance(
  db: import("../db/tenant").TenantDb,
  orgId: string,
  currency: "USD" | "CDF",
): Promise<number> {
  const rows = await db
    .select({
      balanceMinor: sql<number>`coalesce(sum(case when ${vaultEntries.kind} = 'deposit' then ${vaultEntries.amountMinor} else -${vaultEntries.amountMinor} end), 0)::bigint`,
    })
    .from(vaultEntries)
    .where(and(eq(vaultEntries.orgId, orgId), eq(vaultEntries.currency, currency)));
  return Number(rows[0]?.balanceMinor ?? 0);
}

/** Create an obligation (facture, loyer, ...). */
export async function createObligation(headers: Headers, raw: unknown) {
  const body = obligationBody.parse(raw);
  const { userId, orgId } = await requireActiveOrg(headers);
  return withTenantDb(orgId, async (db) => {
    await authorize(db, { userId, permission: "vault.manage" });

    const dueAt =
      body.dueAt === undefined || body.dueAt === null
        ? null
        : new Date(body.dueAt);

    const rows = await db
      .insert(vaultObligations)
      .values({
        orgId,
        title: body.title.trim(),
        kind: body.kind ?? "expense",
        amountMinor: body.amountMinor,
        currency: body.currency,
        dueAt,
        note: body.note ?? null,
        repeatMonthly: body.repeatMonthly ?? false,
        createdBy: userId,
      })
      .returning({ id: vaultObligations.id });
    return { id: rows[0]?.id };
  });
}

/** Mark an obligation as fully paid (or delete it). */
export async function settleObligation(headers: Headers, obligationId: string) {
  const { userId, orgId } = await requireActiveOrg(headers);
  return withTenantDb(orgId, async (db) => {
    await authorize(db, { userId, permission: "vault.manage" });
    const rows = await db
      .update(vaultObligations)
      .set({
        paidMinor: sql`${vaultObligations.amountMinor}`,
        status: "paid",
        updatedAt: new Date(),
      })
      .where(and(eq(vaultObligations.id, obligationId), eq(vaultObligations.orgId, orgId), sql`${vaultObligations.status} <> 'paid'`))
      .returning({ id: vaultObligations.id });
    if (rows.length === 0) {
      throw new ApiError(404, "NOT_FOUND", "Obligation introuvable ou déjà payée.");
    }
    await db.insert(activityLog).values({ orgId, actorId: userId, action: "Obligation marquée payée hors coffre", detail: { obligationId } });
    const next = await createNextMonthly(db, orgId, userId, obligationId);
    return { id: rows[0]?.id, nextId: next };
  });
}

/**
 * Monthly obligations (rent, salaries…): once fully paid, prepare next
 * month's copy so the owner never forgets it. Idempotent per period.
 */
async function createNextMonthly(
  db: import("../db/tenant").TenantDb,
  orgId: string,
  userId: string,
  obligationId: string,
): Promise<string | null> {
  const [ob] = await db
    .select()
    .from(vaultObligations)
    .where(and(eq(vaultObligations.id, obligationId), eq(vaultObligations.orgId, orgId)))
    .limit(1);
  if (!ob || !ob.repeatMonthly || ob.status !== "paid") return null;
  const base = ob.dueAt ?? new Date();
  const next = new Date(base);
  const day = next.getUTCDate();
  next.setUTCDate(1);
  next.setUTCMonth(next.getUTCMonth() + 1);
  const lastDay = new Date(Date.UTC(next.getUTCFullYear(), next.getUTCMonth() + 1, 0)).getUTCDate();
  next.setUTCDate(Math.min(day, lastDay));
  // Already prepared (double click, replay)? Same title + same due date.
  const existing = await db
    .select({ id: vaultObligations.id })
    .from(vaultObligations)
    .where(and(
      eq(vaultObligations.orgId, orgId),
      eq(vaultObligations.title, ob.title),
      eq(vaultObligations.dueAt, next),
    ))
    .limit(1);
  if (existing[0]) return existing[0].id;
  const rows = await db
    .insert(vaultObligations)
    .values({
      orgId,
      title: ob.title,
      kind: ob.kind,
      amountMinor: ob.amountMinor,
      currency: ob.currency,
      dueAt: next,
      note: ob.note,
      repeatMonthly: true,
      createdBy: userId,
    })
    .returning({ id: vaultObligations.id });
  return rows[0]?.id ?? null;
}

/** Delete an obligation (only if nothing was paid on it: history stays intact). */
export async function deleteObligation(headers: Headers, obligationId: string) {
  const { userId, orgId } = await requireActiveOrg(headers);
  return withTenantDb(orgId, async (db) => {
    await authorize(db, { userId, permission: "vault.manage" });
    const [ob] = await db
      .select({ paidMinor: vaultObligations.paidMinor, title: vaultObligations.title })
      .from(vaultObligations)
      .where(and(eq(vaultObligations.id, obligationId), eq(vaultObligations.orgId, orgId)))
      .limit(1)
      .for("update");
    if (!ob) throw new ApiError(404, "NOT_FOUND", "Obligation introuvable.");
    if (ob.paidMinor > 0) {
      throw new ApiError(409, "OBLIGATION_HAS_PAYMENTS", "Des paiements existent déjà sur cette obligation : elle ne peut plus être supprimée (historique protégé).");
    }
    const rows = await db
      .delete(vaultObligations)
      .where(and(eq(vaultObligations.id, obligationId), eq(vaultObligations.orgId, orgId)))
      .returning({ id: vaultObligations.id });
    await db.insert(activityLog).values({ orgId, actorId: userId, action: "Obligation supprimée", detail: { obligationId, title: ob.title } });
    return { id: rows[0]?.id };
  });
}

/** Deposit money into the vault. */
export async function depositToVault(headers: Headers, raw: unknown) {
  const body = depositBody.parse(raw);
  const { userId, orgId } = await requireActiveOrg(headers);
  return withTenantDb(orgId, async (db) => {
    await authorize(db, { userId, permission: "vault.deposit" });
    const rows = await db
      .insert(vaultEntries)
      .values({
        orgId,
        kind: "deposit",
        amountMinor: body.amountMinor,
        currency: body.currency,
        note: body.note ?? null,
        createdBy: userId,
      })
      .returning({ id: vaultEntries.id });
    await db.insert(activityLog).values({ orgId, actorId: userId, action: "Dépôt au coffre", detail: { entryId: rows[0]?.id, amountMinor: body.amountMinor, currency: body.currency } });
    return { id: rows[0]?.id };
  });
}

/** Withdraw money from the vault. */
export async function withdrawFromVault(headers: Headers, raw: unknown) {
  const body = withdrawalBody.parse(raw);
  const { userId, orgId } = await requireActiveOrg(headers);
  return withTenantDb(orgId, async (db) => {
    await authorize(db, { userId, permission: "vault.deposit" });

    // Serialize with other money-out operations so a balance cannot be spent twice.
    await lockVaultCurrency(db, orgId, body.currency);
    const balance = await getVaultBalance(db, orgId, body.currency);
    if (body.amountMinor > balance) {
      throw new ApiError(
        400,
        "INSUFFICIENT_FUNDS",
        "Solde insuffisant pour ce retrait.",
      );
    }

    const rows = await db
      .insert(vaultEntries)
      .values({
        orgId,
        kind: "withdrawal",
        amountMinor: body.amountMinor,
        currency: body.currency,
        note: body.note ?? null,
        createdBy: userId,
      })
      .returning({ id: vaultEntries.id });
    await db.insert(activityLog).values({ orgId, actorId: userId, action: "Retrait du coffre", detail: { entryId: rows[0]?.id, amountMinor: body.amountMinor, currency: body.currency, note: body.note ?? null } });
    return { id: rows[0]?.id };
  });
}

/** Pay an obligation from the vault, partially or fully. */
export async function payObligation(headers: Headers, raw: unknown) {
  const body = payBody.parse(raw);
  const { userId, orgId } = await requireActiveOrg(headers);
  return withTenantDb(orgId, async (db) => {
    await authorize(db, { userId, permission: "vault.deposit" });

    // Lock wallet first (same order as withdrawals), then lock the obligation
    // row to serialize concurrent payments against its remaining amount.
    const preliminary = await db
      .select({ currency: vaultObligations.currency })
      .from(vaultObligations)
      .where(and(eq(vaultObligations.id, body.obligationId), eq(vaultObligations.orgId, orgId)))
      .limit(1);
    const currency = preliminary[0]?.currency;
    if (currency !== "USD" && currency !== "CDF") {
      throw new ApiError(404, "NOT_FOUND", "Obligation introuvable.");
    }
    await lockVaultCurrency(db, orgId, currency);
    const obligation = await db
      .select({
        id: vaultObligations.id,
        amountMinor: vaultObligations.amountMinor,
        paidMinor: vaultObligations.paidMinor,
        currency: vaultObligations.currency,
        status: vaultObligations.status,
        orgId: vaultObligations.orgId,
      })
      .from(vaultObligations)
      .where(and(eq(vaultObligations.id, body.obligationId), eq(vaultObligations.orgId, orgId)))
      .limit(1)
      .for("update");
    const ob = obligation[0];
    if (!ob) {
      throw new ApiError(404, "NOT_FOUND", "Obligation introuvable.");
    }
    if (ob.orgId !== orgId) {
      throw new ApiError(403, "FORBIDDEN", "Obligation hors de votre organisation.");
    }
    if (ob.status === "paid") {
      throw new ApiError(400, "ALREADY_PAID", "Cette obligation est déjà soldée.");
    }
    const remaining = Math.max(0, ob.amountMinor - ob.paidMinor);
    if (body.amountMinor > remaining) {
      throw new ApiError(400, "PAYMENT_EXCEEDS_REMAINING", "Le paiement dépasse le solde restant de l’obligation.");
    }
    const payAmount = body.amountMinor;

    // The vault must actually hold the money in that currency (fail-closed).
    const balance = await getVaultBalance(db, orgId, ob.currency as "USD" | "CDF");
    if (payAmount > balance) {
      throw new ApiError(
        400,
        "INSUFFICIENT_FUNDS",
        "Solde du coffre insuffisant pour ce paiement.",
      );
    }

    await db
      .insert(vaultEntries)
      .values({
        orgId,
        kind: "payment",
        amountMinor: payAmount,
        currency: ob.currency,
        obligationId: ob.id,
        note: body.note ?? null,
        createdBy: userId,
      });

    const newPaid = ob.paidMinor + payAmount;
    await db
      .update(vaultObligations)
      .set({
        paidMinor: newPaid,
        status: newPaid >= ob.amountMinor ? "paid" : "open",
        updatedAt: new Date(),
      })
      .where(and(eq(vaultObligations.id, ob.id), eq(vaultObligations.orgId, orgId)));

    await db.insert(activityLog).values({ orgId, actorId: userId, action: "Paiement depuis le coffre", detail: { obligationId: ob.id, amountMinor: payAmount, currency: ob.currency } });
    const nextId = newPaid >= ob.amountMinor ? await createNextMonthly(db, orgId, userId, ob.id) : null;
    return { id: ob.id, paidMinor: newPaid, amountMinor: ob.amountMinor, status: newPaid >= ob.amountMinor ? "paid" : "open", nextId };
  });
}
