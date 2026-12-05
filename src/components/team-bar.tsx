"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  Banknote,
  Bell,
  BellRing,
  Boxes,
  CheckCheck,
  MessageCircle,
  PackageX,
  ShieldAlert,
  ShoppingCart,
  UserPlus,
  WifiOff,
  X,
  type LucideIcon,
  LifeBuoy,
} from "lucide-react";
import Link from "next/link";
import { OFFICIAL_WHATSAPP, whatsappLink } from "@/lib/contact";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { getJson, postJson } from "@/lib/http-client";

/**
 * 0023 — TEAM BAR: the bell (dashboard notifications), Shopify-style toasts on
 * screen, phone/computer push activation, and the chat button with unread
 * badge. Mounted in every space (admin, vendeur, point de vente, chat).
 *
 * Delivery: polling every 15 s while the tab is visible (Vercel has no
 * persistent realtime) + Web Push when the app is closed.
 */

export interface NotificationItem {
  id: string;
  type: string;
  title: string;
  body: string | null;
  link: string | null;
  readAt: string | null;
  createdAt: string;
}
interface Bell {
  items: NotificationItem[];
  unread: number;
  pushAvailable: boolean;
}

const ICONS: Record<string, LucideIcon> = {
  "sale.created": ShoppingCart,
  "sale.cancelled": AlertTriangle,
  "sale.credit": Banknote,
  "stock.low": PackageX,
  "batch.expiring": Boxes,
  "cash.variance": Banknote,
  "sync.failed": WifiOff,
  "team.joined": UserPlus,
  "team.changed": ShieldAlert,
  "chat.message": MessageCircle,
  "credit.overdue": Banknote,
  "vault.due": AlertTriangle,
};
const TONE: Record<string, string> = {
  "sale.cancelled": "bg-warning-soft text-warning",
  "stock.low": "bg-warning-soft text-warning",
  "credit.overdue": "bg-warning-soft text-warning",
  "vault.due": "bg-warning-soft text-warning",
  "batch.expiring": "bg-warning-soft text-warning",
  "cash.variance": "bg-warning-soft text-warning",
  "sync.failed": "bg-accent-soft text-accent",
  "sale.created": "bg-success-soft text-success",
};

function ago(iso: string, now: number) {
  const s = Math.max(0, Math.round((now - new Date(iso).getTime()) / 1000));
  if (s < 60) return "à l’instant";
  if (s < 3600) return `il y a ${Math.round(s / 60)} min`;
  if (s < 86400) return `il y a ${Math.round(s / 3600)} h`;
  return new Date(iso).toLocaleDateString("fr-FR", { day: "2-digit", month: "short" });
}

/** Polls only while the page is visible; returns the current visibility. */
function useVisible() {
  const [visible, setVisible] = useState(true);
  useEffect(() => {
    const on = () => setVisible(document.visibilityState === "visible");
    document.addEventListener("visibilitychange", on);
    return () => document.removeEventListener("visibilitychange", on);
  }, []);
  return visible;
}

function urlBase64ToUint8Array(base64: string) {
  const padding = "=".repeat((4 - (base64.length % 4)) % 4);
  const b64 = (base64 + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(b64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

type PushState = "unsupported" | "unavailable" | "default" | "granted" | "denied" | "working";

/** Subscribe THIS device to Web Push (asks the browser permission). */
export function usePush() {
  const [state, setState] = useState<PushState>("default");
  const [subscribed, setSubscribed] = useState(false);

  useEffect(() => {
    let alive = true;
    (async () => {
      if (typeof window === "undefined" || !("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) {
        if (alive) setState("unsupported");
        return;
      }
      const key = await getJson<{ publicKey: string | null; available: boolean }>("/api/push/key").catch(() => null);
      if (!alive) return;
      if (!key?.available) {
        setState("unavailable");
        return;
      }
      setState(Notification.permission === "granted" ? "granted" : Notification.permission === "denied" ? "denied" : "default");
      const reg = await navigator.serviceWorker.getRegistration();
      const sub = await reg?.pushManager.getSubscription();
      if (alive) setSubscribed(!!sub);
    })();
    return () => {
      alive = false;
    };
  }, []);

  const enable = useCallback(async () => {
    setState("working");
    try {
      const key = await getJson<{ publicKey: string | null }>("/api/push/key");
      if (!key.publicKey) throw new Error("Notifications push non configurées");
      const permission = await Notification.requestPermission();
      if (permission !== "granted") {
        setState(permission === "denied" ? "denied" : "default");
        return false;
      }
      const reg = (await navigator.serviceWorker.getRegistration()) ?? (await navigator.serviceWorker.register("/sw.js"));
      await navigator.serviceWorker.ready;
      const sub =
        (await reg.pushManager.getSubscription()) ??
        (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlBase64ToUint8Array(key.publicKey) }));
      await postJson("/api/push/subscribe", sub.toJSON());
      setSubscribed(true);
      setState("granted");
      await postJson("/api/notifications/test", {}).catch(() => undefined);
      return true;
    } catch {
      setState(typeof Notification !== "undefined" && Notification.permission === "denied" ? "denied" : "default");
      return false;
    }
  }, []);

  return { state, subscribed, enable };
}

interface Toast {
  id: string;
  item: NotificationItem;
}

export function NotificationBell({ compact = false }: { compact?: boolean }) {
  const router = useRouter();
  const qc = useQueryClient();
  const visible = useVisible();
  const [open, setOpen] = useState(false);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [now, setNow] = useState(0);
  const seen = useRef<Set<string> | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const push = usePush();

  const bell = useQuery({
    queryKey: ["notifications"],
    queryFn: () => getJson<Bell>("/api/notifications?limit=30"),
    refetchInterval: visible ? 15_000 : false,
    refetchOnWindowFocus: true,
    retry: false,
    staleTime: 5_000,
  });

  // New unread items since the last poll → on-screen toast (not on first load).
  useEffect(() => {
    const items = bell.data?.items;
    if (!items) return;
    if (seen.current === null) {
      seen.current = new Set(items.map((i) => i.id));
      return;
    }
    const fresh = items.filter((i) => !i.readAt && !seen.current!.has(i.id));
    for (const i of items) seen.current.add(i.id);
    if (fresh.length === 0) return;
    const add = fresh.slice(0, 3).map((item) => ({ id: item.id, item }));
    const timer = window.setTimeout(() => setToasts((t) => [...add, ...t].slice(0, 4)), 0);
    return () => window.clearTimeout(timer);
  }, [bell.data]);

  // Auto-dismiss toasts after 7 s.
  useEffect(() => {
    if (toasts.length === 0) return;
    const timer = window.setTimeout(() => setToasts((t) => t.slice(0, -1)), 7000);
    return () => window.clearTimeout(timer);
  }, [toasts]);

  // Relative times refresh once a minute (no Date.now() during render).
  useEffect(() => {
    const tick = () => setNow(Date.now());
    const first = window.setTimeout(tick, 0);
    const timer = window.setInterval(tick, 60_000);
    return () => {
      window.clearTimeout(first);
      window.clearInterval(timer);
    };
  }, []);

  // Close on outside click / Escape.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (panelRef.current && !panelRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  async function markRead(ids: string[] | "all") {
    await postJson("/api/notifications/read", ids === "all" ? { all: true } : { ids }).catch(() => undefined);
    await qc.invalidateQueries({ queryKey: ["notifications"] });
  }

  function openItem(item: NotificationItem) {
    setOpen(false);
    setToasts((t) => t.filter((x) => x.id !== item.id));
    if (!item.readAt) void markRead([item.id]);
    if (item.link) router.push(item.link);
  }

  const unread = bell.data?.unread ?? 0;
  const items = bell.data?.items ?? [];

  return (
    <div className="relative" ref={panelRef}>
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className={`relative flex items-center justify-center rounded-control border border-border bg-surface-raised text-foreground transition-colors hover:bg-surface ${compact ? "size-9" : "size-10"}`}
        aria-label={unread > 0 ? `Notifications : ${unread} non lue(s)` : "Notifications"}
        aria-expanded={open}
        data-testid="notification-bell"
      >
        {unread > 0 ? <BellRing className="size-4.5 text-primary" aria-hidden /> : <Bell className="size-4.5" aria-hidden />}
        {unread > 0 && (
          <span className="absolute -right-1.5 -top-1.5 flex min-w-5 items-center justify-center rounded-full bg-accent px-1 text-[0.65rem] font-extrabold leading-5 text-white">
            {unread > 99 ? "99+" : unread}
          </span>
        )}
      </button>

      {open && (
        <div
          role="dialog"
          aria-label="Notifications"
          className="absolute right-0 top-12 z-50 w-[min(92vw,24rem)] overflow-hidden rounded-card border border-border bg-surface-raised shadow-float"
        >
          <div className="flex items-center justify-between border-b border-border px-4 py-3">
            <p className="text-sm font-extrabold">Notifications</p>
            {unread > 0 && (
              <button type="button" onClick={() => void markRead("all")} className="flex items-center gap-1 text-xs font-semibold text-primary hover:underline">
                <CheckCheck className="size-3.5" aria-hidden /> Tout marquer comme lu
              </button>
            )}
          </div>

          {push.state !== "unsupported" && push.state !== "unavailable" && !(push.state === "granted" && push.subscribed) && (
            <div className="border-b border-border bg-primary-faint px-4 py-3">
              {push.state === "denied" ? (
                <p className="text-xs text-muted-foreground">
                  Les notifications sont bloquées pour ce site. Autorisez-les dans les réglages du navigateur (icône 🔒 à côté de l’adresse).
                </p>
              ) : (
                <div className="flex items-center justify-between gap-3">
                  <p className="text-xs text-muted-foreground">Recevez les alertes sur ce téléphone ou cet ordinateur, même appli fermée.</p>
                  <button
                    type="button"
                    onClick={() => void push.enable()}
                    disabled={push.state === "working"}
                    className="shrink-0 rounded-control bg-primary px-3 py-1.5 text-xs font-bold text-white disabled:opacity-60"
                  >
                    {push.state === "working" ? "…" : "Activer"}
                  </button>
                </div>
              )}
            </div>
          )}

          <ul className="max-h-[60vh] divide-y divide-border overflow-y-auto">
            {bell.isError && <li className="p-4 text-sm text-muted-foreground">Notifications indisponibles pour le moment.</li>}
            {!bell.isError && items.length === 0 && (
              <li className="p-6 text-center text-sm text-muted-foreground">Aucune notification pour l’instant.</li>
            )}
            {items.map((n) => {
              const Icon = ICONS[n.type] ?? Bell;
              return (
                <li key={n.id}>
                  <button
                    type="button"
                    onClick={() => openItem(n)}
                    className={`flex w-full items-start gap-3 px-4 py-3 text-left transition-colors hover:bg-surface ${n.readAt ? "" : "bg-primary-faint/60"}`}
                  >
                    <span className={`mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-full ${TONE[n.type] ?? "bg-primary-soft text-primary"}`}>
                      <Icon className="size-4" aria-hidden />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className={`block text-sm ${n.readAt ? "font-medium" : "font-bold"}`}>{n.title}</span>
                      {n.body && <span className="mt-0.5 block text-xs leading-5 text-muted-foreground">{n.body}</span>}
                      <span className="mt-1 block text-[0.65rem] text-muted-foreground">{now ? ago(n.createdAt, now) : ""}</span>
                    </span>
                    {!n.readAt && <span className="mt-2 size-2 shrink-0 rounded-full bg-primary" aria-label="non lue" />}
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {/* Shopify-style on-screen toasts */}
      <div className="pointer-events-none fixed bottom-4 right-4 z-[60] flex w-[min(92vw,22rem)] flex-col gap-2" aria-live="polite">
        {toasts.map(({ id, item }) => {
          const Icon = ICONS[item.type] ?? Bell;
          return (
            <div key={id} className="pointer-events-auto flex items-start gap-3 rounded-card border border-border bg-foreground p-3 text-background shadow-float" role="status">
              <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-full bg-background/15">
                <Icon className="size-4" aria-hidden />
              </span>
              <button type="button" onClick={() => openItem(item)} className="min-w-0 flex-1 text-left">
                <span className="block text-sm font-bold">{item.title}</span>
                {item.body && <span className="mt-0.5 block text-xs opacity-80">{item.body}</span>}
              </button>
              <button type="button" onClick={() => setToasts((t) => t.filter((x) => x.id !== id))} aria-label="Fermer" className="opacity-70 hover:opacity-100">
                <X className="size-4" aria-hidden />
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export function ChatButton({ compact = false }: { compact?: boolean }) {
  const visible = useVisible();
  const chat = useQuery({
    queryKey: ["chat-unread"],
    queryFn: () => getJson<{ unread: number }>("/api/chat"),
    refetchInterval: visible ? 20_000 : false,
    retry: false,
    staleTime: 5_000,
  });
  const unread = chat.data?.unread ?? 0;
  return (
    <Link
      href="/chat"
      className={`relative flex items-center justify-center rounded-control border border-border bg-surface-raised text-foreground transition-colors hover:bg-surface ${compact ? "size-9" : "size-10"}`}
      aria-label={unread > 0 ? `Chat : ${unread} message(s) non lu(s)` : "Chat d’équipe"}
      data-testid="chat-button"
    >
      <MessageCircle className="size-4.5" aria-hidden />
      {unread > 0 && (
        <span className="absolute -right-1.5 -top-1.5 flex min-w-5 items-center justify-center rounded-full bg-primary px-1 text-[0.65rem] font-extrabold leading-5 text-white">
          {unread > 99 ? "99+" : unread}
        </span>
      )}
    </Link>
  );
}

/**
 * B5 — « Aide » : opens WhatsApp with the VANNY team, message pre-filled.
 * Number from the console (public /api/public/support), official number as
 * fallback, so the button always works.
 */
export function HelpButton({ compact = false }: { compact?: boolean }) {
  const support = useQuery({
    queryKey: ["public-support"],
    queryFn: () => getJson<{ supportPhone?: string }>("/api/public/support"),
    staleTime: 3_600_000,
    retry: false,
  });
  const phone = support.data?.supportPhone?.trim() || OFFICIAL_WHATSAPP;
  const href = whatsappLink(phone, "Bonjour VANNY, j’ai besoin d’aide avec l’application.") ?? "#";
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      className={`flex items-center justify-center gap-1.5 rounded-control border border-success/40 bg-success-soft px-2.5 text-xs font-extrabold text-success transition-colors hover:bg-success/15 ${compact ? "h-9" : "h-10"}`}
      aria-label="Aide : écrire à l’équipe VANNY sur WhatsApp"
      data-testid="help-button"
    >
      <LifeBuoy className="size-4" aria-hidden />
      Aide
    </a>
  );
}

/** Help + chat + bell, side by side. */
export function TeamBar({ compact = false }: { compact?: boolean }) {
  return (
    <div className="flex items-center gap-2">
      <HelpButton compact={compact} />
      <ChatButton compact={compact} />
      <NotificationBell compact={compact} />
    </div>
  );
}

/** Full-screen notice for a suspended / removed employee. */
export function MemberBlockedScreen({ status, onSignOut }: { status: "suspended" | "removed"; onSignOut: () => void }) {
  return (
    <div className="flex min-h-screen items-center justify-center bg-surface p-6">
      <div className="max-w-md rounded-card border border-border bg-surface-raised p-6 text-center shadow-card">
        <ShieldAlert className="mx-auto size-10 text-warning" aria-hidden />
        <h1 className="mt-3 text-lg font-extrabold">
          {status === "removed" ? "Accès retiré" : "Accès suspendu"}
        </h1>
        <p className="mt-2 text-sm text-muted-foreground">
          {status === "removed"
            ? "Le propriétaire vous a retiré de cette entreprise. Vos ventes passées restent enregistrées."
            : "Le propriétaire a suspendu votre accès. Contactez-le pour qu’il le réactive."}
        </p>
        <button type="button" onClick={onSignOut} className="mt-5 rounded-control bg-primary px-4 py-2 text-sm font-bold text-white">
          Se déconnecter
        </button>
      </div>
    </div>
  );
}
