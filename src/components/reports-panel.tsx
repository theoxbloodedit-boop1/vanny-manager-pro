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
  Download,
} from "lucide-react";
import { formatMinor, type Currency } from "@/lib/money";
import {
  ApiErrorText,
  Badge,
  Button,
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
  revenue: { USD: number; CDF: number; total: number | null };
  salesCount: number;
  avgBasket: { USD: number; CDF: number; total: number | null };
  customersCount: number;
  grossProfit: { USD: number | null; CDF: number | null; total: number | null };
  marginPct: { USD: number | null; CDF: number | null };
  expenses: { USD: number; CDF: number; total: number | null };
  stockValue: { USD: number; CDF: number };
  receivables: { USD: number; CDF: number; legacyUndenominated: number };
  topProducts: Array<{ productId: string; name: string; currency: string; qty: number; revenue: number }>;
  flopProducts: Array<{ productId: string; name: string; currency: string; qty: number; revenue: number }>;
  branches: Array<{ branchId: string; name: string; currency: string; revenue: number; count: number }>;
  sellers: Array<{ sellerName: string; currency: string; revenue: number; count: number; voided: number; refunded: number }>;
  caByPeriod: {
    day: { USD: number; CDF: number; total: number | null };
    week: { USD: number; CDF: number; total: number | null };
    month: { USD: number; CDF: number; total: number | null };
    year: { USD: number; CDF: number; total: number | null };
    all: { USD: number; CDF: number; total: number | null };
  };
  period: string;
}

const PERIODS = [
  { value: "day", label: "Jour" },
  { value: "week", label: "Semaine" },
  { value: "month", label: "Mois" },
  { value: "year", label: "Année" },
  { value: "all", label: "Tout" },
] as const;

function money(minor: number, currency: string): string {
  return formatMinor(minor, currency as Currency);
}

function moneyPair(amount: { USD: number | null; CDF: number | null }): string {
  return `USD ${amount.USD == null ? "n/a" : money(amount.USD, "USD")} · CDF ${amount.CDF == null ? "n/a" : money(amount.CDF, "CDF")}`;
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
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string>();

  /** B3 — download the Excel file of the current filters. */
  async function downloadExcel() {
    setExporting(true);
    setExportError(undefined);
    try {
      const params = new URLSearchParams({ period });
      if (branchId) params.set("branchId", branchId);
      const res = await fetch(`/api/reports/export?${params.toString()}`, { cache: "no-store" });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { message?: string };
        throw new Error(data.message || "Le fichier n’a pas pu être créé.");
      }
      const disposition = res.headers.get("Content-Disposition") ?? "";
      const name = /filename="([^"]+)"/.exec(disposition)?.[1] ?? "VANNY-export.xlsx";
      const url = URL.createObjectURL(await res.blob());
      const a = document.createElement("a");
      a.href = url;
      a.download = name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    } catch (err) {
      setExportError(err instanceof Error ? err.message : "Erreur inattendue");
    } finally {
      setExporting(false);
    }
  }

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
          {(branches.data?.length ?? 0) > 1 ? (
            <Field label="Succursale (boutique)">
              <Select value={branchId} onChange={(e) => setBranchId(e.target.value)}>
                <option value="">Toutes les boutiques</option>
                {branches.data?.map((b) => (
                  <option key={b.id} value={b.id}>{b.name}</option>
                ))}
              </Select>
            </Field>
          ) : branches.data?.[0] ? (
            <Field label="Boutique">
              <p className="flex h-11 items-center rounded-control bg-surface-inset px-3 text-sm font-semibold">{branches.data[0].name}</p>
            </Field>
          ) : null}
        </div>
        <div className="mt-4 border-t border-border pt-4">
          <Button variant="outline" className="min-h-12 w-full sm:w-auto" loading={exporting} onClick={downloadExcel}>
            <Download className="size-4" aria-hidden />
            Télécharger en Excel
          </Button>
          <p className="mt-2 text-xs text-muted-foreground">
            Ventes, stock, dépenses (et produits, clients pour le propriétaire) de la période choisie.
            Le fichier s’ouvre avec Excel ou Google Sheets. Gardez une copie chaque mois.
          </p>
          <ApiErrorText error={exportError} />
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
            <Stat label="CA (USD · CDF)" value={moneyPair(r.revenue)} icon={Banknote} tone="primary" />
            <Stat label="Ventes" value={r.salesCount} icon={TrendingUp} tone="neutral" />
            <Stat label="Panier moyen (USD · CDF)" value={moneyPair(r.avgBasket)} icon={Wallet} tone="neutral" />
            <Stat label="Clients" value={r.customersCount} icon={Users} tone="neutral" />
          </div>

          {/* CA par période */}
          <Card title="Chiffre d'affaires par période" subtitle="Ventes completed — les annulations/remboursements ne comptent pas." icon={TrendingUp}>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              {(["day", "week", "month", "year", "all"] as const).map((p) => (
                <div key={p} className="rounded-control bg-surface-inset p-3">
                  <p className="text-xs text-muted-foreground">{{ day: "Aujourd'hui", week: "Cette semaine", month: "Ce mois", year: "Cette année", all: "Depuis le début" }[p]}</p>
                  <p className="mt-1 text-sm font-extrabold tabular-nums">{moneyPair(r.caByPeriod[p])}</p>
                </div>
              ))}
            </div>
          </Card>

          {/* Finance */}
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
            <Card title="Estimation du profit & marge" subtitle="CA net − coûts catalogue actuels; n/a si un coût manque. Ce n’est pas un historique certifié des coûts." icon={TrendingUp}>
              <div className="space-y-2">
                <div className="flex items-center justify-between rounded-control bg-surface-inset p-3">
                  <span className="text-sm font-semibold">Profit estimé</span>
                  <span className="text-right text-sm font-extrabold tabular-nums text-success">{moneyPair(r.grossProfit)}</span>
                </div>
                <div className="flex items-center justify-between gap-2 rounded-control bg-surface-inset p-3">
                  <span className="text-sm font-semibold">Taux de marge</span>
                  <Badge tone={r.marginPct.USD != null || r.marginPct.CDF != null ? "success" : "neutral"}>
                    USD {r.marginPct.USD == null ? "n/a" : `${r.marginPct.USD}%`} · CDF {r.marginPct.CDF == null ? "n/a" : `${r.marginPct.CDF}%`}
                  </Badge>
                </div>
              </div>
            </Card>
            <Card title="Trésorerie" icon={Wallet}>
              <div className="space-y-2">
                <div className="flex items-center justify-between rounded-control bg-surface-inset p-3">
                  <span className="text-sm font-semibold">Dépenses</span>
                  <span className="text-right text-sm font-extrabold tabular-nums text-accent">{moneyPair(r.expenses)}</span>
                </div>
                <div className="flex items-center justify-between rounded-control bg-surface-inset p-3">
                  <span className="text-sm font-semibold">Valeur du stock</span>
                  <span className="text-right text-sm font-extrabold tabular-nums">{moneyPair(r.stockValue)}</span>
                </div>
                <div className="flex items-center justify-between rounded-control bg-surface-inset p-3">
                  <span className="text-sm font-semibold">Créances clients</span>
                  <span className="text-right text-xs font-semibold text-warning">{moneyPair(r.receivables)}{r.receivables.legacyUndenominated > 0 ? ` · ancien solde sans devise : ${new Intl.NumberFormat("fr-FR").format(r.receivables.legacyUndenominated)} unités (non ventilé)` : ""}</span>
                </div>
              </div>
            </Card>
          </div>

          {/* Top / flop produits */}
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
            <Card title="Top produits" subtitle="Montants bruts avant remises; devises présentées séparément." icon={ArrowUpRight}>
              {r.topProducts.length === 0 ? (
                <p className="py-2 text-sm text-muted-foreground">Aucune vente.</p>
              ) : (
                <ul className="space-y-1.5">
                  {r.topProducts.map((p) => (
                    <li key={`${p.productId ?? p.name}-${p.currency}`} className="flex items-center justify-between text-sm">
                      <span className="min-w-0 truncate font-medium">{p.name} <span className="text-xs text-muted-foreground">×{p.qty}</span></span>
                      <span className="tabular-nums font-semibold">{money(p.revenue, p.currency)}</span>
                    </li>
                  ))}
                </ul>
              )}
            </Card>
            <Card title="Flop produits" subtitle="Montants bruts avant remises; devises présentées séparément." icon={ArrowDownRight}>
              {r.flopProducts.length === 0 ? (
                <p className="py-2 text-sm text-muted-foreground">Aucune vente.</p>
              ) : (
                <ul className="space-y-1.5">
                  {r.flopProducts.map((p) => (
                    <li key={`${p.productId ?? p.name}-${p.currency}`} className="flex items-center justify-between text-sm">
                      <span className="min-w-0 truncate font-medium">{p.name} <span className="text-xs text-muted-foreground">×{p.qty}</span></span>
                      <span className="tabular-nums font-semibold">{money(p.revenue, p.currency)}</span>
                    </li>
                  ))}
                </ul>
              )}
            </Card>
          </div>

          {/* Performance par boutique */}
          <Card title="Performance par succursale" subtitle="Chiffre d’affaires présenté séparément par devise." icon={Store}>
            {r.branches.length === 0 ? (
              <p className="py-2 text-sm text-muted-foreground">Aucune vente enregistrée.</p>
            ) : (
              <ul className="divide-y divide-border">
                {r.branches.map((b) => (
                  <li key={`${b.branchId}-${b.currency}`} className="flex items-center justify-between py-2 text-sm">
                    <span className="font-semibold">{b.name}</span>
                    <span className="tabular-nums">
                      <span className="font-bold">{money(b.revenue, b.currency)}</span>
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
                  <li key={`${s.sellerName}-${s.currency}`} className="flex items-center justify-between gap-3 py-2 text-sm">
                    <span className="min-w-0 truncate font-semibold">{s.sellerName}</span>
                    <div className="flex shrink-0 items-center gap-2 tabular-nums">
                      {s.voided > 0 && <Badge tone="danger">{s.voided} ann.</Badge>}
                      {s.refunded > 0 && <Badge tone="warning">{s.refunded} remb.</Badge>}
                      <span className="font-bold">{money(s.revenue, s.currency)}</span>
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
