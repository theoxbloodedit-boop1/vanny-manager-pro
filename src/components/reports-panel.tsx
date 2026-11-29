"use client";

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  Banknote,
  TrendingUp,
  Users,
  Wallet,
  Store,
  UserRound,
  ArrowUpRight,
  ArrowDownRight,
} from "lucide-react";
import {
  ApiErrorText,
  Badge,
  Card,
  EmptyState,
  Field,
  Select,
  Spinner,
  Stat,
} from "@/components/ui";

/**
 * Phase 3 — PANNEAU BI / RAPPORTS (tableau de bord multi-boutiques).
 *
 * Affiche le CA (jour/semaine/mois/total), ventes, panier moyen, clients,
 * bénéfice brut + marge, dépenses, valeur stock, créances, top/flop produits,
 * performance par boutique et par vendeur. Toutes les valeurs viennent de
 * `/api/reports` (calculées en base, jamais fabriquées).
 */

interface ReportRow {
  revenue: { USD: number; CDF: number; total: number };
  salesCount: number;
  avgBasket: { USD: number; CDF: number; total: number };
  customersCount: number;
  grossProfit: { USD: number; CDF: number; total: number };
  marginPct: number | null;
  expenses: { USD: number; CDF: number; total: number };
  stockValue: number;
  receivables: number;
  topProducts: Array<{ productId: string; name: string; qty: number; revenue: number }>;
  flopProducts: Array<{ productId: string; name: string; qty: number; revenue: number }>;
  branches: Array<{ branchId: string; name: string; revenue: number; count: number }>;
  sellers: Array<{ sellerName: string; revenue: number; count: number; voided: number; refunded: number }>;
  caByPeriod: {
    day: { USD: number; CDF: number; total: number };
    week: { USD: number; CDF: number; total: number };
    month: { USD: number; CDF: number; total: number };
    all: { USD: number; CDF: number; total: number };
  };
  period: string;
}

const PERIODS = [
  { value: "day", label: "Jour" },
  { value: "week", label: "Semaine" },
  { value: "month", label: "Mois" },
  { value: "all", label: "Tout" },
] as const;

const CURRENCY_LABEL: Record<string, string> = { USD: "USD", CDF: "CDF" };

function money(minor: number, currency: string): string {
  return new Intl.NumberFormat("fr-FR").format(minor) + " " + (CURRENCY_LABEL[currency] ?? currency);
}

export function ReportsPanel() {
  const [period, setPeriod] = useState<string>("month");
  const [branchId, setBranchId] = useState<string>("");

  const branches = useQuery<Array<{ id: string; name: string }>>({
    queryKey: ["branches-for-reports"],
    queryFn: async () => {
      const res = await fetch("/api/branches", { cache: "no-store" });
      if (!res.ok) throw new Error("Impossible de charger les succursales");
      return (await res.json()) as Array<{ id: string; name: string }>;
    },
  });

  const report = useQuery<ReportRow>({
    queryKey: ["reports", period, branchId],
    queryFn: async () => {
      const params = new URLSearchParams({ period });
      if (branchId) params.set("branchId", branchId);
      const res = await fetch(`/api/reports?${params.toString()}`, { cache: "no-store" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.message || "Rapports indisponibles");
      return data as ReportRow;
    },
  });

  const r = report.data;

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-lg font-extrabold tracking-tight">Rapports &amp; BI</h1>
        <p className="text-sm text-muted-foreground">
          Chiffre d&apos;affaires, marge, créances et performance — calculés sur les transactions réelles.
        </p>
      </div>

      {/* Contrôles */}
      <Card title="Filtres" icon={Banknote}>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field label="Période">
            <Select value={period} onChange={(e) => setPeriod(e.target.value)}>
              {PERIODS.map((p) => (
                <option key={p.value} value={p.value}>{p.label}</option>
              ))}
            </Select>
          </Field>
          <Field label="Succursale">
            <Select value={branchId} onChange={(e) => setBranchId(e.target.value)}>
              <option value="">Toutes les succursales</option>
              {branches.data?.map((b) => (
                <option key={b.id} value={b.id}>{b.name}</option>
              ))}
            </Select>
          </Field>
        </div>
      </Card>

      {report.isLoading ? (
        <div className="flex justify-center py-12"><Spinner /></div>
      ) : report.error ? (
        <ApiErrorText error={report.error instanceof Error ? report.error.message : "Erreur"} />
      ) : !r ? (
        <EmptyState icon={TrendingUp} title="Aucune donnée" hint="Effectuez des ventes pour voir vos rapports." />
      ) : (
        <>
          {/* KPIs */}
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
            <Stat label="CA (période)" value={money(r.revenue.total, r.period === "all" ? "USD" : "USD")} icon={Banknote} tone="primary" />
            <Stat label="Ventes" value={r.salesCount} icon={TrendingUp} tone="neutral" />
            <Stat label="Panier moyen" value={money(r.avgBasket.total, "USD")} icon={Wallet} tone="neutral" />
            <Stat label="Clients" value={r.customersCount} icon={Users} tone="neutral" />
          </div>

          {/* CA par période */}
          <Card title="Chiffre d'affaires par période" subtitle="Ventes completed — les annulations/remboursements ne comptent pas." icon={TrendingUp}>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              {(["day", "week", "month", "all"] as const).map((p) => (
                <div key={p} className="rounded-control bg-surface-inset p-3">
                  <p className="text-xs text-muted-foreground capitalize">{p}</p>
                  <p className="mt-1 text-xl font-extrabold tabular-nums">
                    {money(r.caByPeriod[p].total, "USD")}
                  </p>
                </div>
              ))}
            </div>
          </Card>

          {/* Finance */}
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
            <Card title="Bénéfice brut & marge" subtitle="CA − coût des produits vendus. CA ≠ bénéfice." icon={TrendingUp}>
              <div className="space-y-2">
                <div className="flex items-center justify-between rounded-control bg-surface-inset p-3">
                  <span className="text-sm font-semibold">Bénéfice brut</span>
                  <span className="text-lg font-extrabold tabular-nums text-success">{money(r.grossProfit.total, "USD")}</span>
                </div>
                <div className="flex items-center justify-between rounded-control bg-surface-inset p-3">
                  <span className="text-sm font-semibold">Taux de marge</span>
                  <Badge tone={r.marginPct && r.marginPct >= 0 ? "success" : "neutral"}>
                    {r.marginPct == null ? "n/a" : `${r.marginPct} %`}
                  </Badge>
                </div>
              </div>
            </Card>
            <Card title="Trésorerie" icon={Wallet}>
              <div className="space-y-2">
                <div className="flex items-center justify-between rounded-control bg-surface-inset p-3">
                  <span className="text-sm font-semibold">Dépenses</span>
                  <span className="text-lg font-extrabold tabular-nums text-accent">{money(r.expenses.total, "USD")}</span>
                </div>
                <div className="flex items-center justify-between rounded-control bg-surface-inset p-3">
                  <span className="text-sm font-semibold">Valeur du stock</span>
                  <span className="text-lg font-extrabold tabular-nums">{money(r.stockValue, "USD")}</span>
                </div>
                <div className="flex items-center justify-between rounded-control bg-surface-inset p-3">
                  <span className="text-sm font-semibold">Créances clients</span>
                  <span className="text-lg font-extrabold tabular-nums text-warning">{money(r.receivables, "USD")}</span>
                </div>
              </div>
            </Card>
          </div>

          {/* Top / flop produits */}
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
            <Card title="Top produits" subtitle="Par chiffre d'affaires." icon={ArrowUpRight}>
              {r.topProducts.length === 0 ? (
                <p className="py-2 text-sm text-muted-foreground">Aucune vente.</p>
              ) : (
                <ul className="space-y-1.5">
                  {r.topProducts.map((p) => (
                    <li key={p.productId ?? p.name} className="flex items-center justify-between text-sm">
                      <span className="min-w-0 truncate font-medium">{p.name} <span className="text-xs text-muted-foreground">×{p.qty}</span></span>
                      <span className="tabular-nums font-semibold">{money(p.revenue, "USD")}</span>
                    </li>
                  ))}
                </ul>
              )}
            </Card>
            <Card title="Flop produits" subtitle="Les moins rentables." icon={ArrowDownRight}>
              {r.flopProducts.length === 0 ? (
                <p className="py-2 text-sm text-muted-foreground">Aucune vente.</p>
              ) : (
                <ul className="space-y-1.5">
                  {r.flopProducts.map((p) => (
                    <li key={p.productId ?? p.name} className="flex items-center justify-between text-sm">
                      <span className="min-w-0 truncate font-medium">{p.name} <span className="text-xs text-muted-foreground">×{p.qty}</span></span>
                      <span className="tabular-nums font-semibold">{money(p.revenue, "USD")}</span>
                    </li>
                  ))}
                </ul>
              )}
            </Card>
          </div>

          {/* Performance par boutique */}
          <Card title="Performance par succursale" subtitle="CA + nombre de ventes." icon={Store}>
            {r.branches.length === 0 ? (
              <p className="py-2 text-sm text-muted-foreground">Aucune vente enregistrée.</p>
            ) : (
              <ul className="divide-y divide-border">
                {r.branches.map((b) => (
                  <li key={b.branchId} className="flex items-center justify-between py-2 text-sm">
                    <span className="font-semibold">{b.name}</span>
                    <span className="tabular-nums">
                      <span className="font-bold">{money(b.revenue, "USD")}</span>
                      <span className="ml-2 text-xs text-muted-foreground">{b.count} ventes</span>
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </Card>

          {/* Performance par vendeur */}
          <Card title="Performance par vendeur" subtitle="CA individuel, annulations et remboursements." icon={UserRound}>
            {r.sellers.length === 0 ? (
              <p className="py-2 text-sm text-muted-foreground">Aucune vente enregistrée.</p>
            ) : (
              <ul className="divide-y divide-border">
                {r.sellers.map((s) => (
                  <li key={s.sellerName} className="flex items-center justify-between gap-3 py-2 text-sm">
                    <span className="min-w-0 truncate font-semibold">{s.sellerName}</span>
                    <div className="flex shrink-0 items-center gap-2 tabular-nums">
                      {s.voided > 0 && <Badge tone="danger">{s.voided} ann.</Badge>}
                      {s.refunded > 0 && <Badge tone="warning">{s.refunded} remb.</Badge>}
                      <span className="font-bold">{money(s.revenue, "USD")}</span>
                      <span className="text-xs text-muted-foreground">{s.count} ventes</span>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </>
      )}
    </div>
  );
}
