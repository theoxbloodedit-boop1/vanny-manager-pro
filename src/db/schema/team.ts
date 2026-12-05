import { customType, index, integer, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { organizations } from "./org";
import { members, users } from "./auth";
import { tenantIsolationPolicy } from "./rls";

/**
 * 0023 — Team controls, notifications, Web Push and team chat.
 * All tables are tenant data (org_id + RLS FORCE, migration 0023).
 */

/** One optional row per member. No row = active member, role defaults only. */
export const memberControls = pgTable(
  "member_controls",
  {
    memberId: text("member_id").primaryKey().references(() => members.id, { onDelete: "cascade" }),
    orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    /** active | suspended | removed — removed keeps history, blocks every action. */
    status: text("status").notNull().default("active"),
    statusReason: text("status_reason"),
    /** Delegable permissions added on top of the role (Owner decision). */
    permissionGrants: text("permission_grants").array().notNull().default(sql`'{}'::text[]`),
    /** Permissions removed from the role for this person. */
    permissionDenies: text("permission_denies").array().notNull().default(sql`'{}'::text[]`),
    /** Notification types this person does not want. */
    notificationMutes: text("notification_mutes").array().notNull().default(sql`'{}'::text[]`),
    updatedBy: text("updated_by"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("member_controls_org_idx").on(t.orgId), tenantIsolationPolicy(t.orgId)],
).enableRLS();

export const notifications = pgTable(
  "notifications",
  {
    id: uuid("id").primaryKey(),
    orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    recipientUserId: text("recipient_user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    type: text("type").notNull(),
    title: text("title").notNull(),
    body: text("body"),
    link: text("link"),
    dedupeKey: text("dedupe_key"),
    readAt: timestamp("read_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("notifications_recipient_idx").on(t.orgId, t.recipientUserId, t.createdAt),
    uniqueIndex("notifications_dedupe_uq").on(t.orgId, t.recipientUserId, t.dedupeKey).where(sql`${t.dedupeKey} IS NOT NULL`),
    tenantIsolationPolicy(t.orgId),
  ],
).enableRLS();

export const pushSubscriptions = pgTable(
  "push_subscriptions",
  {
    id: uuid("id").primaryKey(),
    orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    endpoint: text("endpoint").notNull(),
    p256dh: text("p256dh").notNull(),
    auth: text("auth").notNull(),
    userAgent: text("user_agent"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("push_subscriptions_endpoint_uq").on(t.orgId, t.endpoint),
    index("push_subscriptions_user_idx").on(t.orgId, t.userId),
    tenantIsolationPolicy(t.orgId),
  ],
).enableRLS();

export const chatMessages = pgTable(
  "chat_messages",
  {
    id: uuid("id").primaryKey(),
    orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    channel: text("channel").notNull(),
    senderUserId: text("sender_user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    senderName: text("sender_name").notNull(),
    body: text("body").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("chat_messages_channel_idx").on(t.orgId, t.channel, t.createdAt), tenantIsolationPolicy(t.orgId)],
).enableRLS();

export const chatReads = pgTable(
  "chat_reads",
  {
    orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    channel: text("channel").notNull(),
    lastReadAt: timestamp("last_read_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.orgId, t.userId, t.channel] }), tenantIsolationPolicy(t.orgId)],
).enableRLS();

/** Raw bytes (PostgreSQL bytea) — node-postgres returns a Buffer. */
const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType() {
    return "bytea";
  },
});

/**
 * 0025 — chat attachment (photo, voice note, file). One per message; bytes are
 * never part of the message list, they are served one by one after the same
 * channel check (see server/chat-attachments.ts). Append-only (DB trigger).
 */
export const chatAttachments = pgTable(
  "chat_attachments",
  {
    id: uuid("id").primaryKey(),
    orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    messageId: uuid("message_id").notNull().unique().references(() => chatMessages.id, { onDelete: "cascade" }),
    channel: text("channel").notNull(),
    /** image | audio | file */
    kind: text("kind").notNull(),
    /** MIME detected from the bytes — never the client's label. */
    mime: text("mime").notNull(),
    fileName: text("file_name").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    durationSec: integer("duration_sec"),
    data: bytea("data").notNull(),
    createdBy: text("created_by").notNull().references(() => users.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("chat_attachments_org_idx").on(t.orgId, t.createdAt), tenantIsolationPolicy(t.orgId)],
).enableRLS();
