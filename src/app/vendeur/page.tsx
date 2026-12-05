"use client";

import { useQuery } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import {
  LayoutDashboard,
  Receipt,
  Package,
  Users,
  Store,
  ArrowRight,
  Target,
  TrendingUp,
  Phone,
} from "lucide-react";
import {
  Avatar,
  Badge,
  Button,
  Card,
  EmptyState,
  Spinner,
  Stat,
} from "@/components/ui";
import { Reveal } from "@/components/motion";
import {
  VendeurMobileNav,
  VendeurSidebar,
  type VendeurSection,
} from "@/components/admin/vendeur-sidebar";
import { applyTheme, clearTheme, getStoredMode, type ThemeMode } from "@/themes/themes";
import { useBranding } from "@/lib/use-branding";
import { StockPanel } from "@/components/stock-panel";
import { ApprovalBlockedNotice } from "@/components/approval-blocked-notice";
import { OrgAccessBanner, OrgSuspendedScreen, type ClientAccess } from "@/components/org-access-notice";
import { signOut } from "@/lib/auth-client";
import { formatMinor, type Currency } from "@/lib/money";
import { MemberBlockedScreen, TeamBar } from "@/components/team-bar";
import { NotificationPrefsPanel } from "@/components/team-panel";
import { CashPanel } from "@/components/cash-panel";

/**
 * ADR — TABLEAU DE BORD VENDEUR.
 *
 * Console vendeur complète (pas seulement la caisse) : vue d'ensemble,
 * mes ventes, clients, catalogue. Le point de vente (/sales) reste
 * accessible en un clic via le sidebar. Redirige les vendeurs et caissiers
 * ici au lieu de /admin.
 */

interface Me {
  authenticated: boolean;
  user?: { name: string; email: string; emailVerified?: boolean; manuallyApproved?: boolean; cleared?: boolean };
  organization?: {
    name: string;
    brandName?: string | null;
    logoUrl?: string | null;
    brandColor?: string | null;
    themeId?: string | null;
  } | null;
  role?: string | null;
  permissions?: string[];
  access?: ClientAccess | null;
  memberStatus?: "active" | "suspended" | "removed";
  notificationMutes?: string[];
}
interface SaleRow {
  id: string;
  sellerName: string | null;
  totalMinor: string;
  discountMinor: number;
  currency: string;
  paymentMethod: string;
  createdAt: string;
}
interface CustomerRow {
  id: string;
  name: string;
  phone: string | null;
  creditMinor: string;
  creditUsdMinor?: string | number;
  creditCdfMinor?: string | number;
}
interface ProductRow {
  id: string;
  name: string;
  categoryName?: string | null;
  priceUsdMinor?: number | null;
  priceCdfMinor?: number | null;
  totalStock?: number | null;
  // 0022 — unit, variant availability, unusable lots (read-only for sellers).
  itemType?: string;
  kind?: string;
  unit?: string;
  unusableStock?: number;
  variants?: Array<{ id: string; name: string; stock?: number | null }>;
}

const fmtQty = (q: number) => q.toLocaleString("fr-FR", { maximumFractionDigits: 3 });

async function get<T>(path: string): Promise<T> {
  const res = await fetch(path, { cache: "no-store" });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || "Requête impossible");
  return data as T;
}

function formatAmount(minor: number, currency: string): string {
  return formatMinor(minor, currency as Currency);
}

const PAYMENT_LABELS: Record<string, string> = {
  cash: "Espèces",
  card: "Carte",
  credit: "Crédit",
  transfer: "Virement",
};

export default function VendeurPage() {
  const router = useRouter();
  const [section, setSection] = useState<VendeurSection>("overview");

  const me = useQuery<Me>({
    queryKey: ["me"],
    queryFn: () => get<Me>("/api/me"),
  });
  const canAccessProtectedFeatures = Boolean(
    me.data?.organization && (me.data.role === "owner" || me.data.user?.cleared || me.data.user?.emailVerified || me.data.user?.manuallyApproved),
  );
  const approvalBlocked = Boolean(me.data?.organization && !canAccessProtectedFeatures);

  const salesToday = useQuery<{ count: number; totalByCurrency: { USD: number; CDF: number } }>({
    queryKey: ["vendeur-sales-today"],
    queryFn: () => get<{ count: number; totalByCurrency: { USD: number; CDF: number } }>("/api/sales?stats=today&mine=1"),
    enabled: canAccessProtectedFeatures,
  });
  const salesList = useQuery<SaleRow[]>({
    queryKey: ["vendeur-sales-list"],
    queryFn: () => get<SaleRow[]>("/api/sales?limit=30&mine=1"),
    enabled: canAccessProtectedFeatures,
  });
  const performance = useQuery<{
    revenue: number;
    salesCount: number;
    avgBasket: number;
    productsSold: number;
    voided: number;
    refunded: number;
    goalMinor: number;
    goalAchieved: number;
    goalReached: boolean;
    period: string;
  }>({
    queryKey: ["vendeur-performance"],
    queryFn: () => get<{
    revenue: number;
    salesCount: number;
    avgBasket: number;
    productsSold: number;
    voided: number;
    refunded: number;
    goalMinor: number;
    goalAchieved: number;
    goalReached: boolean;
    period: string;
  }>("/api/me/performance"),
    enabled: canAccessProtectedFeatures,
  });
  const customers = useQuery<CustomerRow[]>({
    queryKey: ["vendeur-customers"],
    queryFn: () => get<CustomerRow[]>("/api/customers"),
    enabled: canAccessProtectedFeatures,
  });
  const products = useQuery<ProductRow[]>({
    queryKey: ["vendeur-products"],
    queryFn: () => get<ProductRow[]>("/api/products"),
    enabled: canAccessProtectedFeatures,
  });

  const branding = useBranding(
    me.data?.organization
      ? {
          brandName: me.data.organization.brandName ?? null,
          logoUrl: me.data.organization.logoUrl ?? null,
          brandColor: me.data.organization.brandColor ?? null,
        }
      : undefined,
  );

  const themeMode = useState<ThemeMode>(getStoredMode)[0];
  useEffect(() => {
    const d = me.data;
    if (!me.isLoading && d && !d.authenticated) router.replace("/auth");
    if (!me.isLoading && d?.authenticated && !d.organization)
      router.replace("/post-auth");
  }, [me.data, me.isLoading, router]);

  const activeThemeId = me.data?.organization?.themeId ?? null;
  useEffect(() => {
    if (me.data?.organization) applyTheme(activeThemeId, themeMode);
    else clearTheme();
  }, [me.data?.organization, activeThemeId, themeMode]);

  if (me.isLoading || !me.data) {
    return (
      <main className="flex min-h-screen items-center justify-center">
        <Spinner />
      </main>
    );
  }
  if (!me.data.authenticated || !me.data.organization) return null;
  if (me.data.access?.level === "suspended") {
    return (
      <OrgSuspendedScreen
        access={me.data.access}
        orgName={me.data.organization.brandName ?? me.data.organization.name}
        onSignOut={() => signOut().then(() => router.replace("/auth"))}
      />
    );
  }

  if (me.data.memberStatus && me.data.memberStatus !== "active") {
    return <MemberBlockedScreen status={me.data.memberStatus} onSignOut={() => void signOut().then(() => router.replace("/auth"))} />;
  }

  const org = me.data.organization;
  const userName = me.data.user?.name ?? "Vendeur";
  const brandName = org.brandName ?? org.name;
  const brandLogo: string | null = branding?.logoUrl ?? org.logoUrl ?? null;

  // La caisse conserve les devises séparées : aucun total USD/CDF n'est additionné.
  const currency = salesList.data?.[0]?.currency ?? "CDF";

  return (
    <div className="flex min-h-screen bg-surface">
      <VendeurSidebar
        section={section}
        onNavigate={setSection}
        brandName={brandName}
        logoUrl={brandLogo}
        userName={userName}
        permissions={me.data.permissions ?? []}
        onSignOut={() => signOut().then(() => router.replace("/auth"))}
      />
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex items-center justify-between border-b border-border bg-background px-4 py-3 lg:px-6">
          <div className="flex items-center gap-2">
            <Store className="size-5 text-primary" />
            <h1 className="text-base font-extrabold tracking-tight">
              {section === "overview"
                ? "Tableau de bord vendeur"
                : section === "ventes"
                  ? "Mes ventes"
                  : section === "clients"
                    ? "Clients"
                    : section === "performance"
                      ? "Performance individuelle"
                      : section === "caisse"
                      ? "Ma caisse"
                      : section === "notifications"
                      ? "Mes notifications"
                      : (me.data.permissions ?? []).includes("products.view")
                      ? "Catalogue"
                      : "Tableau de bord vendeur"}
            </h1>
          </div>
          <div className="flex items-center gap-2">
            <TeamBar compact />
            <Button
              variant="primary"
              className="h-9 px-4 text-xs"
              onClick={() => router.push("/sales")}
            >
              <Store className="size-4" /> <span className="hidden sm:inline">Point de vente</span><span className="sm:hidden">Vendre</span>
            </Button>
          </div>
        </header>
        <VendeurMobileNav section={section} onNavigate={setSection} permissions={me.data.permissions ?? []} />
        <main className="mx-auto w-full max-w-4xl flex-1 space-y-5 p-4 sm:p-6">
          <OrgAccessBanner access={me.data.access} />
          {approvalBlocked ? <ApprovalBlockedNotice /> : <>
          {/* ============ SECTION : VUE D'ENSEMBLE ============ */}
          {section === "overview" && (
            <>
              <Reveal>
                <div className="grid grid-cols-2 gap-4">
                  <Stat
                    icon={Receipt}
                    label="Ventes aujourd'hui"
                    value={String(salesToday.data?.count ?? 0)}
                    tone="primary"
                  />
                  <Stat
                    icon={TrendingUp}
                    label="Total vendu aujourd’hui"
                    value={salesToday.data
                      ? `USD ${formatAmount(salesToday.data.totalByCurrency.USD, "USD")} · CDF ${formatAmount(salesToday.data.totalByCurrency.CDF, "CDF")}`
                      : "—"}
                    tone="warning"
                  />
                </div>
              </Reveal>

              <Reveal delay={0.05}>
                <Card title="Accès rapide" subtitle="Allez à l'action souhaitée." icon={LayoutDashboard}>
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    <button
                      type="button"
                      onClick={() => router.push("/sales")}
                      className="flex items-center justify-between rounded-control bg-surface-inset p-3 text-left transition-colors hover:bg-surface"
                    >
                      <span className="flex items-center gap-2 font-semibold">
                        <Store className="size-4 text-primary" /> Nouvel achat
                      </span>
                      <ArrowRight className="size-4 text-muted-foreground" />
                    </button>
                    <button
                      type="button"
                      onClick={() => setSection("ventes")}
                      className="flex items-center justify-between rounded-control bg-surface-inset p-3 text-left transition-colors hover:bg-surface"
                    >
                      <span className="flex items-center gap-2 font-semibold">
                        <Receipt className="size-4 text-primary" /> Voir mes ventes
                      </span>
                      <ArrowRight className="size-4 text-muted-foreground" />
                    </button>
                  </div>
                </Card>
              </Reveal>

              <Reveal delay={0.1}>
                <Card title="Ventes récentes" icon={Receipt}>
                  {salesList.isLoading ? (
                    <div className="flex justify-center py-4"><Spinner /></div>
                  ) : (salesList.data?.length ?? 0) === 0 ? (
                    <EmptyState icon={Receipt} title="Aucune vente" hint="Enregistrez une vente au point de vente." />
                  ) : (
                    <ul className="divide-y divide-border">
                      {salesList.data?.slice(0, 8).map((s) => (
                        <li key={s.id} className="flex items-center justify-between py-2">
                          <div className="min-w-0">
                            <p className="truncate text-sm font-semibold">{s.sellerName ?? "Vendeur"}</p>
                            <p className="text-xs text-muted-foreground">
                              {new Date(s.createdAt).toLocaleString("fr-FR")} · {PAYMENT_LABELS[s.paymentMethod] ?? s.paymentMethod}
                            </p>
                          </div>
                          <span className="text-sm font-bold tabular-nums">{formatAmount(Number(s.totalMinor) - Number(s.discountMinor), s.currency)}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </Card>
              </Reveal>
            </>
          )}

          {/* ============ SECTION : MES VENTES ============ */}
          {section === "ventes" && (
            <Reveal>
              <Card title="Mes ventes" subtitle="Historique des ventes enregistrées." icon={Receipt}>
                {salesList.isLoading ? (
                  <div className="flex justify-center py-4"><Spinner /></div>
                ) : (salesList.data?.length ?? 0) === 0 ? (
                  <EmptyState icon={Receipt} title="Aucune vente" hint="Enregistrez une vente au point de vente." />
                ) : (
                  <ul className="divide-y divide-border">
                    {salesList.data?.map((s) => (
                      <li key={s.id} className="flex items-center justify-between py-2.5">
                        <div className="min-w-0">
                          <p className="truncate text-sm font-semibold">{s.sellerName ?? "Vendeur"}</p>
                          <p className="text-xs text-muted-foreground">
                            {new Date(s.createdAt).toLocaleString("fr-FR")} · {PAYMENT_LABELS[s.paymentMethod] ?? s.paymentMethod}
                          </p>
                        </div>
                        <span className="text-sm font-bold tabular-nums">{formatAmount(Number(s.totalMinor) - Number(s.discountMinor), s.currency)}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </Card>
            </Reveal>
          )}

          {/* ============ SECTION : PERFORMANCE INDIVIDUELLE ============ */}
          {section === "performance" && (
            <>
              <Reveal>
                <Card title="Performance individuelle" subtitle="Vos chiffres sur le mois en cours." icon={Target}>
                  <div className="grid grid-cols-2 gap-4">
                    <Stat
                      icon={Receipt}
                      label="Ventes (mois)"
                      value={String(performance.data?.salesCount ?? 0)}
                      tone="primary"
                    />
                    <Stat
                      icon={TrendingUp}
                      label={`CA (${currency})`}
                      value={formatAmount(performance.data?.revenue ?? 0, currency)}
                      tone="warning"
                    />
                    <Stat
                      icon={Package}
                      label="Produits vendus"
                      value={String(performance.data?.productsSold ?? 0)}
                      tone="primary"
                    />
                    <Stat
                      icon={Receipt}
                      label="Panier moyen"
                      value={formatAmount(performance.data?.avgBasket ?? 0, currency)}
                      tone="primary"
                    />
                    <Stat
                      icon={Target}
                      label="Annulés / Retours"
                      value={`${performance.data?.voided ?? 0} / ${performance.data?.refunded ?? 0}`}
                      tone="primary"
                    />
                    <Stat
                      icon={TrendingUp}
                      label="Objectif mensuel"
                      value={
                        (performance.data?.goalMinor ?? 0) > 0
                          ? `${performance.data?.goalAchieved ?? 0}%`
                          : "Aucun"
                      }
                      tone={performance.data?.goalReached ? "primary" : "warning"}
                    />
                  </div>
                </Card>
              </Reveal>
              {(performance.data?.goalMinor ?? 0) > 0 ? (
                <Reveal delay={0.05}>
                  <Card title="Progression de l'objectif" icon={Target}>
                    <div className="mb-2 flex items-center justify-between text-sm font-semibold">
                      <span>{formatAmount(performance.data?.revenue ?? 0, currency)}</span>
                      <span className="text-muted-foreground">
                        {formatAmount(performance.data?.goalMinor ?? 0, currency)}
                      </span>
                    </div>
                    <div className="h-2.5 w-full overflow-hidden rounded-full bg-surface-inset">
                      <div
                        className={`h-full rounded-full ${performance.data?.goalReached ? "bg-success" : "bg-primary"}`}
                        style={{ width: `${Math.min(100, performance.data?.goalAchieved ?? 0)}%` }}
                      />
                    </div>
                    <p className="mt-2 text-xs text-muted-foreground">
                      {performance.data?.goalReached
                        ? "Objectif atteint pour le mois en cours."
                        : `${performance.data?.goalAchieved ?? 0}% de l'objectif réalisé.`}
                    </p>
                  </Card>
                </Reveal>
              ) : null}
            </>
          )}

          {/* ============ SECTION : CLIENTS ============ */}
          {section === "clients" && (
            <Reveal>
              <Card title="Clients" subtitle="Vos clients et leurs crédits." icon={Users}>
                {customers.isLoading ? (
                  <div className="flex justify-center py-4"><Spinner /></div>
                ) : (customers.data?.length ?? 0) === 0 ? (
                  <EmptyState icon={Users} title="Aucun client" hint="Les clients sont saisis lors de la vente." />
                ) : (
                  <ul className="divide-y divide-border">
                    {customers.data?.map((c) => (
                      <li key={c.id} className="flex items-center justify-between py-2.5">
                        <div className="flex min-w-0 items-center gap-2.5">
                          <Avatar name={c.name} className="size-8" />
                          <div className="min-w-0">
                            <p className="truncate text-sm font-semibold">{c.name}</p>
                            <p className="flex items-center gap-1 text-xs text-muted-foreground">
                              <Phone className="size-3" /> {c.phone ?? "sans téléphone"}
                            </p>
                          </div>
                        </div>
                        <div className="flex flex-col items-end gap-1">
                          {Number(c.creditUsdMinor ?? 0) > 0 ? <Badge tone="warning">USD · {formatAmount(Number(c.creditUsdMinor), "USD")}</Badge> : null}
                          {Number(c.creditCdfMinor ?? 0) > 0 ? <Badge tone="warning">CDF · {formatAmount(Number(c.creditCdfMinor), "CDF")}</Badge> : null}
                          {Number(c.creditMinor) > 0 ? <span className="text-[10px] text-muted-foreground" title="Ancien solde sans devise fiable">Ancien solde non ventilé · {Number(c.creditMinor)}</span> : null}
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </Card>
            </Reveal>
          )}

          {/* ============ SECTION : STOCK EN LECTURE SEULE ============ */}
          {/* 0023 — R2: the cashier opens / closes his cash drawer from his own space. */}
          {section === "caisse" && (me.data.permissions ?? []).some((p) => p === "cash.open" || p === "cash.view") && <CashPanel />}
          {section === "notifications" && <NotificationPrefsPanel mutes={me.data.notificationMutes ?? []} />}

          {section === "stock" && (me.data.permissions ?? []).includes("inventory.view") && (
            <div className="space-y-3">
              <div>
                <h2 className="text-lg font-extrabold tracking-tight">Stock — consultation</h2>
                <p className="text-sm text-muted-foreground">Vous pouvez consulter les quantités; les mouvements restent réservés aux personnes autorisées.</p>
              </div>
              <StockPanel canEdit={false} />
            </div>
          )}

          {/* ============ SECTION : CATALOGUE ============ */}
          {section === "catalogue" && (me.data.permissions ?? []).includes("products.view") && (
            <Reveal>
              <Card title="Catalogue" subtitle="Produits disponibles à la vente (lecture)." icon={Package}>
                {products.isLoading ? (
                  <div className="flex justify-center py-4"><Spinner /></div>
                ) : (products.data?.length ?? 0) === 0 ? (
                  <EmptyState icon={Package} title="Aucun produit" hint="Le propriétaire crée les produits." />
                ) : (
                  <ul className="divide-y divide-border">
                    {products.data?.map((p) => (
                      <li key={p.id} className="flex items-center justify-between py-2.5">
                        <div className="min-w-0">
                          <p className="truncate text-sm font-semibold">{p.name}</p>
                          <p className="text-xs text-muted-foreground">
                            {p.categoryName ? `${p.categoryName} · ` : ""}
                            {p.kind === "service" || p.itemType === "recipe"
                              ? (p.kind === "service" ? "service" : "plat")
                              : `stock ${p.totalStock == null ? "—" : fmtQty(p.totalStock)}${p.unit && p.unit !== "pièce" ? ` ${p.unit}` : ""}`}
                            {p.unusableStock ? ` (dont ${fmtQty(p.unusableStock)} périmé/bloqué)` : ""}
                          </p>
                          {p.itemType === "variant" && (p.variants?.length ?? 0) > 0 && (
                            <p className="mt-1 flex flex-wrap gap-1">
                              {p.variants!.map((v) => (
                                <span
                                  key={v.id}
                                  className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${(v.stock ?? 0) > 0 ? "bg-success-soft text-success" : "bg-surface-inset text-muted-foreground line-through"}`}
                                >
                                  {v.name} · {fmtQty(v.stock ?? 0)}
                                </span>
                              ))}
                            </p>
                          )}
                        </div>
                        <span className="text-sm font-semibold tabular-nums">
                          {p.priceUsdMinor != null ? `${formatAmount(p.priceUsdMinor, "USD")}` : ""}
                          {p.priceUsdMinor != null && p.priceCdfMinor != null ? " / " : ""}
                          {p.priceCdfMinor != null ? formatAmount(p.priceCdfMinor, "CDF") : ""}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </Card>
            </Reveal>
          )}
          </>}
        </main>
      </div>
    </div>
  );
}
