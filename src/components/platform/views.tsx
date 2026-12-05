"use client";

import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  AlertTriangle,
  BadgeDollarSign,
  Building2,
  CalendarClock,
  Check,
  CircleDollarSign,
  ClipboardList,
  CreditCard,
  Gauge,
  Layers,
  ListChecks,
  MoreVertical,
  Plus,
  Receipt,
  Settings2,
  ShieldCheck,
  ShoppingCart,
  TrendingUp,
  UserCheck,
  Users,
  Wallet,
} from "lucide-react";
import type { CrmClient, CrmOverview, PaymentRow, TaskRow } from "@/server/platform-crm";
import { getJson, postJson } from "./api";
import {
  ago,
  BILLING_ACTION_LABELS,
  date,
  dateTime,
  HEALTH_META,
  money,
  moneyCompact,
  num,
  sectorLabel,
  STATUS_META,
} from "./format";
import { NoteForm, PaymentForm, SettingsForm } from "./forms";
import { AreaChart, Btn, DataTable, Donut, KpiCard, Modal, Panel, Pill, type Column, type FilterDef } from "./kit";

export type OpenClient = (orgId: string) => void;

/* ------------------------------------------------------------------ *
 * Shared client columns + filters
 * ------------------------------------------------------------------ */

function ClientCell({ c }: { c: CrmClient }) {
  return (
    <div className="flex min-w-0 items-center gap-3">
      <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-blue-50 text-sm font-extrabold text-blue-700">
        {c.name.slice(0, 1).toUpperCase()}
      </span>
      <div className="min-w-0">
        <p className="truncate font-semibold text-slate-900">
          {c.name}
          {c.isNew && <span className="ml-1.5 rounded bg-violet-100 px-1.5 py-0.5 align-middle text-[0.6rem] font-bold text-violet-700 uppercase">Nouveau</span>}
        </p>
        <p className="truncate text-xs text-slate-500">{sectorLabel(c.sector)}</p>
      </div>
    </div>
  );
}

function StatusCell({ c }: { c: CrmClient }) {
  const access =
    c.access?.level === "suspended" ? (
      <Pill tone="red">Suspendu</Pill>
    ) : c.access?.level === "read_only" ? (
      <Pill tone="amber">Lecture seule</Pill>
    ) : null;
  if (!c.subscription) return access ?? <Pill tone="slate">Sans abonnement</Pill>;
  const m = STATUS_META[c.subscription.effectiveStatus];
  // A suspended org already shows "Suspendu": don't repeat it.
  if (access && c.subscription.effectiveStatus === "suspended") return access;
  return (
    <span className="flex flex-wrap gap-1">
      <Pill tone={m.tone}>{m.label}</Pill>
      {access}
    </span>
  );
}

function clientColumns(open: OpenClient, compact = false): Column<CrmClient>[] {
  const cols: Column<CrmClient>[] = [
    { key: "client", header: "Client", cell: (c) => <ClientCell c={c} />, csv: (c) => c.name },
    {
      key: "owner",
      header: "Propriétaire",
      cell: (c) => (
        <div className="min-w-0">
          <p className="truncate font-medium text-slate-800">{c.owner?.name ?? "—"}</p>
          <p className="truncate text-xs text-slate-500">{c.owner?.phone ?? c.owner?.email ?? ""}</p>
        </div>
      ),
      csv: (c) => c.owner?.name ?? "",
      hideBelow: "md",
    },
    { key: "phone", header: "Téléphone", cell: () => null, csv: (c) => c.owner?.phone ?? "", className: "hidden" },
    { key: "email", header: "Email", cell: () => null, csv: (c) => c.owner?.email ?? "", className: "hidden" },
    { key: "plan", header: "Plan", cell: (c) => <span className="font-medium text-slate-700">{c.subscription?.planLabel ?? "—"}</span>, csv: (c) => c.subscription?.planLabel ?? "", hideBelow: "sm" },
    { key: "status", header: "Statut", cell: (c) => <StatusCell c={c} />, csv: (c) => (c.subscription ? STATUS_META[c.subscription.effectiveStatus].label : "") },
    {
      key: "activity",
      header: "Activité",
      cell: (c) => (
        <div>
          <p className="font-medium text-slate-800">{c.activity.lastSaleAt ? `Vente ${ago(c.activity.lastSaleAt).toLowerCase()}` : "Aucune vente"}</p>
          <p className={`text-xs font-semibold ${c.health === "active" ? "text-emerald-600" : c.health === "at_risk" ? "text-amber-600" : "text-red-600"}`}>
            {HEALTH_META[c.health].label}
          </p>
        </div>
      ),
      csv: (c) => c.activity.lastSaleAt?.slice(0, 10) ?? "",
      // Dashboard card is narrow (2/3 of the width): keep the actions visible.
      hideBelow: compact ? "2xl" : "lg",
      className: "whitespace-nowrap",
    },
  ];
  if (compact) {
    // Dashboard: the essentials only (plan is in the donut, date in "Clients").
    const drop = new Set(["plan"]);
    cols.splice(0, cols.length, ...cols.filter((c) => !drop.has(c.key)));
  } else {
    cols.push(
      { key: "sales", header: "Ventes 30 j", cell: (c) => <span className="font-semibold tabular-nums">{num(c.activity.sales30)}</span>, csv: (c) => c.activity.sales30, hideBelow: "xl", className: "whitespace-nowrap" },
      { key: "usd", header: "CA USD 30 j", cell: (c) => <span className="tabular-nums">{money(c.activity.usd30, "USD")}</span>, csv: (c) => (c.activity.usd30 / 100).toFixed(2), hideBelow: "2xl", className: "whitespace-nowrap" },
      { key: "end", header: "Échéance", cell: (c) => <span className="text-slate-700">{date(c.subscription?.periodEnd)}</span>, csv: (c) => c.subscription?.periodEnd.slice(0, 10) ?? "", hideBelow: "2xl", className: "whitespace-nowrap" },
      { key: "created", header: "Inscrit le", cell: (c) => <span className="text-slate-700">{date(c.createdAt)}</span>, csv: (c) => c.createdAt.slice(0, 10), hideBelow: "md", className: "whitespace-nowrap" },
    );
  }
  cols.push(
    {
      key: "actions",
      header: "Actions",
      cell: (c) => (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            open(c.orgId);
          }}
          className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-900"
          aria-label={`Ouvrir la fiche de ${c.name}`}
        >
          <MoreVertical className="size-4.5" />
        </button>
      ),
      className: "w-16 text-center",
    },
  );
  return cols;
}

const clientSearch = (c: CrmClient) =>
  [c.name, c.slug, c.owner?.name, c.owner?.phone, c.owner?.email, sectorLabel(c.sector)].filter(Boolean).join(" ");

const clientFilters: FilterDef<CrmClient>[] = [
  {
    key: "status",
    label: "Statut",
    options: Object.entries(STATUS_META).map(([v, m]) => ({ value: v, label: m.label })),
    match: (c, v) => c.subscription?.effectiveStatus === v,
  },
  {
    key: "plan",
    label: "Plan",
    options: [
      { value: "free", label: "Gratuit" },
      { value: "pro", label: "Solo (1 activité)" },
      { value: "duo", label: "Duo (2 activités)" },
      { value: "enterprise", label: "Illimité" },
    ],
    match: (c, v) => c.subscription?.plan === v,
  },
  {
    key: "access",
    label: "Accès",
    options: [
      { value: "active", label: "Accès normal" },
      { value: "read_only", label: "Lecture seule" },
      { value: "suspended", label: "Suspendu" },
      { value: "grace", label: "En délai de grâce" },
    ],
    match: (c, v) =>
      v === "grace"
        ? c.access?.level === "active" && c.access.daysToLock !== null && c.access.daysToLock >= 0 && (c.subscription?.daysLeft ?? 0) < 0
        : c.access?.level === v,
  },
  {
    key: "health",
    label: "Santé",
    options: Object.entries(HEALTH_META).map(([v, m]) => ({ value: v, label: m.label })),
    match: (c, v) => c.health === v,
  },
];

/* ------------------------------------------------------------------ *
 * Dashboard
 * ------------------------------------------------------------------ */

/** Client sales volume: the currency that actually carries volume is shown big. */
function volumeCard(usd: number, cdf: number, days: number) {
  const base = { icon: CircleDollarSign, label: "Volume de vos clients", tone: "text-amber-600 bg-amber-50" };
  if (usd === 0 && cdf > 0) return { ...base, value: money(cdf, "CDF"), sub: `en francs · sur ${days} jours` };
  if (usd > 0 && cdf > 0) return { ...base, value: money(usd, "USD"), sub: `+ ${money(cdf, "CDF")} · ${days} j` };
  return { ...base, value: money(usd, "USD"), sub: `sur ${days} jours` };
}

/** Short axis label: 1 200 → "1,2 k". */
function axisNum(n: number): string {
  return new Intl.NumberFormat("fr-FR", { notation: "compact", maximumFractionDigits: 1 }).format(n);
}

function dayLabels(n: number): string[] {
  const out: string[] = [];
  const fmt = new Intl.DateTimeFormat("fr-FR", { day: "2-digit", month: "short" });
  for (let i = n - 1; i >= 0; i--) out.push(fmt.format(new Date(Date.now() - i * 86_400_000)));
  return out;
}

export function DashboardView({ data, open, goto }: { data: CrmOverview; open: OpenClient; goto: (v: string) => void }) {
  const { kpis, revenue } = data;
  const labels = useMemo(() => dayLabels(data.periodDays), [data.periodDays]);
  const [metric, setMetric] = useState<"sales" | "active" | "collected">("sales");
  const chart =
    metric === "sales"
      ? { values: kpis.sales.series, tone: "blue" as const, fmt: (n: number) => `${num(n)} vente${n > 1 ? "s" : ""}` }
      : metric === "active"
        ? { values: kpis.activeClients.series, tone: "green" as const, fmt: (n: number) => `${num(n)} client${n > 1 ? "s" : ""} actif${n > 1 ? "s" : ""}` }
        : { values: kpis.collected.series, tone: "violet" as const, fmt: (n: number) => money(n, "USD") };
  const recent = useMemo(() => [...data.clients].sort((a, b) => b.createdAt.localeCompare(a.createdAt)), [data.clients]);
  const statusData = (Object.keys(STATUS_META) as (keyof typeof STATUS_META)[])
    .map((k) => ({ label: STATUS_META[k].label, value: data.statuses[k], tone: STATUS_META[k].tone }))
    .filter((d) => d.value > 0);
  // "Now" = the server snapshot time: pure render, consistent with the data.
  const now = new Date(data.generatedAt).getTime();
  const overdueTasks = data.tasks.filter((t) => t.dueAt && new Date(t.dueAt).getTime() < now + 86_400_000);

  return (
    <div className="space-y-5">
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <KpiCard icon={Building2} tone="blue" label="Clients" value={num(kpis.clients.value)} changePct={kpis.clients.changePct} series={kpis.clients.series} delta={kpis.clients.newCount ?? 0} hint={`inscrit${(kpis.clients.newCount ?? 0) > 1 ? "s" : ""} sur ${data.periodDays} j`} />
        <KpiCard icon={UserCheck} tone="green" label="Clients actifs" value={num(kpis.activeClients.value)} changePct={kpis.activeClients.changePct} series={kpis.activeClients.series} hint="avec ≥ 1 vente" />
        <KpiCard icon={ShoppingCart} tone="amber" label="Ventes traitées" value={num(kpis.sales.value)} changePct={kpis.sales.changePct} series={kpis.sales.series} />
        <KpiCard icon={Wallet} tone="violet" label="Encaissé" value={moneyCompact(kpis.collected.value)} changePct={kpis.collected.changePct} series={kpis.collected.series} />
      </div>

      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {[
          { icon: TrendingUp, label: "Revenu mensuel (MRR)", value: money(revenue.mrrUsd, "USD"), sub: `${revenue.payingClients} client${revenue.payingClients > 1 ? "s" : ""} payant${revenue.payingClients > 1 ? "s" : ""}`, tone: "text-emerald-600 bg-emerald-50" },
          { icon: Gauge, label: "Potentiel des essais", value: money(revenue.trialPipelineUsd, "USD"), sub: "par mois si tous convertis", tone: "text-blue-600 bg-blue-50" },
          { icon: AlertTriangle, label: "À encaisser", value: money(revenue.overdueUsd, "USD"), sub: "échéances dépassées", tone: "text-red-600 bg-red-50" },
          volumeCard(kpis.sales.usd, kpis.sales.cdf, data.periodDays),
        ].map((r) => (
          <div key={r.label} className="flex items-center gap-3 rounded-2xl border border-slate-200/80 bg-white px-4 py-3.5">
            <span className={`flex size-10 shrink-0 items-center justify-center rounded-xl ${r.tone}`}>
              <r.icon className="size-5" aria-hidden />
            </span>
            <div className="min-w-0">
              <p className="truncate text-[0.72rem] font-semibold text-slate-500">{r.label}</p>
              <p className="text-lg font-extrabold text-slate-900 tabular-nums">{r.value}</p>
              <p className="truncate text-[0.7rem] text-slate-400">{r.sub}</p>
            </div>
          </div>
        ))}
      </div>

      {data.accessCounts && data.accessCounts.readOnly + data.accessCounts.suspended + data.accessCounts.grace > 0 && (
        <div className="flex flex-wrap items-center gap-2 rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          <ShieldCheck className="size-5 shrink-0 text-amber-600" aria-hidden />
          <span className="font-semibold">Accès restreints :</span>
          {data.accessCounts.grace > 0 && <Pill tone="amber">{data.accessCounts.grace} en délai de grâce</Pill>}
          {data.accessCounts.readOnly > 0 && <Pill tone="amber">{data.accessCounts.readOnly} en lecture seule</Pill>}
          {data.accessCounts.suspended > 0 && <Pill tone="red">{data.accessCounts.suspended} suspendu{data.accessCounts.suspended > 1 ? "s" : ""}</Pill>}
          <button type="button" onClick={() => goto("clients")} className="ml-auto text-xs font-semibold text-amber-800 underline">
            Voir les clients
          </button>
        </div>
      )}

      <div className="grid gap-4 lg:grid-cols-3">
        <Panel
          className="lg:col-span-2"
          title="Activité de la plateforme"
          icon={TrendingUp}
          actions={
            <div className="flex rounded-lg bg-slate-100 p-0.5 text-xs font-semibold">
              {(
                [
                  ["sales", "Ventes"],
                  ["active", "Clients actifs"],
                  ["collected", "Encaissé"],
                ] as const
              ).map(([k, l]) => (
                <button
                  key={k}
                  type="button"
                  onClick={() => setMetric(k)}
                  className={`rounded-md px-2.5 py-1.5 ${metric === k ? "bg-white text-slate-900 shadow-sm" : "text-slate-500 hover:text-slate-800"}`}
                >
                  {l}
                </button>
              ))}
            </div>
          }
        >
          {!data.capabilities.activity && metric !== "collected" ? (
            <p className="py-16 text-center text-sm text-slate-500">Activité des ventes indisponible pour le moment.</p>
          ) : (
            <AreaChart values={chart.values} labels={labels} tone={chart.tone} format={chart.fmt} axisFormat={metric === "collected" ? (n) => `${axisNum(n / 100)} $` : axisNum} />
          )}
        </Panel>
        <Panel title="Statuts des abonnements" icon={Layers}>
          {statusData.length ? (
            <Donut data={statusData} centerValue={num(data.clients.length)} centerLabel="clients" />
          ) : (
            <p className="py-10 text-center text-sm text-slate-500">Aucun abonnement.</p>
          )}
        </Panel>
      </div>

      <div className="grid gap-4 xl:grid-cols-3">
        <div className="xl:col-span-2">
          <DataTable
            title="Clients récents"
            icon={ClipboardList}
            rows={recent}
            columns={clientColumns(open, true)}
            rowKey={(c) => c.orgId}
            filters={clientFilters.slice(0, 1)}
            exportName="clients-recents"
            onRowClick={(c) => open(c.orgId)}
            initialPageSize={5}
            emptyText="Aucun client pour l’instant."
          />
        </div>
        <div className="space-y-4">
          <Panel title="À surveiller" icon={AlertTriangle} bodyClass="p-2">
            {data.watchlist.length === 0 ? (
              <p className="px-3 py-6 text-center text-sm text-slate-500">Rien d’urgent. 👍</p>
            ) : (
              <ul>
                {data.watchlist.slice(0, 6).map((w) => (
                  <li key={w.orgId}>
                    <button type="button" onClick={() => open(w.orgId)} className="flex w-full items-center justify-between gap-3 rounded-lg px-3 py-2.5 text-left hover:bg-slate-50">
                      <span className="min-w-0">
                        <span className="block truncate text-sm font-semibold text-slate-800">{w.name}</span>
                        <span className={`block text-xs font-medium ${w.level === "danger" ? "text-red-600" : "text-amber-600"}`}>{w.reason}</span>
                      </span>
                      <span className={`size-2 shrink-0 rounded-full ${w.level === "danger" ? "bg-red-500" : "bg-amber-500"}`} aria-hidden />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </Panel>
          <Panel
            title="Tâches de suivi"
            icon={ListChecks}
            bodyClass="p-2"
            actions={
              <button type="button" onClick={() => goto("followups")} className="text-xs font-semibold text-blue-600 hover:underline">
                Tout voir
              </button>
            }
          >
            {data.tasks.length === 0 ? (
              <p className="px-3 py-6 text-center text-sm text-slate-500">Aucune tâche ouverte.</p>
            ) : (
              <ul>
                {data.tasks.slice(0, 5).map((t) => (
                  <li key={t.id}>
                    <button type="button" onClick={() => open(t.orgId)} className="w-full rounded-lg px-3 py-2.5 text-left hover:bg-slate-50">
                      <span className="block truncate text-sm font-semibold text-slate-800">{t.body}</span>
                      <span className={`block text-xs ${overdueTasks.includes(t) ? "font-semibold text-red-600" : "text-slate-500"}`}>
                        {t.orgName} · {date(t.dueAt)}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </Panel>
        </div>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * Clients
 * ------------------------------------------------------------------ */

export function ClientsView({
  data,
  open,
  query,
  onQueryChange,
}: {
  data: CrmOverview;
  open: OpenClient;
  query: string;
  onQueryChange: (q: string) => void;
}) {
  const counts = {
    total: data.clients.length,
    active: data.clients.filter((c) => c.health === "active").length,
    risk: data.clients.filter((c) => c.health === "at_risk").length,
    inactive: data.clients.filter((c) => c.health === "inactive").length,
  };
  return (
    <div className="space-y-5">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {[
          { label: "Clients", value: counts.total, cls: "text-slate-900" },
          { label: "Actifs (≤ 7 j)", value: counts.active, cls: "text-emerald-600" },
          { label: "À risque (8–30 j)", value: counts.risk, cls: "text-amber-600" },
          { label: "Inactifs (> 30 j)", value: counts.inactive, cls: "text-red-600" },
        ].map((k) => (
          <div key={k.label} className="rounded-2xl border border-slate-200/80 bg-white px-4 py-3">
            <p className={`text-2xl font-extrabold tabular-nums ${k.cls}`}>{k.value}</p>
            <p className="text-xs font-semibold text-slate-500">{k.label}</p>
          </div>
        ))}
      </div>
      <DataTable
        title="Tous les clients"
        icon={Users}
        rows={data.clients}
        columns={clientColumns(open)}
        rowKey={(c) => c.orgId}
        searchText={clientSearch}
        query={query}
        onQueryChange={onQueryChange}
        filters={clientFilters}
        exportName="clients"
        onRowClick={(c) => open(c.orgId)}
        emptyText="Aucun client ne correspond."
      />
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * Subscriptions
 * ------------------------------------------------------------------ */

export function SubscriptionsView({ data, open }: { data: CrmOverview; open: OpenClient }) {
  const [chip, setChip] = useState<string>("all");
  const rows = data.clients.filter((c) => c.subscription);
  const chips: { key: string; label: string; match: (c: CrmClient) => boolean }[] = [
    { key: "all", label: "Tous", match: () => true },
    { key: "trial", label: "Essais en cours", match: (c) => c.subscription!.effectiveStatus === "trialing" },
    { key: "soon", label: "Expirent sous 7 j", match: (c) => c.subscription!.daysLeft >= 0 && c.subscription!.daysLeft <= 7 },
    { key: "expired", label: "Essais expirés", match: (c) => c.subscription!.effectiveStatus === "trial_expired" },
    { key: "active", label: "Actifs", match: (c) => c.subscription!.effectiveStatus === "active" },
    { key: "due", label: "À relancer", match: (c) => ["renewal_due", "past_due"].includes(c.subscription!.effectiveStatus) },
  ];
  const cur = chips.find((c) => c.key === chip)!;
  const filtered = rows.filter(cur.match);
  const cols: Column<CrmClient>[] = [
    { key: "client", header: "Client", cell: (c) => <ClientCell c={c} />, csv: (c) => c.name },
    { key: "plan", header: "Plan", cell: (c) => <span className="font-medium">{c.subscription!.planLabel}</span>, csv: (c) => c.subscription!.planLabel },
    { key: "status", header: "Statut", cell: (c) => <StatusCell c={c} />, csv: (c) => STATUS_META[c.subscription!.effectiveStatus].label },
    { key: "price", header: "Prix / mois", cell: (c) => <span className="tabular-nums">{money(c.subscription!.amountMinor, c.subscription!.currency)}</span>, csv: (c) => (c.subscription!.amountMinor / 100).toFixed(2), hideBelow: "sm", className: "whitespace-nowrap" },
    { key: "end", header: "Échéance", cell: (c) => date(c.subscription!.periodEnd), csv: (c) => c.subscription!.periodEnd.slice(0, 10), hideBelow: "md", className: "whitespace-nowrap" },
    {
      key: "left",
      header: "Jours restants",
      cell: (c) => {
        const d = c.subscription!.daysLeft;
        return (
          <span className={`font-bold tabular-nums ${d < 0 ? "text-red-600" : d <= 7 ? "text-amber-600" : "text-slate-700"}`}>
            {d < 0 ? `${-d} j de retard` : `${d} j`}
          </span>
        );
      },
      csv: (c) => c.subscription!.daysLeft,
      className: "whitespace-nowrap",
    },
    {
      key: "paid",
      header: "Total payé",
      cell: (c) => (
        <div className="tabular-nums">
          {c.paidUsd > 0 || !c.paidCdf ? <p>{money(c.paidUsd, "USD")}</p> : null}
          {c.paidCdf ? <p className={c.paidUsd > 0 ? "text-xs text-slate-500" : ""}>{c.paidUsd > 0 ? "+ " : ""}{money(c.paidCdf, "CDF")}</p> : null}
        </div>
      ),
      csv: (c) => `${(c.paidUsd / 100).toFixed(2)} USD${c.paidCdf ? ` + ${c.paidCdf} CDF` : ""}`,
      hideBelow: "lg",
      className: "whitespace-nowrap",
    },
    { key: "last", header: "Dernier paiement", cell: (c) => date(c.lastPaymentAt), csv: (c) => c.lastPaymentAt?.slice(0, 10) ?? "", hideBelow: "xl" },
  ];
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap gap-2">
        {chips.map((c) => {
          const n = rows.filter(c.match).length;
          return (
            <button
              key={c.key}
              type="button"
              onClick={() => setChip(c.key)}
              className={`rounded-full px-3.5 py-1.5 text-sm font-semibold ring-1 ring-inset transition ${
                chip === c.key ? "bg-blue-600 text-white ring-blue-600" : "bg-white text-slate-600 ring-slate-200 hover:bg-slate-50"
              }`}
            >
              {c.label} <span className={chip === c.key ? "text-blue-100" : "text-slate-400"}>{n}</span>
            </button>
          );
        })}
      </div>
      <DataTable
        key={chip}
        title="Abonnements"
        icon={BadgeDollarSign}
        rows={[...filtered].sort((a, b) => a.subscription!.daysLeft - b.subscription!.daysLeft)}
        columns={cols}
        rowKey={(c) => c.orgId}
        searchText={clientSearch}
        exportName="abonnements"
        onRowClick={(c) => open(c.orgId)}
      />
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * Payments
 * ------------------------------------------------------------------ */

export function PaymentsView({ data, refresh }: { data: CrmOverview; refresh: () => void }) {
  const [adding, setAdding] = useState(false);
  const monthStart = new Date(new Date().getFullYear(), new Date().getMonth(), 1).getTime();
  const thisMonth = data.payments.filter((p) => new Date(p.paidAt).getTime() >= monthStart);
  const sum = (rows: PaymentRow[], cur: string) => rows.filter((p) => p.currency === cur).reduce((s, p) => s + p.amountMinor, 0);
  const cols: Column<PaymentRow>[] = [
    { key: "date", header: "Date", cell: (p) => <span className="font-medium text-slate-800">{date(p.paidAt)}</span>, csv: (p) => p.paidAt.slice(0, 10) },
    { key: "client", header: "Client", cell: (p) => <span className="font-semibold text-slate-900">{p.orgName}</span>, csv: (p) => p.orgName },
    {
      key: "amount",
      header: "Montant",
      cell: (p) => (
        <span className={`font-bold tabular-nums whitespace-nowrap ${p.reversalOf ? "text-red-600" : p.reversed ? "text-slate-400 line-through" : "text-emerald-700"}`}>
          {money(p.amountMinor, p.currency)}
        </span>
      ), csv: (p) => (p.currency === "USD" ? (p.amountMinor / 100).toFixed(2) : p.amountMinor) },
    { key: "currency", header: "Devise", cell: () => null, csv: (p) => p.currency, className: "hidden" },
    { key: "method", header: "Moyen", cell: (p) => <Pill tone="slate">{p.methodLabel}</Pill>, csv: (p) => p.methodLabel },
    { key: "ref", header: "Référence", cell: (p) => <span className="font-mono text-xs text-slate-600">{p.reference ?? "—"}</span>, csv: (p) => p.reference ?? "", hideBelow: "md" },
    {
      key: "months",
      header: "Durée",
      cell: (p) => (p.reversalOf ? <Pill tone="red">Annulation</Pill> : p.reversed ? <Pill tone="slate">Annulé</Pill> : `${p.months} mois`),
      csv: (p) => (p.reversalOf ? "annulation" : p.reversed ? "annulé" : p.months),
      hideBelow: "sm",
      className: "whitespace-nowrap",
    },
    { key: "note", header: "Note", cell: (p) => <span className="text-slate-500">{p.note ?? ""}</span>, csv: (p) => p.note ?? "", hideBelow: "lg" },
  ];
  return (
    <div className="space-y-5">
      {!data.capabilities.payments && (
        <p className="rounded-xl bg-amber-50 px-4 py-3 text-sm font-medium text-amber-800">
          Les paiements seront disponibles après l’application de la migration 0020 sur la base de données.
        </p>
      )}
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {[
          { icon: Wallet, label: "Encaissé ce mois (USD)", value: money(sum(thisMonth, "USD"), "USD") },
          { icon: Wallet, label: "Encaissé ce mois (CDF)", value: money(sum(thisMonth, "CDF"), "CDF") },
          { icon: Receipt, label: "Paiements ce mois", value: num(thisMonth.length) },
          { icon: TrendingUp, label: "MRR actuel", value: money(data.revenue.mrrUsd, "USD") },
        ].map((k) => (
          <div key={k.label} className="flex items-center gap-3 rounded-2xl border border-slate-200/80 bg-white px-4 py-3.5">
            <span className="flex size-10 items-center justify-center rounded-xl bg-emerald-50 text-emerald-600">
              <k.icon className="size-5" aria-hidden />
            </span>
            <div>
              <p className="text-lg font-extrabold tabular-nums">{k.value}</p>
              <p className="text-xs font-semibold text-slate-500">{k.label}</p>
            </div>
          </div>
        ))}
      </div>
      <DataTable
        title="Paiements reçus"
        icon={CreditCard}
        rows={data.payments}
        columns={cols}
        rowKey={(p) => p.id}
        searchText={(p) => `${p.orgName} ${p.reference ?? ""} ${p.methodLabel} ${p.note ?? ""}`}
        filters={[
          {
            key: "method",
            label: "Moyen",
            options: [...new Set(data.payments.map((p) => p.method))].map((m) => ({
              value: m,
              label: data.payments.find((p) => p.method === m)!.methodLabel,
            })),
            match: (p, v) => p.method === v,
          },
        ]}
        exportName="paiements"
        emptyText="Aucun paiement enregistré pour l’instant."
        headerExtra={
          <Btn variant="success" onClick={() => setAdding(true)} disabled={!data.capabilities.payments}>
            <Plus className="size-4" /> Enregistrer un paiement
          </Btn>
        }
      />
      {adding && (
        <Modal title="Enregistrer un paiement" onClose={() => setAdding(false)}>
          <PaymentForm
            clients={data.clients}
            onDone={() => {
              setAdding(false);
              refresh();
            }}
          />
        </Modal>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * Follow-ups (tasks)
 * ------------------------------------------------------------------ */

export function FollowupsView({ data, open, refresh }: { data: CrmOverview; open: OpenClient; refresh: () => void }) {
  const [adding, setAdding] = useState(false);
  const now = new Date(data.generatedAt).getTime();
  const endToday = new Date(now);
  endToday.setHours(23, 59, 59, 999);
  const groups: { title: string; tone: string; rows: TaskRow[] }[] = [
    { title: "En retard", tone: "text-red-600", rows: data.tasks.filter((t) => t.dueAt && new Date(t.dueAt).getTime() < now - 12 * 3_600_000) },
    {
      title: "Aujourd’hui",
      tone: "text-amber-600",
      rows: data.tasks.filter((t) => t.dueAt && new Date(t.dueAt).getTime() >= now - 12 * 3_600_000 && new Date(t.dueAt).getTime() <= endToday.getTime()),
    },
    { title: "À venir", tone: "text-slate-700", rows: data.tasks.filter((t) => !t.dueAt || new Date(t.dueAt).getTime() > endToday.getTime()) },
  ];
  return (
    <div className="space-y-4">
      {!data.capabilities.notes && (
        <p className="rounded-xl bg-amber-50 px-4 py-3 text-sm font-medium text-amber-800">
          Le suivi sera disponible après l’application de la migration 0020 sur la base de données.
        </p>
      )}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-slate-600">
          Vos relances et rendez-vous clients. Les notes d’appels et d’échanges WhatsApp se trouvent dans chaque fiche client.
        </p>
        <Btn onClick={() => setAdding(true)} disabled={!data.capabilities.notes}>
          <Plus className="size-4" /> Nouvelle tâche
        </Btn>
      </div>
      <div className="grid gap-4 lg:grid-cols-3">
        {groups.map((g) => (
          <Panel key={g.title} title={<span className={g.tone}>{g.title} <span className="text-slate-400">({g.rows.length})</span></span>} icon={CalendarClock} bodyClass="p-2">
            {g.rows.length === 0 ? (
              <p className="px-3 py-6 text-center text-sm text-slate-400">—</p>
            ) : (
              <ul className="space-y-1">
                {g.rows.map((t) => (
                  <li key={t.id} className="flex items-start gap-2 rounded-lg px-2 py-2 hover:bg-slate-50">
                    <button
                      type="button"
                      onClick={async () => {
                        await postJson(`/api/platform/crm/notes/${t.id}/done`, {});
                        refresh();
                      }}
                      className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-md border-2 border-slate-300 text-transparent hover:border-emerald-500 hover:text-emerald-500"
                      aria-label="Marquer comme fait"
                    >
                      <Check className="size-3.5" />
                    </button>
                    <button type="button" onClick={() => open(t.orgId)} className="min-w-0 text-left">
                      <span className="block text-sm font-semibold text-slate-800">{t.body}</span>
                      <span className="block text-xs text-slate-500">
                        {t.orgName} · {date(t.dueAt)}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </Panel>
        ))}
      </div>
      {adding && (
        <Modal title="Nouvelle tâche de suivi" onClose={() => setAdding(false)}>
          <NoteForm
            clients={data.clients}
            defaultKind="task"
            onDone={() => {
              setAdding(false);
              refresh();
            }}
          />
        </Modal>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * Audit (existing endpoints)
 * ------------------------------------------------------------------ */

interface BillingEventRow {
  id: string;
  orgId: string;
  action: string;
  operatorId: string;
  reason: string;
  previousPlan: string | null;
  newPlan: string | null;
  previousStatus: string | null;
  newStatus: string | null;
  at: string;
}
interface AccessRow {
  id: string;
  operatorId: string;
  action: string;
  orgId: string | null;
  detail: string | null;
  at: string;
}

export function AuditView({ data }: { data: CrmOverview }) {
  const billing = useQuery({ queryKey: ["platform-billing"], queryFn: () => getJson<{ events: BillingEventRow[] }>("/api/platform/billing-events") });
  const access = useQuery({ queryKey: ["platform-audit"], queryFn: () => getJson<{ entries: AccessRow[] }>("/api/platform/access-log") });
  const nameOf = new Map(data.clients.map((c) => [c.orgId, c.name]));
  return (
    <div className="space-y-5">
      <p className="flex items-start gap-2 rounded-xl bg-blue-50 px-4 py-3 text-sm text-blue-900">
        <ShieldCheck className="mt-0.5 size-4 shrink-0" />
        Chaque consultation des données d’un client et chaque modification d’abonnement est enregistrée ici, sans possibilité de
        modification ni de suppression (journaux en ajout seul).
      </p>
      <DataTable
        title="Journal de facturation"
        icon={Receipt}
        rows={billing.data?.events ?? []}
        rowKey={(e) => e.id}
        columns={[
          { key: "at", header: "Date", cell: (e) => dateTime(e.at), csv: (e) => e.at },
          { key: "org", header: "Client", cell: (e) => <span className="font-semibold">{nameOf.get(e.orgId) ?? e.orgId.slice(0, 8)}</span>, csv: (e) => nameOf.get(e.orgId) ?? e.orgId },
          { key: "action", header: "Action", cell: (e) => BILLING_ACTION_LABELS[e.action] ?? e.action, csv: (e) => e.action },
          { key: "reason", header: "Détail", cell: (e) => <span className="text-slate-600">{e.reason}</span>, csv: (e) => e.reason },
          { key: "by", header: "Par", cell: (e) => (e.operatorId === "system" ? "Système" : "Admin"), csv: (e) => e.operatorId, hideBelow: "md" },
        ]}
        searchText={(e) => `${nameOf.get(e.orgId) ?? ""} ${e.reason} ${e.action}`}
        exportName="journal-facturation"
        emptyText={billing.isLoading ? "Chargement…" : "Aucun événement."}
      />
      <DataTable
        title="Journal des accès aux données clients"
        icon={ShieldCheck}
        rows={access.data?.entries ?? []}
        rowKey={(e) => e.id}
        columns={[
          { key: "at", header: "Date", cell: (e) => dateTime(e.at), csv: (e) => e.at },
          { key: "action", header: "Type", cell: (e) => (e.action === "org_detail" ? "Fiche client" : "Liste / tableau de bord"), csv: (e) => e.action },
          { key: "org", header: "Client", cell: (e) => (e.orgId ? nameOf.get(e.orgId) ?? e.orgId.slice(0, 8) : "Tous"), csv: (e) => (e.orgId ? nameOf.get(e.orgId) ?? e.orgId : "") },
          { key: "detail", header: "Détail", cell: (e) => <span className="text-slate-600">{e.detail ?? ""}</span>, csv: (e) => e.detail ?? "", hideBelow: "md" },
        ]}
        exportName="journal-acces"
        emptyText={access.isLoading ? "Chargement…" : "Aucun accès."}
      />
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * Plans & settings
 * ------------------------------------------------------------------ */

export function PlansView({ data, refresh }: { data: CrmOverview; refresh: () => void }) {
  const st = data.settings;
  return (
    <div className="space-y-5">
      <div className="grid gap-4 md:grid-cols-3">
        {data.plansCatalog.map((p) => (
          <div key={p.code} className={`rounded-2xl border bg-white p-5 ${p.code === st.trialPlan ? "border-blue-300 ring-2 ring-blue-100" : "border-slate-200"}`}>
            <p className="text-sm font-bold text-slate-500 uppercase">{p.label}</p>
            <p className="mt-2 text-3xl font-extrabold text-slate-900">
              {money(p.amountMinor, "USD")}
              <span className="text-sm font-semibold text-slate-400"> / mois</span>
            </p>
            <p className="mt-2 text-sm text-slate-600">Jusqu’à {p.seats} utilisateur{p.seats > 1 ? "s" : ""}</p>
            <p className="mt-4 text-sm font-semibold text-slate-800">
              {data.plans[p.code] ?? 0} client{(data.plans[p.code] ?? 0) > 1 ? "s" : ""}
            </p>
            {p.code === st.trialPlan && <p className="mt-1 text-xs font-semibold text-blue-600">Plan offert pendant l’essai ({st.trialDays} jours)</p>}
          </div>
        ))}
      </div>

      <div className="grid gap-4 xl:grid-cols-3">
        <Panel className="xl:col-span-2" title="Modifier les plans et réglages" icon={Settings2}>
          {data.settingsAvailable ? (
            <SettingsForm key={data.settingsUpdatedAt ?? "default"} settings={st} onDone={refresh} />
          ) : (
            <p className="rounded-xl bg-amber-50 px-4 py-3 text-sm font-medium text-amber-800">
              La modification des prix et réglages sera disponible après l’application de la migration 0021 sur la base de données. Les
              valeurs affichées sont celles par défaut.
            </p>
          )}
          {data.settingsUpdatedAt && <p className="mt-3 text-xs text-slate-400">Dernière modification : {dateTime(data.settingsUpdatedAt)}</p>}
        </Panel>
        <Panel title="Comment fonctionnent les restrictions" icon={ShieldCheck}>
          <ol className="space-y-3 text-sm text-slate-600">
            <li>
              <b className="text-slate-800">1. Rappel</b> — {st.reminderDays} jour{st.reminderDays > 1 ? "s" : ""} avant l’échéance, le client voit un
              bandeau « pensez à renouveler ».
            </li>
            <li>
              <b className="text-slate-800">2. Délai de grâce</b> — après l’échéance, il garde l’accès complet pendant {st.graceDays} jour
              {st.graceDays > 1 ? "s" : ""}, avec un avertissement.
            </li>
            <li>
              <b className="text-slate-800">3. Lecture seule automatique</b> — ensuite, il peut consulter et exporter, mais plus vendre ni
              modifier.
            </li>
            <li>
              <b className="text-slate-800">4. Paiement</b> — dès que vous enregistrez son paiement, tout est débloqué immédiatement.
            </li>
            <li>
              <b className="text-slate-800">Suspension</b> — uniquement manuelle, depuis la fiche du client (onglet « Accès & sanctions »).
            </li>
            <li className="text-xs text-slate-500">Le plan Gratuit n’est jamais bloqué automatiquement.</li>
          </ol>
        </Panel>
      </div>
    </div>
  );
}
