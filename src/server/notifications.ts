import { and, desc, eq, inArray, isNull, lt, sql } from "drizzle-orm";
import * as z from "zod";
import { withTenantDb, type TenantDb } from "../db/tenant";
import { members } from "../db/schema/auth";
import { branchAccess } from "../db/schema/org";
import { memberControls, notifications, pushSubscriptions } from "../db/schema/team";
import { uuidv7 } from "../lib/uuid";
import { CURRENCY_EXPONENTS } from "../lib/money";
import { ApiError } from "./errors";
import { requireActiveOrg } from "./members";
import { resolveMembership } from "./rbac/authorize";
import { effectivePermissions, parseRoleList, type Permission } from "./rbac/permissions";

/**
 * 0023 — NOTIFICATIONS: the bell in every dashboard (in-app rows, one per
 * recipient) + Web Push to phones/computers (app closed), like Shopify.
 *
 * Producers call `notify(db, …)` INSIDE their tenant transaction, so a
 * notification exists only if the business write committed. Push delivery is
 * scheduled after the response (never blocks or fails a sale).
 */

/** Every notification type, with its French label (preferences screen). */
export const NOTIFICATION_TYPES = {
  "sale.created": "Nouvelle vente",
  "sale.cancelled": "Vente annulée ou remboursée",
  "sale.credit": "Vente à crédit",
  "credit.overdue": "Crédits clients en retard (relances)",
  "vault.due": "Factures du coffre bientôt dues",
  "stock.low": "Stock bas ou rupture",
  "batch.expiring": "Lots périmés ou qui expirent bientôt",
  "cash.variance": "Caisse fermée avec un écart",
  "sync.failed": "Vente hors-ligne refusée à la synchronisation",
  "team.joined": "Nouvel employé dans l'équipe",
  "team.changed": "Changement de vos accès",
  "chat.message": "Nouveau message de chat",
} as const;
export type NotificationType = keyof typeof NOTIFICATION_TYPES;

export interface NotifyInput {
  orgId: string;
  type: NotificationType;
  title: string;
  body?: string;
  link?: string;
  /** Everyone (active) holding this permission… */
  permission?: Permission | Permission[];
  /** …restricted to people with access to this branch (owners/admins always). */
  branchId?: string;
  /** …and/or these explicit users. */
  userIds?: string[];
  /** Never notify the person who caused the event. */
  excludeUserId?: string;
  /** Idempotency per recipient (e.g. one "lot expiring" alert per lot per day). */
  dedupeKey?: string;
  /** Chat: phone/computer push only — the chat has its own unread badge. */
  pushOnly?: boolean;
}

interface Recipient {
  userId: string;
}

/** Active members matching the rule, minus those who muted the type. */
async function resolveRecipients(db: TenantDb, input: NotifyInput): Promise<Recipient[]> {
  const rows = await db
    .select({
      userId: members.userId,
      role: members.role,
      status: memberControls.status,
      grants: memberControls.permissionGrants,
      denies: memberControls.permissionDenies,
      mutes: memberControls.notificationMutes,
    })
    .from(members)
    .leftJoin(memberControls, eq(memberControls.memberId, members.id));
  let branchUsers: Set<string> | null = null;
  if (input.branchId && input.permission) {
    const ba = await db.select({ userId: branchAccess.userId }).from(branchAccess).where(eq(branchAccess.branchId, input.branchId));
    branchUsers = new Set(ba.map((r) => r.userId));
  }
  const explicit = new Set(input.userIds ?? []);
  const out: Recipient[] = [];
  for (const r of rows) {
    const roles = parseRoleList(r.role);
    const isOwnerLike = roles.includes("owner") || roles.includes("admin");
    if (!roles.includes("owner") && (r.status ?? "active") !== "active") continue;
    if (input.excludeUserId && r.userId === input.excludeUserId) continue;
    if ((r.mutes ?? []).includes(input.type)) continue;
    let match = explicit.has(r.userId);
    if (!match && input.permission) {
      const perms = effectivePermissions(r.role, { grants: r.grants, denies: r.denies });
      const wanted = Array.isArray(input.permission) ? input.permission : [input.permission];
      match = wanted.some((p) => perms.has(p)) && (!branchUsers || isOwnerLike || branchUsers.has(r.userId));
    }
    if (match) out.push({ userId: r.userId });
  }
  return out;
}

/** Create the bell rows (inside the caller's tenant transaction) and schedule push. */
export async function notify(db: TenantDb, input: NotifyInput): Promise<number> {
  const recipients = await resolveRecipients(db, input);
  if (recipients.length === 0) return 0;
  const title = input.title.slice(0, 140);
  const body = input.body?.slice(0, 500) ?? null;
  if (input.pushOnly) {
    schedulePush(input.orgId, recipients.map((r) => r.userId), { title, body: body ?? "", link: input.link ?? "/", type: input.type });
    return recipients.length;
  }
  await db
    .insert(notifications)
    .values(
      recipients.map((r) => ({
        id: uuidv7(),
        orgId: input.orgId,
        recipientUserId: r.userId,
        type: input.type,
        title,
        body,
        link: input.link ?? null,
        dedupeKey: input.dedupeKey ?? null,
      })),
    )
    .onConflictDoNothing();
  schedulePush(input.orgId, recipients.map((r) => r.userId), { title, body: body ?? "", link: input.link ?? "/", type: input.type });
  return recipients.length;
}

/**
 * Same as notify() but never throws: a notification problem must NEVER undo a
 * sale, a cash close or a stock movement. Runs in a SAVEPOINT so a failure
 * does not abort the caller's transaction.
 */
export async function notifySafe(db: TenantDb, input: NotifyInput): Promise<void> {
  // withTenantDb runs a raw BEGIN/COMMIT on one client: a nested
  // db.transaction() would COMMIT the caller's work early, so we use an
  // explicit SAVEPOINT instead.
  try {
    await db.execute(sql`SAVEPOINT vanny_notify`);
  } catch {
    return;
  }
  try {
    await notify(db, input);
    await db.execute(sql`RELEASE SAVEPOINT vanny_notify`);
  } catch (e) {
    await db.execute(sql`ROLLBACK TO SAVEPOINT vanny_notify`).catch(() => undefined);
    console.error("[notify] skipped:", e instanceof Error ? e.message : e);
  }
}

// ---------------------------------------------------------------------------
// Web Push (VAPID). Disabled gracefully when the keys are not configured.
// ---------------------------------------------------------------------------

export function pushConfigured(): boolean {
  return Boolean(process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY);
}

interface PushPayload {
  title: string;
  body: string;
  link: string;
  type: string;
}

function runAfterResponse(task: () => Promise<void>) {
  const guarded = () => task().catch((e) => console.error("[push] failed:", e instanceof Error ? e.message : e));
  void import("next/server")
    .then(({ after }) => {
      try {
        after(guarded);
      } catch {
        void guarded(); // outside a request (tests, scripts)
      }
    })
    .catch(() => void guarded());
}

function schedulePush(orgId: string, userIds: string[], payload: PushPayload) {
  if (!pushConfigured() || userIds.length === 0) return;
  runAfterResponse(async () => { await sendPush(orgId, userIds, payload); });
}

export async function sendPush(orgId: string, userIds: string[], payload: PushPayload): Promise<number> {
  if (!pushConfigured()) return 0;
  const webpush = (await import("web-push")).default;
  webpush.setVapidDetails(
    process.env.VAPID_SUBJECT || "mailto:vannymanagerpro@gmail.com",
    process.env.VAPID_PUBLIC_KEY!,
    process.env.VAPID_PRIVATE_KEY!,
  );
  const subs = await withTenantDb(orgId, (db) =>
    db.select().from(pushSubscriptions).where(inArray(pushSubscriptions.userId, userIds)),
  );
  let sent = 0;
  const dead: string[] = [];
  await Promise.all(
    subs.map(async (s) => {
      try {
        await webpush.sendNotification(
          { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
          JSON.stringify(payload),
          { TTL: 60 * 60 * 12, urgency: "normal" },
        );
        sent++;
      } catch (e) {
        const code = (e as { statusCode?: number }).statusCode;
        if (code === 404 || code === 410) dead.push(s.id); // subscription expired
      }
    }),
  );
  if (dead.length) {
    await withTenantDb(orgId, (db) => db.delete(pushSubscriptions).where(inArray(pushSubscriptions.id, dead)));
  }
  return sent;
}

// ---------------------------------------------------------------------------
// API: the bell
// ---------------------------------------------------------------------------

/** Any ACTIVE member (every role) may use their own bell, push and chat. */
export async function requireMember(db: TenantDb, userId: string) {
  const m = await resolveMembership(db, userId);
  if (!m) throw new ApiError(403, "NOT_A_MEMBER", "Vous n’êtes pas membre de cette organisation.");
  if (!parseRoleList(m.role).includes("owner") && m.status !== "active") {
    throw new ApiError(403, "MEMBER_SUSPENDED", "Votre accès est suspendu par le propriétaire.");
  }
  return m;
}

export async function listNotifications(headers: Headers, query: URLSearchParams) {
  const { userId, orgId } = await requireActiveOrg(headers);
  const before = query.get("before");
  const limit = Math.min(Math.max(parseInt(query.get("limit") ?? "30", 10) || 30, 1), 100);
  return withTenantDb(orgId, async (db) => {
    await requireMember(db, userId);
    // Daily alerts (expiring lots) are produced lazily, at most once per day.
    await db.execute(sql`SAVEPOINT vanny_daily`);
    try {
      await ensureDailyAlerts(db, orgId);
      await db.execute(sql`RELEASE SAVEPOINT vanny_daily`);
    } catch {
      await db.execute(sql`ROLLBACK TO SAVEPOINT vanny_daily`);
    }
    const conds = [eq(notifications.recipientUserId, userId)];
    if (before) conds.push(lt(notifications.createdAt, new Date(before)));
    const items = await db
      .select({
        id: notifications.id,
        type: notifications.type,
        title: notifications.title,
        body: notifications.body,
        link: notifications.link,
        readAt: notifications.readAt,
        createdAt: notifications.createdAt,
      })
      .from(notifications)
      .where(and(...conds))
      .orderBy(desc(notifications.createdAt))
      .limit(limit);
    const [unread] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(notifications)
      .where(and(eq(notifications.recipientUserId, userId), isNull(notifications.readAt)));
    return { items, unread: Number(unread?.n ?? 0), pushAvailable: pushConfigured() };
  });
}

const readBody = z.object({ ids: z.array(z.string().uuid()).max(200).optional(), all: z.boolean().optional() }).strict();

export async function markNotificationsRead(headers: Headers, raw: unknown) {
  const body = readBody.parse(raw ?? {});
  const { userId, orgId } = await requireActiveOrg(headers);
  return withTenantDb(orgId, async (db) => {
    await requireMember(db, userId);
    const conds = [eq(notifications.recipientUserId, userId), isNull(notifications.readAt)];
    if (!body.all) {
      if (!body.ids?.length) return { updated: 0 };
      conds.push(inArray(notifications.id, body.ids));
    }
    const rows = await db.update(notifications).set({ readAt: new Date() }).where(and(...conds)).returning({ id: notifications.id });
    return { updated: rows.length };
  });
}

const mutesBody = z.object({ mutes: z.array(z.string().max(40)).max(30) }).strict();

/** Each person chooses which notification types they receive. */
export async function setNotificationMutes(headers: Headers, raw: unknown) {
  const body = mutesBody.parse(raw);
  const mutes = [...new Set(body.mutes.filter((m) => m in NOTIFICATION_TYPES))];
  const { userId, orgId } = await requireActiveOrg(headers);
  return withTenantDb(orgId, async (db) => {
    await requireMember(db, userId);
    const [m] = await db.select({ id: members.id }).from(members).where(eq(members.userId, userId)).limit(1);
    if (!m) throw new ApiError(403, "NOT_A_MEMBER", "Vous n’êtes pas membre de cette organisation.");
    await db
      .insert(memberControls)
      .values({ memberId: m.id, orgId, notificationMutes: mutes, updatedBy: userId })
      .onConflictDoUpdate({ target: memberControls.memberId, set: { notificationMutes: mutes, updatedAt: new Date() } });
    return { mutes };
  });
}

// ---------------------------------------------------------------------------
// API: Web Push subscriptions
// ---------------------------------------------------------------------------

const subscribeBody = z
  .object({
    endpoint: z.string().url().max(1000),
    keys: z.object({ p256dh: z.string().min(10).max(200), auth: z.string().min(4).max(100) }),
  })
  .passthrough();

export function pushPublicKey() {
  return { publicKey: process.env.VAPID_PUBLIC_KEY ?? null, available: pushConfigured() };
}

export async function subscribePush(headers: Headers, raw: unknown) {
  const body = subscribeBody.parse(raw);
  if (!/^https:\/\//.test(body.endpoint)) throw new ApiError(400, "INVALID_ENDPOINT", "Abonnement push invalide.");
  const { userId, orgId } = await requireActiveOrg(headers);
  const ua = headers.get("user-agent")?.slice(0, 300) ?? null;
  await withTenantDb(orgId, async (db) => {
    await requireMember(db, userId);
    await db
      .insert(pushSubscriptions)
      .values({ id: uuidv7(), orgId, userId, endpoint: body.endpoint, p256dh: body.keys.p256dh, auth: body.keys.auth, userAgent: ua })
      .onConflictDoUpdate({
        target: [pushSubscriptions.orgId, pushSubscriptions.endpoint],
        set: { userId, p256dh: body.keys.p256dh, auth: body.keys.auth, userAgent: ua },
      });
  });
  return { ok: true };
}

export async function unsubscribePush(headers: Headers, raw: unknown) {
  const body = z.object({ endpoint: z.string().max(1000) }).parse(raw);
  const { userId, orgId } = await requireActiveOrg(headers);
  await withTenantDb(orgId, (db) =>
    db.delete(pushSubscriptions).where(and(eq(pushSubscriptions.endpoint, body.endpoint), eq(pushSubscriptions.userId, userId))),
  );
  return { ok: true };
}

/** "Test" button: sends a notification to myself (bell + push). */
export async function testNotification(headers: Headers) {
  const { userId, orgId } = await requireActiveOrg(headers);
  const n = await withTenantDb(orgId, async (db) => {
    await requireMember(db, userId);
    return notify(db, {
      orgId,
      type: "team.changed",
      title: "🔔 Notifications activées",
      body: "Vous recevrez ici les alertes de votre entreprise.",
      link: "/post-auth",
      userIds: [userId],
    });
  });
  return { ok: true, recipients: n, push: pushConfigured() };
}

// ---------------------------------------------------------------------------
// Client-reported events (offline sales rejected at sync time)
// ---------------------------------------------------------------------------

const syncFailedBody = z
  .object({
    count: z.number().int().min(1).max(500),
    reason: z.string().trim().min(1).max(300),
  })
  .strict();

export async function reportSyncFailure(headers: Headers, raw: unknown) {
  const body = syncFailedBody.parse(raw);
  const { userId, orgId } = await requireActiveOrg(headers);
  return withTenantDb(orgId, async (db) => {
    await requireMember(db, userId);
    const title = `${body.count} vente(s) hors-ligne refusée(s)`;
    await notify(db, { orgId, type: "sync.failed", title, body: body.reason, link: "/sales", userIds: [userId] });
    await notify(db, { orgId, type: "sync.failed", title, body: body.reason, link: "/admin", permission: "members.invite", excludeUserId: userId });
    return { ok: true };
  });
}

// ---------------------------------------------------------------------------
// Daily alerts (no cron needed): expiring / expired lots with stock.
// ---------------------------------------------------------------------------

const dailyDone = new Map<string, string>();

async function ensureDailyAlerts(db: TenantDb, orgId: string) {
  const day = new Date().toISOString().slice(0, 10);
  // Cheap per-instance memo: the daily scans run at most once per org per day
  // (dedupeKey makes a second instance harmless).
  if (dailyDone.get(orgId) === day) return;
  dailyDone.set(orgId, day);
  for (const scan of [dailyLotAlerts, dailyCreditAlerts, dailyVaultAlerts]) {
    // Each scan in its own savepoint: one failing never hides the others.
    await db.execute(sql`SAVEPOINT vanny_scan`);
    try {
      await scan(db, orgId, day);
      await db.execute(sql`RELEASE SAVEPOINT vanny_scan`);
    } catch (e) {
      await db.execute(sql`ROLLBACK TO SAVEPOINT vanny_scan`).catch(() => undefined);
      console.error("[daily-alerts] skipped:", e instanceof Error ? e.message : e);
    }
  }
}

async function dailyLotAlerts(db: TenantDb, orgId: string, day: string) {
  const { rows } = await db.execute(sql`
    SELECT b.id, b.lot_number, b.expires_on::text AS expires_on, p.name,
           (b.expires_on - CURRENT_DATE) AS days_left
    FROM product_batches b
    JOIN products p ON p.id = b.product_id
    WHERE b.expires_on IS NOT NULL AND b.blocked_at IS NULL
      AND b.expires_on <= CURRENT_DATE + 30
      AND (SELECT COALESCE(SUM(m.qty_delta), 0) FROM stock_movements m WHERE m.batch_id = b.id) > 0
    ORDER BY b.expires_on
    LIMIT 20`);
  const lots = rows as Array<{ id: string; lot_number: string; expires_on: string; name: string; days_left: number }>;
  if (lots.length === 0) return;
  const expired = lots.filter((l) => Number(l.days_left) < 0).length;
  const first = lots[0]!;
  await notifySafe(db, {
    orgId,
    type: "batch.expiring",
    title: expired > 0 ? `${expired} lot(s) périmé(s) encore en stock` : `${lots.length} lot(s) expirent sous 30 jours`,
    body: `${first.name} — lot ${first.lot_number} (${first.expires_on})${lots.length > 1 ? ` et ${lots.length - 1} autre(s)` : ""}. Retirez-les ou vendez-les en priorité.`,
    link: "/admin?section=stock",
    permission: "inventory.adjust",
    dedupeKey: `batch.expiring:${day}`,
  });
}

/** 0028 — RELANCES: overdue credit sales + payment promises due today. */
async function dailyCreditAlerts(db: TenantDb, orgId: string, day: string) {
  const { rows } = await db.execute(sql`
    WITH org AS (
      SELECT credit_days_default AS days, COALESCE(NULLIF(timezone, ''), 'Africa/Kinshasa') AS tz FROM organizations WHERE id = ${orgId}::uuid
    ), open_credit AS (
      SELECT s.id, s.currency::text AS currency,
             s.total_minor - s.discount_minor
               - COALESCE((SELECT SUM(p.amount_minor) FROM receivable_payments p WHERE p.sale_id = s.id AND p.org_id = s.org_id), 0) AS due,
             COALESCE(s.credit_due_on, ((s.created_at AT TIME ZONE org.tz)::date + org.days)) AS due_on,
             (now() AT TIME ZONE org.tz)::date AS today,
             (SELECT r.promised_on FROM receivable_reminders r WHERE r.sale_id = s.id AND r.org_id = s.org_id AND r.promised_on IS NOT NULL
                ORDER BY r.created_at DESC LIMIT 1) AS promised_on
      FROM sales s CROSS JOIN org
      WHERE s.org_id = ${orgId}::uuid AND s.status = 'completed' AND s.payment_method = 'credit' AND s.customer_id IS NOT NULL
    )
    SELECT currency,
           COUNT(*) FILTER (WHERE due_on < today AND (promised_on IS NULL OR promised_on < today))::int AS late,
           COALESCE(SUM(due) FILTER (WHERE due_on < today AND (promised_on IS NULL OR promised_on < today)), 0)::bigint AS late_due,
           COUNT(*) FILTER (WHERE promised_on = today)::int AS promised_today
    FROM open_credit WHERE due > 0
    GROUP BY currency`);
  const list = rows as Array<{ currency: string; late: number; late_due: number | string; promised_today: number }>;
  const late = list.reduce((n, r) => n + Number(r.late), 0);
  const promised = list.reduce((n, r) => n + Number(r.promised_today), 0);
  if (late === 0 && promised === 0) return;
  const amounts = list.filter((r) => Number(r.late_due) > 0).map((r) => money(Number(r.late_due), r.currency)).join(" + ");
  const parts: string[] = [];
  if (late > 0) parts.push(`${amounts} à récupérer.`);
  if (promised > 0) parts.push(`${promised} client(s) ont promis de payer aujourd'hui.`);
  parts.push("Ouvrez Clients pour relancer en un clic sur WhatsApp.");
  await notifySafe(db, {
    orgId,
    type: "credit.overdue",
    title: late > 0 ? `${late} crédit(s) client en retard` : `${promised} promesse(s) de paiement aujourd'hui`,
    body: parts.join(" "),
    link: "/admin?section=clients",
    permission: SUPERVISORS,
    dedupeKey: `credit.overdue:${day}`,
  });
}

/** 0028 — COFFRE: obligations overdue or due within 3 days. */
async function dailyVaultAlerts(db: TenantDb, orgId: string, day: string) {
  const { rows } = await db.execute(sql`
    SELECT title, currency, (amount_minor - paid_minor)::bigint AS remaining, due_at::date::text AS due_on,
           (due_at < now()) AS late
    FROM vault_obligations
    WHERE org_id = ${orgId}::uuid AND status <> 'paid' AND due_at IS NOT NULL AND due_at <= now() + interval '3 days'
    ORDER BY due_at
    LIMIT 20`);
  const list = rows as Array<{ title: string; currency: string; remaining: number | string; due_on: string; late: boolean }>;
  if (list.length === 0) return;
  const late = list.filter((o) => o.late).length;
  const first = list[0]!;
  await notifySafe(db, {
    orgId,
    type: "vault.due",
    title: late > 0 ? `${late} facture(s) du coffre en retard` : `${list.length} facture(s) à payer sous 3 jours`,
    body: `${first.title} — reste ${vaultMoney(Number(first.remaining), first.currency)} (échéance ${first.due_on.split("-").reverse().join("/")})${list.length > 1 ? ` et ${list.length - 1} autre(s)` : ""}.`,
    link: "/admin?section=vault",
    permission: ["vault.manage", "vault.deposit"],
    dedupeKey: `vault.due:${day}`,
  });
}

/** The vault stores amounts with 2 decimals in BOTH currencies (see vault-panel). */
function vaultMoney(minor: number, currency: string) {
  const s = new Intl.NumberFormat("fr-FR", { maximumFractionDigits: 2 }).format(minor / 100);
  return `${s.replace(/\u202f|\u00a0/g, " ")} ${currency}`;
}

// ---------------------------------------------------------------------------
// Business helpers used by producers (sales, cash, members)
// ---------------------------------------------------------------------------

/** "198 000 CDF" / "12,50 USD" — for notification texts. */
export function money(minor: number, currency: string) {
  const exp = currency in CURRENCY_EXPONENTS ? CURRENCY_EXPONENTS[currency as keyof typeof CURRENCY_EXPONENTS] : 2;
  const major = minor / 10 ** exp;
  const s = new Intl.NumberFormat("fr-FR", { maximumFractionDigits: exp }).format(major);
  return `${s.replace(/\u202f|\u00a0/g, " ")} ${currency}`;
}

/** People who supervise a branch: owner/admin always, manager/accountant of that branch. */
export const SUPERVISORS: Permission[] = ["members.invite", "reports.view"];

/**
 * After stock went DOWN for these products in this branch: alert once per
 * product/branch/day when the threshold is crossed (or stock runs out).
 */
export async function notifyLowStock(
  db: TenantDb,
  orgId: string,
  branchId: string,
  decreases: Array<{ productId: string; qtyDelta: number }>,
) {
  const byProduct = new Map<string, number>();
  for (const d of decreases) if (d.qtyDelta < 0) byProduct.set(d.productId, (byProduct.get(d.productId) ?? 0) + d.qtyDelta);
  if (byProduct.size === 0) return;
  const ids = [...byProduct.keys()];
  const { rows } = await db.execute(sql`
    SELECT p.id, p.name, p.low_stock_threshold AS threshold,
           COALESCE((SELECT SUM(m.qty_delta) FROM stock_movements m WHERE m.product_id = p.id AND m.branch_id = ${branchId}), 0)::bigint AS qty
    FROM products p
    WHERE p.id IN (${sql.join(ids.map((i) => sql`${i}::uuid`), sql`, `)})
      AND p.low_stock_threshold IS NOT NULL`);
  const day = new Date().toISOString().slice(0, 10);
  for (const r of rows as Array<{ id: string; name: string; threshold: number; qty: number | string }>) {
    const after = Number(r.qty);
    const before = after - (byProduct.get(r.id) ?? 0);
    const threshold = Number(r.threshold);
    const out = after <= 0 && before > 0;
    const crossed = after < threshold && before >= threshold;
    if (!out && !crossed) continue;
    await notifySafe(db, {
      orgId,
      type: "stock.low",
      title: out ? `Rupture : ${r.name}` : `Stock bas : ${r.name}`,
      body: out ? "Plus aucune unité en stock dans cette succursale." : `Il reste ${after} (seuil ${threshold}). Pensez à réapprovisionner.`,
      link: "/admin?section=stock",
      permission: ["inventory.adjust", "members.invite"],
      branchId,
      dedupeKey: `stock.low:${r.id}:${branchId}:${out ? "out" : "low"}:${day}`,
    });
  }
}
