"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import {
  BadgeDollarSign,
  Bell,
  CalendarDays,
  ChevronDown,
  CreditCard,
  LayoutDashboard,
  ListChecks,
  LogOut,
  Menu,
  RefreshCw,
  Search,
  Settings2,
  ShieldCheck,
  UserPlus,
  Users,
  X,
  type LucideIcon,
} from "lucide-react";
import { signOut } from "@/lib/auth-client";
import type { CrmOverview } from "@/server/platform-crm";
import { getJson } from "@/components/platform/api";
import { ClientDrawer } from "@/components/platform/client-drawer";
import { dateTime } from "@/components/platform/format";
import {
  AuditView,
  ClientsView,
  DashboardView,
  FollowupsView,
  PaymentsView,
  PlansView,
  SubscriptionsView,
} from "@/components/platform/views";
import { Button, Card, Logo } from "@/components/ui";

/**
 * SaaS CRM — platform admin console (ADR-0019 + CRM).
 *
 * Reserved to PLATFORM_ADMIN_EMAILS (verified email); the server is the
 * source of truth for access. Data comes from GET /api/platform/crm/overview
 * (one audited round-trip); a client file opens in a side panel.
 */

type View = "dashboard" | "clients" | "subscriptions" | "payments" | "followups" | "audit" | "plans";

const NAV: { key: View; label: string; icon: LucideIcon; title: string; subtitle: string }[] = [
  { key: "dashboard", label: "Tableau de bord", icon: LayoutDashboard, title: "Tableau de bord", subtitle: "Vue d’ensemble de votre SaaS" },
  { key: "clients", label: "Clients", icon: Users, title: "Clients", subtitle: "Toutes les entreprises qui utilisent VANNY" },
  { key: "subscriptions", label: "Abonnements", icon: BadgeDollarSign, title: "Abonnements", subtitle: "Essais, échéances et relances" },
  { key: "payments", label: "Paiements", icon: CreditCard, title: "Paiements", subtitle: "Encaissements Mobile Money, espèces et virements" },
  { key: "followups", label: "Suivi", icon: ListChecks, title: "Suivi clients", subtitle: "Tâches, relances et rendez-vous" },
  { key: "audit", label: "Audit", icon: ShieldCheck, title: "Audit", subtitle: "Traçabilité des accès et de la facturation" },
  { key: "plans", label: "Plans & réglages", icon: Settings2, title: "Plans & réglages", subtitle: "Catalogue des offres et paramètres" },
];

const PERIODS = [
  { value: 7, label: "7 derniers jours" },
  { value: 30, label: "30 derniers jours" },
  { value: 90, label: "90 derniers jours" },
];

// View ↔ URL hash (#clients…): a refresh keeps the screen, Back works.
function subscribeHash(cb: () => void) {
  window.addEventListener("hashchange", cb);
  return () => window.removeEventListener("hashchange", cb);
}
const readHash = () => window.location.hash.slice(1);
const serverHash = () => "";

export default function PlatformPage() {
  const router = useRouter();
  const qc = useQueryClient();
  const hash = useSyncExternalStore(subscribeHash, readHash, serverHash);
  const view: View = NAV.some((n) => n.key === hash) ? (hash as View) : "dashboard";
  const [days, setDays] = useState(30);
  const [query, setQuery] = useState("");
  const [openOrg, setOpenOrg] = useState<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [bellOpen, setBellOpen] = useState(false);
  const [userOpen, setUserOpen] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);

  const overview = useQuery({
    queryKey: ["crm-overview", days],
    queryFn: () => getJson<CrmOverview>(`/api/platform/crm/overview?days=${days}`),
    retry: (n, e) => !((e as { status?: number }).status === 401 || (e as { status?: number }).status === 403) && n < 1,
  });

  const goto = useCallback((v: string) => {
    if (!NAV.some((n) => n.key === v)) return;
    setMenuOpen(false);
    if (window.location.hash.slice(1) !== v) window.location.hash = v;
    window.scrollTo({ top: 0 });
  }, []);

  // Ctrl/⌘ + K → search.
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        searchRef.current?.focus();
      }
    };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, []);

  const refresh = useCallback(() => {
    void qc.invalidateQueries({ queryKey: ["crm-overview"] });
    void qc.invalidateQueries({ queryKey: ["platform-billing"] });
  }, [qc]);

  const status = (overview.error as { status?: number } | null)?.status;
  if (status === 401 || status === 403) {
    return (
      <main className="mx-auto flex min-h-screen w-full max-w-md flex-col justify-center gap-5 p-6">
        <div className="flex justify-center">
          <Logo />
        </div>
        <Card title="Accès réservé" subtitle={overview.error?.message ?? "Cette page est réservée à l’administration SaaS."} icon={ShieldCheck}>
          <Button variant="outline" className="w-full" onClick={() => router.replace(status === 401 ? "/auth" : "/")}>
            {status === 401 ? "Se connecter" : "Retour à l’accueil"}
          </Button>
        </Card>
      </main>
    );
  }

  const data = overview.data;
  const nav = NAV.find((n) => n.key === view)!;
  const alerts = (data?.watchlist.filter((w) => w.level === "danger").length ?? 0) +
    (data?.tasks.filter((t) => t.dueAt && new Date(t.dueAt).getTime() < new Date(data.generatedAt).getTime()).length ?? 0);
  const initials = (data?.operator.name ?? "A")
    .split(/\s+/)
    .map((p) => p[0])
    .join("")
    .slice(0, 2)
    .toUpperCase();

  const sidebar = (
    <div className="flex h-full flex-col bg-gradient-to-b from-[#0b3fd8] via-[#0a36bb] to-[#082a94] px-4 py-5 text-white">
      <div className="flex items-center justify-between gap-2 px-2">
        <div className="flex items-center gap-2.5">
          <span className="flex size-10 items-center justify-center rounded-xl bg-white text-lg font-black text-[#0b3fd8] shadow-lg">V</span>
          <div>
            <p className="text-lg leading-5 font-extrabold tracking-tight">VANNY</p>
            <p className="text-[0.7rem] font-medium text-blue-100">Console SaaS · CRM</p>
          </div>
        </div>
        <button type="button" className="rounded-lg p-1.5 text-blue-100 hover:bg-white/10 lg:hidden" onClick={() => setMenuOpen(false)} aria-label="Fermer le menu">
          <X className="size-5" />
        </button>
      </div>
      <nav className="mt-8 flex-1 space-y-1.5" aria-label="Navigation de la console">
        {NAV.map((n) => {
          const active = n.key === view;
          const badge = n.key === "followups" ? data?.tasks.length ?? 0 : n.key === "subscriptions" ? data?.watchlist.filter((w) => w.level === "danger").length ?? 0 : 0;
          return (
            <button
              key={n.key}
              type="button"
              onClick={() => goto(n.key)}
              aria-current={active ? "page" : undefined}
              className={`flex w-full items-center gap-3 rounded-xl px-3.5 py-2.5 text-[0.95rem] font-semibold transition ${
                active ? "bg-[#4f86ff] text-white shadow-lg shadow-blue-950/20" : "text-blue-50/90 hover:bg-white/10 hover:text-white"
              }`}
            >
              <n.icon className="size-5 shrink-0" aria-hidden />
              <span className="flex-1 text-left">{n.label}</span>
              {badge > 0 && <span className="rounded-full bg-white/20 px-2 py-0.5 text-[0.7rem] font-bold">{badge}</span>}
            </button>
          );
        })}
        <a href="/operator" className="flex w-full items-center gap-3 rounded-xl px-3.5 py-2.5 text-[0.95rem] font-semibold text-blue-50/90 transition hover:bg-white/10 hover:text-white">
          <UserPlus className="size-5 shrink-0" aria-hidden />
          <span className="flex-1 text-left">Inscriptions</span>
        </a>
      </nav>
      <div className="mt-6 rounded-2xl bg-white/10 p-4 ring-1 ring-white/15">
        <p className="text-sm leading-5 font-semibold">Nouvelles inscriptions WhatsApp à valider ?</p>
        <a href="/operator" className="mt-3 flex items-center justify-between rounded-lg bg-white px-3 py-2 text-sm font-bold text-[#0b3fd8] hover:bg-blue-50">
          Valider maintenant <span aria-hidden>›</span>
        </a>
      </div>
    </div>
  );

  return (
    <div className="min-h-screen bg-[#f5f7fb] text-slate-900">
      {/* Sidebar — fixed on desktop, drawer on mobile */}
      <aside className="fixed inset-y-0 left-0 z-40 hidden w-64 lg:block">{sidebar}</aside>
      {menuOpen && (
        <div className="fixed inset-0 z-50 bg-slate-900/40 lg:hidden" onClick={() => setMenuOpen(false)}>
          <aside className="h-full w-72 max-w-[85vw]" onClick={(e) => e.stopPropagation()}>
            {sidebar}
          </aside>
        </div>
      )}

      <div className="lg:pl-64">
        {/* Top bar */}
        <header className="sticky top-0 z-30 border-b border-slate-200/80 bg-white/90 backdrop-blur">
          <div className="flex h-16 items-center gap-3 px-4 sm:px-6">
            <button type="button" className="rounded-lg p-2 text-slate-600 hover:bg-slate-100 lg:hidden" onClick={() => setMenuOpen(true)} aria-label="Ouvrir le menu">
              <Menu className="size-5" />
            </button>
            <label className="relative hidden max-w-md flex-1 sm:block">
              <Search className="pointer-events-none absolute top-1/2 left-3 size-4.5 -translate-y-1/2 text-slate-400" aria-hidden />
              <input
                ref={searchRef}
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  if (view !== "clients") goto("clients");
                }}
                placeholder="Rechercher un client, un téléphone, un email…"
                className="h-10 w-full rounded-xl border border-slate-200 bg-white pr-20 pl-10 text-sm outline-none placeholder:text-slate-400 focus:border-blue-500 focus:ring-2 focus:ring-blue-500/15"
              />
              <kbd className="absolute top-1/2 right-2.5 -translate-y-1/2 rounded-md border border-slate-200 bg-slate-50 px-1.5 py-0.5 text-[0.7rem] font-semibold text-slate-500">
                Ctrl + K
              </kbd>
            </label>
            <div className="ml-auto flex items-center gap-1 sm:gap-2">
              <label className="relative hidden items-center md:flex">
                <CalendarDays className="pointer-events-none absolute left-2.5 size-4.5 text-slate-500" aria-hidden />
                <select
                  value={days}
                  onChange={(e) => setDays(Number(e.target.value))}
                  className="h-10 appearance-none rounded-xl border border-slate-200 bg-white pr-8 pl-9 text-sm font-semibold text-slate-700 outline-none focus:ring-2 focus:ring-blue-500/15"
                  aria-label="Période"
                >
                  {PERIODS.map((p) => (
                    <option key={p.value} value={p.value}>
                      {p.label}
                    </option>
                  ))}
                </select>
                <ChevronDown className="pointer-events-none absolute right-2.5 size-4 text-slate-500" aria-hidden />
              </label>
              <button type="button" onClick={refresh} className="rounded-xl p-2.5 text-slate-500 hover:bg-slate-100 hover:text-slate-900" aria-label="Actualiser" title="Actualiser">
                <RefreshCw className={`size-4.5 ${overview.isFetching ? "animate-spin" : ""}`} />
              </button>
              <div className="relative">
                <button type="button" onClick={() => setBellOpen((o) => !o)} className="relative rounded-xl p-2.5 text-slate-700 hover:bg-slate-100" aria-label={`Alertes (${alerts})`}>
                  <Bell className="size-5" />
                  {alerts > 0 && <span className="absolute top-1.5 right-1.5 flex size-4 items-center justify-center rounded-full bg-red-500 text-[0.6rem] font-bold text-white ring-2 ring-white">{alerts}</span>}
                </button>
                {bellOpen && data && (
                  <div className="absolute right-0 mt-2 w-80 rounded-2xl border border-slate-200 bg-white p-2 shadow-xl" onMouseLeave={() => setBellOpen(false)}>
                    <p className="px-3 py-2 text-xs font-bold text-slate-500 uppercase">À traiter</p>
                    {data.watchlist.length === 0 && data.tasks.length === 0 && <p className="px-3 py-4 text-sm text-slate-500">Rien d’urgent.</p>}
                    {data.watchlist.slice(0, 6).map((w) => (
                      <button key={w.orgId} type="button" onClick={() => { setOpenOrg(w.orgId); setBellOpen(false); }} className="flex w-full items-start gap-2 rounded-lg px-3 py-2 text-left hover:bg-slate-50">
                        <span className={`mt-1.5 size-2 shrink-0 rounded-full ${w.level === "danger" ? "bg-red-500" : "bg-amber-500"}`} />
                        <span className="text-sm"><b className="text-slate-800">{w.name}</b> <span className="text-slate-500">— {w.reason}</span></span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
              <div className="relative">
                <button type="button" onClick={() => setUserOpen((o) => !o)} className="flex items-center gap-2.5 rounded-xl py-1 pr-2 pl-1 hover:bg-slate-100">
                  <span className="relative flex size-9 items-center justify-center rounded-full bg-gradient-to-br from-blue-600 to-indigo-700 text-sm font-bold text-white">
                    {initials}
                    <span className="absolute -right-0.5 -bottom-0.5 size-3 rounded-full bg-emerald-500 ring-2 ring-white" />
                  </span>
                  <span className="hidden text-left sm:block">
                    <span className="block max-w-36 truncate text-sm leading-4 font-bold text-slate-900">{data?.operator.name ?? "…"}</span>
                    <span className="block text-xs text-slate-500">Administrateur SaaS</span>
                  </span>
                  <ChevronDown className="hidden size-4 text-slate-500 sm:block" />
                </button>
                {userOpen && (
                  <div className="absolute right-0 mt-2 w-60 rounded-2xl border border-slate-200 bg-white p-2 shadow-xl" onMouseLeave={() => setUserOpen(false)}>
                    <p className="truncate px-3 py-2 text-xs text-slate-500">{data?.operator.email}</p>
                    <button
                      type="button"
                      onClick={async () => {
                        await signOut();
                        router.replace("/auth");
                      }}
                      className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-sm font-semibold text-red-600 hover:bg-red-50"
                    >
                      <LogOut className="size-4" /> Déconnexion
                    </button>
                  </div>
                )}
              </div>
            </div>
          </div>
        </header>

        <main className="mx-auto max-w-[1400px] px-4 py-6 sm:px-6 lg:py-8">
          <div className="mb-6 flex flex-wrap items-end justify-between gap-3">
            <div>
              <h1 className="text-[1.75rem] leading-tight font-extrabold tracking-tight text-slate-900">{nav.title}</h1>
              <p className="mt-0.5 text-[0.95rem] text-slate-500">{nav.subtitle}</p>
            </div>
            <div className="flex items-center gap-2">
              <select
                value={days}
                onChange={(e) => setDays(Number(e.target.value))}
                className="h-10 rounded-xl border border-slate-200 bg-white px-3 text-sm font-semibold text-slate-700 md:hidden"
                aria-label="Période"
              >
                {PERIODS.map((p) => (
                  <option key={p.value} value={p.value}>
                    {p.label}
                  </option>
                ))}
              </select>
              {data && <span className="hidden text-xs text-slate-400 sm:inline">Mis à jour {dateTime(data.generatedAt)}</span>}
            </div>
          </div>

          {data?.capabilities.warnings.map((w) => (
            <p key={w} className="mb-4 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm font-medium text-amber-900">
              {w}
            </p>
          ))}

          {overview.isLoading && (
            <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
              {[0, 1, 2, 3].map((i) => (
                <div key={i} className="h-32 animate-pulse rounded-2xl bg-white" />
              ))}
            </div>
          )}
          {overview.isError && !data && (
            <div className="rounded-2xl border border-red-200 bg-red-50 p-5 text-sm text-red-800">
              {overview.error?.message ?? "Chargement impossible."}{" "}
              <button type="button" className="font-bold underline" onClick={refresh}>
                Réessayer
              </button>
            </div>
          )}

          {data && view === "dashboard" && <DashboardView data={data} open={setOpenOrg} goto={goto} />}
          {data && view === "clients" && <ClientsView data={data} open={setOpenOrg} query={query} onQueryChange={setQuery} />}
          {data && view === "subscriptions" && <SubscriptionsView data={data} open={setOpenOrg} />}
          {data && view === "payments" && <PaymentsView data={data} refresh={refresh} />}
          {data && view === "followups" && <FollowupsView data={data} open={setOpenOrg} refresh={refresh} />}
          {data && view === "audit" && <AuditView data={data} />}
          {data && view === "plans" && <PlansView data={data} refresh={refresh} />}
        </main>
      </div>

      {openOrg && data && (
        <ClientDrawer orgId={openOrg} catalog={data.plansCatalog} onClose={() => setOpenOrg(null)} onChanged={refresh} />
      )}
    </div>
  );
}
