import { and, asc, desc, eq, gt, inArray, sql } from "drizzle-orm";
import * as z from "zod";
import { withTenantDb, type TenantDb } from "../db/tenant";
import { members } from "../db/schema/auth";
import { branchAccess, branches } from "../db/schema/org";
import { chatMessages, chatReads } from "../db/schema/team";
import { uuidv7 } from "../lib/uuid";
import { getAuth } from "../auth";
import { ApiError } from "./errors";
import { requireActiveOrg } from "./members";
import { notifySafe, requireMember } from "./notifications";
import { parseRoleList } from "./rbac/permissions";

/**
 * 0023 — TEAM CHAT. Channels:
 *   team                 — everyone in the company
 *   branch:<branchId>    — people with access to that branch (owners/admins always)
 *   dm:<userA>|<userB>   — private conversation between two members (sorted ids)
 * Messages are append-only (DB trigger). Unread = messages after my read marker.
 * Delivery: the app polls (a few seconds); a push notification is sent to
 * recipients who are not looking (Web Push, when configured).
 */

export function dmChannel(a: string, b: string) {
  return `dm:${[a, b].sort().join("|")}`;
}

interface Ctx {
  userId: string;
  orgId: string;
  isOwnerLike: boolean;
  branchIds: Set<string>;
}

async function context(db: TenantDb, userId: string, orgId: string): Promise<Ctx> {
  const m = await requireMember(db, userId);
  const roles = parseRoleList(m.role);
  const ba = await db.select({ branchId: branchAccess.branchId }).from(branchAccess).where(eq(branchAccess.userId, userId));
  return { userId, orgId, isOwnerLike: roles.includes("owner") || roles.includes("admin"), branchIds: new Set(ba.map((r) => r.branchId)) };
}

/** Throws unless the caller may read/write this channel. Returns DM peer if any. */
async function assertChannel(db: TenantDb, ctx: Ctx, channel: string): Promise<{ peer?: string }> {
  if (channel === "team") return {};
  if (channel.startsWith("branch:")) {
    const branchId = channel.slice(7);
    const [b] = await db.select({ id: branches.id }).from(branches).where(eq(branches.id, branchId)).limit(1);
    if (!b) throw new ApiError(404, "CHANNEL_NOT_FOUND", "Discussion introuvable.");
    if (!ctx.isOwnerLike && !ctx.branchIds.has(branchId)) throw new ApiError(403, "FORBIDDEN", "Vous n’avez pas accès à cette succursale.");
    return {};
  }
  if (channel.startsWith("dm:")) {
    const ids = channel.slice(3).split("|");
    if (ids.length !== 2 || !ids.includes(ctx.userId) || dmChannel(ids[0]!, ids[1]!) !== channel) {
      throw new ApiError(403, "FORBIDDEN", "Conversation privée inaccessible.");
    }
    const peer = ids[0] === ctx.userId ? ids[1]! : ids[0]!;
    const rows = await db.select({ userId: members.userId }).from(members).where(eq(members.userId, peer)).limit(1);
    if (!rows[0]) throw new ApiError(404, "CHANNEL_NOT_FOUND", "Ce membre n’est plus dans l’équipe.");
    return { peer };
  }
  throw new ApiError(400, "INVALID_CHANNEL", "Discussion invalide.");
}

/** Channels I can see, with unread counts and last message. */
export async function listChannels(headers: Headers) {
  const { userId, orgId } = await requireActiveOrg(headers);
  const memberList = (await getAuth().api.listMembers({ query: { organizationId: orgId }, headers })) as {
    members: Array<{ user: { id: string; name: string } }>;
  };
  return withTenantDb(orgId, async (db) => {
    const ctx = await context(db, userId, orgId);
    const allBranches = await db.select({ id: branches.id, name: branches.name }).from(branches);
    const channels: Array<{ id: string; kind: "team" | "branch" | "dm"; name: string }> = [{ id: "team", kind: "team", name: "Toute l’équipe" }];
    for (const b of allBranches) {
      if (ctx.isOwnerLike || ctx.branchIds.has(b.id)) channels.push({ id: `branch:${b.id}`, kind: "branch", name: b.name });
    }
    for (const m of memberList.members) {
      if (m.user.id !== userId) channels.push({ id: dmChannel(userId, m.user.id), kind: "dm", name: m.user.name });
    }
    const ids = channels.map((c) => c.id);
    const reads = await db.select({ channel: chatReads.channel, at: chatReads.lastReadAt }).from(chatReads).where(and(eq(chatReads.userId, userId), inArray(chatReads.channel, ids)));
    const readAt = new Map(reads.map((r) => [r.channel, r.at]));
    const { rows } = await db.execute(sql`
      SELECT m.channel,
             max(m.created_at) AS last_at,
             (array_agg(m.body ORDER BY m.created_at DESC))[1] AS last_body,
             (array_agg(m.sender_name ORDER BY m.created_at DESC))[1] AS last_sender,
             count(*) FILTER (WHERE m.sender_user_id <> ${userId}
               AND m.created_at > COALESCE((SELECT r.last_read_at FROM chat_reads r WHERE r.user_id = ${userId} AND r.channel = m.channel), 'epoch'::timestamptz))::int AS unread
      FROM chat_messages m
      WHERE m.channel IN (${sql.join(ids.map((i) => sql`${i}`), sql`, `)})
      GROUP BY m.channel`);
    const stats = new Map((rows as Array<{ channel: string; last_at: string; last_body: string; last_sender: string; unread: number }>).map((r) => [r.channel, r]));
    const out = channels.map((c) => {
      const s = stats.get(c.id);
      return {
        ...c,
        unread: Number(s?.unread ?? 0),
        lastAt: s?.last_at ?? null,
        lastMessage: s ? `${s.last_sender} : ${s.last_body.slice(0, 80)}` : null,
        lastReadAt: readAt.get(c.id) ?? null,
      };
    });
    // DMs without any message are listed after, alphabetically.
    out.sort((a, b) => {
      if (a.kind === "team") return -1;
      if (b.kind === "team") return 1;
      if (!!a.lastAt !== !!b.lastAt) return a.lastAt ? -1 : 1;
      if (a.lastAt && b.lastAt) return String(b.lastAt).localeCompare(String(a.lastAt));
      return a.name.localeCompare(b.name, "fr");
    });
    return { channels: out, unread: out.reduce((n, c) => n + c.unread, 0) };
  });
}

export async function listMessages(headers: Headers, query: URLSearchParams) {
  const channel = query.get("channel") ?? "";
  const after = query.get("after");
  const { userId, orgId } = await requireActiveOrg(headers);
  return withTenantDb(orgId, async (db) => {
    const ctx = await context(db, userId, orgId);
    await assertChannel(db, ctx, channel);
    const base = db
      .select({ id: chatMessages.id, senderUserId: chatMessages.senderUserId, senderName: chatMessages.senderName, body: chatMessages.body, createdAt: chatMessages.createdAt })
      .from(chatMessages);
    const items = after
      ? await base.where(and(eq(chatMessages.channel, channel), gt(chatMessages.createdAt, new Date(after)))).orderBy(asc(chatMessages.createdAt)).limit(200)
      : (await base.where(eq(chatMessages.channel, channel)).orderBy(desc(chatMessages.createdAt)).limit(60)).reverse();
    return { items, me: userId };
  });
}

const sendBody = z.object({ channel: z.string().min(4).max(200), body: z.string().trim().min(1).max(2000) }).strict();

export async function sendMessage(headers: Headers, raw: unknown) {
  const body = sendBody.parse(raw);
  const auth = getAuth();
  const session = await auth.api.getSession({ headers });
  const senderName = session?.user?.name ?? "Membre";
  const { userId, orgId } = await requireActiveOrg(headers);
  return withTenantDb(orgId, async (db) => {
    const ctx = await context(db, userId, orgId);
    const { peer } = await assertChannel(db, ctx, body.channel);
    const id = uuidv7();
    const [row] = await db
      .insert(chatMessages)
      .values({ id, orgId, channel: body.channel, senderUserId: userId, senderName, body: body.body })
      .returning({ id: chatMessages.id, createdAt: chatMessages.createdAt });
    await markRead(db, orgId, userId, body.channel);
    // Notify (bell + push) — DM: the peer; branch: people of that branch; team: everyone.
    const preview = body.body.length > 120 ? `${body.body.slice(0, 117)}…` : body.body;
    const title = peer ? `💬 ${senderName}` : `💬 ${senderName} · ${body.channel === "team" ? "Équipe" : "Succursale"}`;
    if (peer) {
      await notifySafe(db, { orgId, type: "chat.message", title, body: preview, link: `/chat?c=${encodeURIComponent(body.channel)}`, userIds: [peer], pushOnly: true });
    } else {
      const branchId = body.channel.startsWith("branch:") ? body.channel.slice(7) : undefined;
      await notifySafe(db, {
        orgId,
        type: "chat.message",
        title,
        body: preview,
        link: `/chat?c=${encodeURIComponent(body.channel)}`,
        permission: ["sales.view", "inventory.view", "reports.view", "products.view"],
        ...(branchId ? { branchId } : {}),
        excludeUserId: userId,
        pushOnly: true,
      });
    }
    return { id: row!.id, createdAt: row!.createdAt };
  });
}

async function markRead(db: TenantDb, orgId: string, userId: string, channel: string) {
  await db
    .insert(chatReads)
    .values({ orgId, userId, channel, lastReadAt: new Date() })
    .onConflictDoUpdate({ target: [chatReads.orgId, chatReads.userId, chatReads.channel], set: { lastReadAt: new Date() } });
}

export async function readChannel(headers: Headers, raw: unknown) {
  const { channel } = z.object({ channel: z.string().min(4).max(200) }).parse(raw);
  const { userId, orgId } = await requireActiveOrg(headers);
  return withTenantDb(orgId, async (db) => {
    const ctx = await context(db, userId, orgId);
    await assertChannel(db, ctx, channel);
    await markRead(db, orgId, userId, channel);
    return { ok: true };
  });
}
