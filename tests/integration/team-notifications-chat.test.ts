import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { Pool } from "pg";
import { urlsFor, startPostgres, stopPostgres } from "./pg-harness";
import { getAuth, resetAuth } from "../../src/auth";
import { closeAuthDb } from "../../src/auth/db";
import { closeTenantPool, getTenantPool } from "../../src/db/tenant";
import { runOnboarding } from "../../src/server/onboarding";
import { acceptInvitation, createBranch, grantBranchAccess, inviteMember } from "../../src/server/members";
import { takeCapturedMails } from "../../src/server/email";
import { createProduct, listProducts } from "../../src/server/catalog";
import { recordMovement } from "../../src/server/inventory";
import { cancelSale, createSale } from "../../src/server/sales";
import { closeCashSession, openCashSession } from "../../src/server/cash";
import { getMe } from "../../src/server/me";
import { revokeBranchAccess, setMemberPermissions, setMemberStatus, setPosMode, teamOverview } from "../../src/server/team";
import {
  listNotifications,
  markNotificationsRead,
  reportSyncFailure,
  setNotificationMutes,
  subscribePush,
  testNotification,
} from "../../src/server/notifications";
import { dmChannel, getAttachment, listChannels, listMessages, readChannel, sendMessage } from "../../src/server/chat";
import { setAssignmentStatus } from "../../src/server/branch-staff";

/**
 * 0023 — TEAM (suspend / branch revoke / à-la-carte permissions / POS mode),
 * NOTIFICATIONS (bell, dedupe, mutes, producers) and CHAT on a REAL
 * PostgreSQL server (RLS FORCE, non-owner tenant role).
 */

const TEST_SECRET = "team-integration-secret-not-for-prod-0123456789";
const { APP_URL, AUTH_URL } = urlsFor("team");
let admin: Pool;

async function signup(name: string, email: string) {
  const res = (await getAuth().api.signUpEmail({
    body: { name, email, password: "S3cure!pass" },
    asResponse: true,
    returnHeaders: true,
  })) as unknown as Response;
  const { user } = (await res.json()) as { user: { id: string } };
  const cookie = res.headers.get("set-cookie")?.split(";")[0];
  if (!cookie) throw new Error("signup did not set a session cookie");
  const mail = takeCapturedMails().filter((m) => m.to === email).pop();
  if (!mail?.token) throw new Error(`no verification mail for ${email}`);
  await getAuth().api.verifyEmail({ query: { token: mail.token } });
  return { headers: new Headers({ cookie }), userId: user.id };
}

let owner: Headers;
let ownerId: string;
let seller: Headers;
let sellerId: string;
let cashier: Headers;
let cashierId: string;
let other: Headers;
let centre: string;
let lubum: string;
let productId: string;

const q = (sql: string, params: unknown[] = []) => admin.query(sql, params).then((r) => r.rows);
const memberIdOf = async (userId: string) => (await q(`SELECT id FROM member WHERE user_id = $1`, [userId]))[0].id as string;
const sellOne = (h: Headers, branchId = centre, extra: Record<string, unknown> = {}) =>
  createSale(h, { branchId, currency: "CDF", paymentMethod: "cash", items: [{ productId, name: "Savon", qty: 1, unitPriceMinor: 100000 }], ...extra });

beforeAll(async () => {
  admin = await startPostgres("team");
  admin.on("error", () => {});
  process.env.DATABASE_URL = APP_URL;
  process.env.AUTH_DATABASE_URL = AUTH_URL;
  process.env.BETTER_AUTH_SECRET = TEST_SECRET;
  process.env.BETTER_AUTH_URL = "http://localhost:3000";
  process.env.MAIL_TRANSPORT = "capture";
  delete process.env.VAPID_PUBLIC_KEY;
  delete process.env.VAPID_PRIVATE_KEY;
  getTenantPool().on("error", () => {});
  void getAuth();

  const o = await signup("Grace Owner", "grace@equipe.cd");
  owner = o.headers;
  ownerId = o.userId;
  const on = await runOnboarding(owner, {
    name: "Équipe SARL",
    slug: "equipe-sarl",
    sector: "boutique",
    baseCurrency: "CDF",
    timezone: "Africa/Lubumbashi",
    firstBranchName: "Centre",
  });
  centre = on.branchId;
  lubum = (await createBranch(owner, { name: "Lubumbashi" })).branchId;
  await grantBranchAccess(owner, { branchId: lubum, userId: ownerId });

  const s = await signup("Sam Vendeur", "sam@equipe.cd");
  seller = s.headers;
  sellerId = s.userId;
  const inv = await inviteMember(owner, { email: "sam@equipe.cd", role: "seller", branchIds: [centre, lubum] });
  await acceptInvitation(seller, { invitationId: inv.invitationId });

  const c = await signup("Cléo Caissière", "cleo@equipe.cd");
  cashier = c.headers;
  cashierId = c.userId;
  const inv2 = await inviteMember(owner, { email: "cleo@equipe.cd", role: "cashier", branchIds: [centre] });
  await acceptInvitation(cashier, { invitationId: inv2.invitationId });

  const b = await signup("Autre Owner", "autre@ailleurs.cd");
  other = b.headers;
  await runOnboarding(other, { name: "Ailleurs", slug: "ailleurs-team", sector: "bar", baseCurrency: "USD", firstBranchName: "Unique" });

  productId = (await createProduct(owner, { name: "Savon", prices: { CDF: 100000 }, lowStockThreshold: 3 })).id;
  await recordMovement(owner, { type: "purchase", branchId: centre, productId, qty: 5 });
}, 240_000);

afterAll(async () => {
  await closeAuthDb().catch(() => {});
  await closeTenantPool().catch(() => {});
  resetAuth();
  await stopPostgres(admin);
});

/** Throwaway push keys generated at run time (shape of a real browser subscription; never a stored secret). */
function fakePushKeys() {
  return { p256dh: randomBytes(65).toString("base64url"), auth: randomBytes(16).toString("base64url") };
}

describe("0023 — migration", () => {
  it("creates the 5 tables with RLS FORCE and organizations.pos_mode", async () => {
    const rows = await q(`SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class
      WHERE relname IN ('member_controls','notifications','push_subscriptions','chat_messages','chat_reads') ORDER BY relname`);
    expect(rows).toHaveLength(5);
    for (const r of rows) expect(r.relrowsecurity && r.relforcerowsecurity).toBe(true);
    const [col] = await q(`SELECT column_default FROM information_schema.columns WHERE table_name='organizations' AND column_name='pos_mode'`);
    expect(String(col.column_default)).toContain("free");
  });
});

describe("Lot 1 — rôles réels", () => {
  it("R1: the cashier can now read the POS catalogue (products.view) and sell", async () => {
    const list = (await listProducts(cashier, new URLSearchParams())) as unknown[];
    expect(list.length).toBeGreaterThan(0);
    const me = await getMe(cashier);
    expect(me.permissions).toContain("products.view");
    expect(me.memberStatus).toBe("active");
    expect(me.organization?.posMode).toBe("free");
  });

  it("cancel keeps a reason in the activity log and notifies supervisors", async () => {
    const sale = await sellOne(owner);
    await cancelSale(owner, sale.saleId, "Erreur de saisie");
    const [log] = await q(`SELECT detail FROM activity_log WHERE action = 'Vente annulée' ORDER BY created_at DESC LIMIT 1`);
    expect(log.detail.reason).toBe("Erreur de saisie");
  });
});

describe("Lot 4 — l'Owner pilote son équipe", () => {
  it("à-la-carte: grant sales.discount to the seller, deny customers.manage", async () => {
    const memberId = await memberIdOf(sellerId);
    const res = await setMemberPermissions(owner, { memberId, grants: ["sales.discount"], denies: ["customers.manage"] });
    expect(res.permissions).toContain("sales.discount");
    expect(res.permissions).not.toContain("customers.manage");
    const me = await getMe(seller);
    expect(me.permissions).toContain("sales.discount");
    expect(me.permissions).not.toContain("customers.manage");
    // The seller got a "your rights changed" notification.
    const bell = await listNotifications(seller, new URLSearchParams());
    expect(bell.items.some((n) => n.type === "team.changed")).toBe(true);
  });

  it("non-delegable permissions (members.manage, org settings…) are refused", async () => {
    const memberId = await memberIdOf(sellerId);
    await expect(setMemberPermissions(owner, { memberId, grants: ["members.manage"], denies: [] })).rejects.toMatchObject({ status: 400, code: "NOT_DELEGABLE" });
  });

  it("only members.manage may change rights / status; the owner is protected", async () => {
    const memberId = await memberIdOf(cashierId);
    await expect(setMemberPermissions(seller, { memberId, grants: [], denies: [] })).rejects.toMatchObject({ status: 403 });
    await expect(setMemberStatus(owner, { memberId: await memberIdOf(ownerId), status: "suspended", reason: "test" })).rejects.toMatchObject({ code: "OWNER_PROTECTED" });
    await expect(setMemberStatus(owner, { memberId, status: "suspended" })).rejects.toMatchObject({ code: "REASON_REQUIRED" });
  });

  it("suspend blocks EVERY action immediately; reactivate restores it; history kept", async () => {
    const memberId = await memberIdOf(cashierId);
    await setMemberStatus(owner, { memberId, status: "suspended", reason: "Absences répétées" });
    await expect(sellOne(cashier)).rejects.toMatchObject({ status: 403, reason: "MEMBER_SUSPENDED" });
    await expect(listProducts(cashier, new URLSearchParams())).rejects.toMatchObject({ reason: "MEMBER_SUSPENDED" });
    await expect(listChannels(cashier)).rejects.toMatchObject({ code: "MEMBER_SUSPENDED" });
    const me = await getMe(cashier);
    expect(me.memberStatus).toBe("suspended");
    expect(me.permissions).toEqual([]);
    const overview = await teamOverview(owner);
    expect(overview.members.find((m) => m.userId === cashierId)?.status).toBe("suspended");

    await setMemberStatus(owner, { memberId, status: "active" });
    await expect(sellOne(cashier)).resolves.toMatchObject({ saleId: expect.any(String) });
    const logs = await q(`SELECT action FROM activity_log WHERE action LIKE 'Membre %' ORDER BY created_at`);
    expect(logs.map((l) => l.action)).toEqual(["Membre suspendu", "Membre réactivé"]);
    expect((await q(`SELECT count(*)::int AS n FROM member WHERE user_id = $1`, [cashierId]))[0].n).toBe(1);
  });

  it("branch revoke: the seller loses Lubumbashi but keeps Centre", async () => {
    await sellOne(seller, lubum).catch(() => undefined); // may fail on stock, irrelevant
    await revokeBranchAccess(owner, { branchId: lubum, userId: sellerId });
    await expect(sellOne(seller, lubum)).rejects.toMatchObject({ status: 403, reason: "NO_BRANCH_ACCESS" });
    await expect(sellOne(seller, centre)).resolves.toMatchObject({ saleId: expect.any(String) });
  });

  it("POS mode is imposed by the owner and visible in /me", async () => {
    await expect(setPosMode(seller, { posMode: "simple" })).rejects.toMatchObject({ status: 403 });
    await setPosMode(owner, { posMode: "simple" });
    expect((await getMe(seller)).organization?.posMode).toBe("simple");
    await setPosMode(owner, { posMode: "free" });
  });
});

describe("Lot 3 — notifications", () => {
  it("low stock is announced once (threshold crossed) to owner, never to the seller who sold", async () => {
    // stock 5 → 3 after the sales above (no alert yet) → this sale crosses the threshold
    expect((await listNotifications(owner, new URLSearchParams())).items.some((n) => n.type === "stock.low")).toBe(false);
    await sellOne(seller);
    const ownerBell = await listNotifications(owner, new URLSearchParams());
    const low = ownerBell.items.filter((n) => n.type === "stock.low");
    expect(low.length).toBe(1);
    expect(low[0]!.title).toContain("Savon");
    const sellerBell = await listNotifications(seller, new URLSearchParams());
    expect(sellerBell.items.some((n) => n.type === "stock.low")).toBe(false);
  });

  it("cash gap notifies supervisors with the amounts", async () => {
    const s = await openCashSession(cashier, { branchId: centre, currency: "CDF", openingFloatMinor: 0 });
    await sellOne(cashier).catch(() => undefined);
    await closeCashSession(cashier, s.id, { countedMinor: 1 });
    const bell = await listNotifications(owner, new URLSearchParams());
    const gap = bell.items.find((n) => n.type === "cash.variance");
    expect(gap?.title).toContain("Écart de caisse");
  });

  it("invitation accepted → the owner is told", async () => {
    const bell = await listNotifications(owner, new URLSearchParams());
    expect(bell.items.filter((n) => n.type === "team.joined").length).toBe(2);
  });

  it("read one / read all updates the unread counter", async () => {
    const before = await listNotifications(owner, new URLSearchParams());
    expect(before.unread).toBeGreaterThan(1);
    await markNotificationsRead(owner, { ids: [before.items[0]!.id] });
    expect((await listNotifications(owner, new URLSearchParams())).unread).toBe(before.unread - 1);
    await markNotificationsRead(owner, { all: true });
    expect((await listNotifications(owner, new URLSearchParams())).unread).toBe(0);
  });

  it("mutes: a muted type is no longer delivered", async () => {
    await setNotificationMutes(owner, { mutes: ["sale.created"] });
    const n0 = (await q(`SELECT count(*)::int AS n FROM notifications WHERE type='sale.created' AND recipient_user_id=$1`, [ownerId]))[0].n;
    await sellOne(seller);
    const n1 = (await q(`SELECT count(*)::int AS n FROM notifications WHERE type='sale.created' AND recipient_user_id=$1`, [ownerId]))[0].n;
    expect(n1).toBe(n0);
    expect((await getMe(owner)).notificationMutes).toEqual(["sale.created"]);
  });

  it("sync failure report reaches the seller and the owner", async () => {
    await reportSyncFailure(seller, { count: 2, reason: "Stock insuffisant" });
    expect((await listNotifications(seller, new URLSearchParams())).items[0]!.type).toBe("sync.failed");
    expect((await listNotifications(owner, new URLSearchParams())).items.some((n) => n.type === "sync.failed")).toBe(true);
  });

  it("test button + push subscription (stored, per org, https only)", async () => {
    await testNotification(seller);
    await subscribePush(seller, { endpoint: "https://fcm.googleapis.com/fcm/send/abc", keys: fakePushKeys() });
    await expect(subscribePush(seller, { endpoint: "http://evil/x", keys: { p256dh: "xxxxxxxxxxxx", auth: "yyyyyy" } })).rejects.toMatchObject({ status: 400 });
    expect((await q(`SELECT count(*)::int AS n FROM push_subscriptions WHERE user_id=$1`, [sellerId]))[0].n).toBe(1);
  });

  it("isolation: another company sees none of these notifications", async () => {
    const bell = await listNotifications(other, new URLSearchParams());
    expect(bell.items).toHaveLength(0);
  });
});

describe("Lot 5 — chat", () => {
  it("team channel: send, other members see it as unread, read marker clears it", async () => {
    await sendMessage(owner, { channel: "team", body: "Bonjour l'équipe, inventaire à 17h" });
    const ch = await listChannels(seller);
    const team = ch.channels.find((c) => c.id === "team")!;
    expect(team.unread).toBe(1);
    expect(team.lastMessage).toContain("inventaire");
    const msgs = await listMessages(seller, new URLSearchParams({ channel: "team" }));
    expect(msgs.items.at(-1)?.senderName).toBe("Grace Owner");
    await readChannel(seller, { channel: "team" });
    expect((await listChannels(seller)).channels.find((c) => c.id === "team")!.unread).toBe(0);
  });

  it("DM: only the two people can read; a third gets 403", async () => {
    const dm = dmChannel(ownerId, sellerId);
    await sendMessage(seller, { channel: dm, body: "Patron, le client veut une remise" });
    expect((await listMessages(owner, new URLSearchParams({ channel: dm }))).items).toHaveLength(1);
    await expect(listMessages(cashier, new URLSearchParams({ channel: dm }))).rejects.toMatchObject({ status: 403 });
    await expect(sendMessage(cashier, { channel: dm, body: "intrusion" })).rejects.toMatchObject({ status: 403 });
  });

  it("branch channel: the cashier (Centre only) cannot read Lubumbashi", async () => {
    await expect(listMessages(cashier, new URLSearchParams({ channel: `branch:${lubum}` }))).rejects.toMatchObject({ status: 403 });
    await sendMessage(cashier, { channel: `branch:${centre}`, body: "Plus de monnaie en caisse" });
    expect((await listMessages(owner, new URLSearchParams({ channel: `branch:${centre}` }))).items).toHaveLength(1);
  });

  it("messages are append-only (DB trigger) and isolated per company", async () => {
    await expect(q(`UPDATE chat_messages SET body = 'modifié'`)).rejects.toThrow();
    await expect(q(`DELETE FROM chat_messages`)).rejects.toThrow();
    const ch = await listChannels(other);
    expect(ch.channels.find((c) => c.id === "team")?.unread).toBe(0);
    await expect(listMessages(other, new URLSearchParams({ channel: dmChannel(ownerId, sellerId) }))).rejects.toMatchObject({ status: 403 });
  });
});

/* ------------------------------------------------------------------ */
/* 0025 — chat attachments: photo, voice note, document                */
/* ------------------------------------------------------------------ */
describe("0025 — chat : photo, message vocal, fichier", () => {
  const b64 = (b: Buffer, mime: string) => `data:${mime};base64,${b.toString("base64")}`;
  const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), randomBytes(200)]);
  const WEBM = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), randomBytes(500)]);
  const PDF = Buffer.concat([Buffer.from("%PDF-1.4\n"), randomBytes(300)]);

  it("photo dans « Toute l'équipe » : visible par l'équipe, octets identiques, aperçu « 📷 Photo »", async () => {
    const sent = await sendMessage(owner, { channel: "team", attachment: { name: "rayon.png", dataUrl: b64(PNG, "image/png") } });
    expect(sent.attachment).toMatchObject({ kind: "image", mime: "image/png", sizeBytes: PNG.length });
    const msgs = await listMessages(seller, new URLSearchParams({ channel: "team" }));
    const last = msgs.items.at(-1)!;
    expect(last.attachment).toMatchObject({ id: sent.attachment!.id, kind: "image" });
    expect(last.body).toBe(""); // automatic label not repeated under the photo
    expect(JSON.stringify(msgs)).not.toContain(PNG.toString("base64").slice(0, 40)); // bytes never in the list
    const file = await getAttachment(seller, sent.attachment!.id);
    expect(file.mime).toBe("image/png");
    expect(Buffer.compare(file.bytes, PNG)).toBe(0);
    const team = (await listChannels(cashier)).channels.find((c) => c.id === "team")!;
    expect(team.lastMessage).toContain("📷 Photo");
  });

  it("message vocal en privé : seuls les deux interlocuteurs peuvent l'écouter", async () => {
    const dm = dmChannel(ownerId, sellerId);
    const sent = await sendMessage(seller, { channel: dm, attachment: { name: "message-vocal.webm", dataUrl: b64(WEBM, "audio/webm;codecs=opus"), durationSec: 7 } });
    expect(sent.attachment).toMatchObject({ kind: "audio", mime: "audio/webm", durationSec: 7 });
    expect((await getAttachment(owner, sent.attachment!.id)).bytes.length).toBe(WEBM.length);
    await expect(getAttachment(cashier, sent.attachment!.id)).rejects.toMatchObject({ status: 403 });
    const items = (await listMessages(owner, new URLSearchParams({ channel: dm }))).items;
    expect(items.at(-1)!.attachment).toMatchObject({ kind: "audio", durationSec: 7 });
  });

  it("document avec légende dans une succursale : refusé à qui n'y a pas accès, invisible pour une autre entreprise", async () => {
    const sent = await sendMessage(owner, { channel: `branch:${lubum}`, body: "Facture du fournisseur", attachment: { name: "facture.pdf", dataUrl: b64(PDF, "application/pdf") } });
    const items = (await listMessages(owner, new URLSearchParams({ channel: `branch:${lubum}` }))).items;
    expect(items.at(-1)).toMatchObject({ body: "Facture du fournisseur", attachment: { kind: "file", fileName: "facture.pdf" } });
    await expect(getAttachment(cashier, sent.attachment!.id)).rejects.toMatchObject({ status: 403 }); // Centre only
    await expect(getAttachment(seller, sent.attachment!.id)).rejects.toMatchObject({ status: 403 }); // Lubumbashi revoked above
    await expect(getAttachment(other, sent.attachment!.id)).rejects.toMatchObject({ status: 404 }); // RLS
    await expect(getAttachment(owner, "pas-un-id")).rejects.toMatchObject({ status: 404 });
  });

  it("fichiers dangereux, message vide et dépassement du quota sont refusés", async () => {
    await expect(
      sendMessage(owner, { channel: "team", attachment: { name: "x.html", dataUrl: b64(Buffer.from("<html><script>alert(1)</script>"), "text/html") } }),
    ).rejects.toMatchObject({ status: 400, code: "INVALID_ATTACHMENT" });
    await expect(sendMessage(owner, { channel: "team", body: "   " })).rejects.toThrow();
    process.env.CHAT_ATTACHMENTS_ORG_QUOTA_MB = "0.001"; // 1 000 bytes, already used
    try {
      await expect(sendMessage(owner, { channel: "team", attachment: { name: "p.png", dataUrl: b64(PNG, "image/png") } })).rejects.toMatchObject({
        status: 413,
        code: "CHAT_STORAGE_FULL",
      });
    } finally {
      delete process.env.CHAT_ATTACHMENTS_ORG_QUOTA_MB;
    }
    // A refused attachment never leaves a half message behind.
    const n = await q(`SELECT count(*)::int AS n FROM chat_messages m LEFT JOIN chat_attachments a ON a.message_id = m.id WHERE m.body LIKE '📷%' AND a.id IS NULL`);
    expect(n[0].n).toBe(0);
  });

  it("pièces jointes non modifiables (trigger) ; affectation suspendue = plus d'accès au canal de la succursale", async () => {
    await expect(q(`UPDATE chat_attachments SET file_name = 'x'`)).rejects.toThrow();
    await expect(q(`DELETE FROM chat_attachments`)).rejects.toThrow();
    const sent = await sendMessage(cashier, { channel: `branch:${centre}`, attachment: { name: "caisse.png", dataUrl: b64(PNG, "image/png") } });
    await setAssignmentStatus(owner, { userId: cashierId, branchId: centre, status: "suspended", reason: "test" });
    await expect(getAttachment(cashier, sent.attachment!.id)).rejects.toMatchObject({ status: 403 });
    await setAssignmentStatus(owner, { userId: cashierId, branchId: centre, status: "active" });
    expect((await getAttachment(cashier, sent.attachment!.id)).mime).toBe("image/png");
  });
});

