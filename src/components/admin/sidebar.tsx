"use client";

import {
  Banknote,
  CircleDollarSign,
  Clock3,
  Boxes,
  LayoutDashboard,
  LogOut,
  Palette,
  Package,
  Receipt,
  Store,
  Users,
  Truck,
  Smartphone,
  ScrollText,
  BarChart3,
  CreditCard,
  type LucideIcon,
} from "lucide-react";
import Link from "next/link";
import { Logo } from "@/components/ui";

/**
 * ADR-0020 — ADMIN SIDEBAR.
 *
 * Left navigation for the redesigned dashboard. Gives the owner full,
 * one-tap control over every section. The active state is derived from the
 * `section` prop; the header brand (logo + name) is rendered by the shell.
 */

export type AdminSection =
  | "overview"
  | "catalog"
  | "clients"
  | "stock"
  | "team"
  | "branches"
  | "branding"
  | "settings"
  | "vault"
  | "expenses"
  | "suppliers"
  | "sync"
  | "activity"
  | "cash"
  | "rapports";

interface NavItem {
  id: AdminSection;
  label: string;
  icon: LucideIcon;
  /**
   * Required business permission(s) to see this nav entry. An empty/absent
   * list means always visible (e.g. the overview). A user sees the entry when
   * they hold ANY of the listed permissions. This keeps the navigation in
   * step with the server-side RBAC (`authorize`) so roles never land on a
   * section they cannot use.
   */
  perm?: string[];
}

const NAV: NavItem[] = [
  { id: "overview", label: "Vue d'ensemble", icon: LayoutDashboard },
  { id: "rapports", label: "Rapports", icon: BarChart3, perm: ["reports.view"] },
  { id: "catalog", label: "Catalogue", icon: Package, perm: ["products.view"] },
  { id: "clients", label: "Clients", icon: Users, perm: ["customers.view"] },
  { id: "stock", label: "Stock", icon: Boxes, perm: ["inventory.view"] },
  { id: "vault", label: "Coffre-fort", icon: Banknote, perm: ["vault.view"] },
  { id: "expenses", label: "Dépenses", icon: Banknote, perm: ["expenses.view"] },
  { id: "suppliers", label: "Fournisseurs", icon: Truck, perm: ["suppliers.view"] },
  { id: "sync", label: "Synchronisation", icon: Smartphone, perm: ["audit.view"] },
  { id: "activity", label: "Activité", icon: ScrollText, perm: ["audit.view"] },
  { id: "cash", label: "Gestion de caisse", icon: CircleDollarSign, perm: ["cash.view"] },
  { id: "team", label: "Équipe", icon: Users, perm: ["members.invite", "members.manage"] },
  { id: "branches", label: "Succursales", icon: Store, perm: ["branches.manage"] },
  { id: "branding", label: "Identité", icon: Palette, perm: ["org.settings.manage"] },
  { id: "settings", label: "Paramètres entreprise", icon: Clock3, perm: ["org.settings.manage"] },
];

/** True if the user's permission set grants at least one required permission. */
function canSee(item: NavItem, permissions: string[]): boolean {
  if (!item.perm || item.perm.length === 0) return true;
  return item.perm.some((p) => permissions.includes(p));
}

export function AdminSidebar({
  section,
  onNavigate,
  brandName,
  logoUrl,
  userName,
  onSignOut,
  permissions,
  billing,
}: {
  section: AdminSection;
  onNavigate: (s: AdminSection) => void;
  brandName: string;
  logoUrl: string | null;
  userName: string;
  onSignOut: () => void;
  permissions: string[];
  /** Owner/admin: show « Abonnement » (with a short status like « Essai · 12 j »). */
  billing?: { note: string | null; urgent: boolean } | null | undefined;
}) {
  return (
    <aside className="hidden h-screen w-full flex-col border-r border-border bg-background lg:flex lg:w-64 lg:shrink-0">
      {/* Brand */}
      <div className="flex h-16 items-center gap-2.5 border-b border-border px-4">
        {logoUrl ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={logoUrl} alt="" className="size-8 rounded-control object-contain" />
        ) : (
          <Logo compact />
        )}
        <div className="min-w-0">
          <p className="truncate text-sm font-extrabold tracking-tight">
            {brandName || "VANNY"}
          </p>
          <p className="text-[0.65rem] font-bold tracking-[0.18em] text-muted-foreground">
            MANAGER PRO
          </p>
        </div>
      </div>

      {/* Nav */}
      <nav className="flex-1 space-y-1 overflow-y-auto p-3">
        {permissions.includes("sales.create") && (
          <Link
            href="/sales"
            className="flex w-full items-center gap-3 rounded-control bg-primary-soft px-3 py-2.5 text-sm font-bold text-primary transition-colors hover:bg-primary"
          >
            <Receipt className="size-4.5 shrink-0" aria-hidden />
            <span>Point de vente</span>
          </Link>
        )}
        {billing && <BillingLink billing={billing} />}
        {NAV.filter((item) => canSee(item, permissions)).map((item) => {
          const Icon = item.icon;
          const active = section === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => onNavigate(item.id)}
              className={`flex w-full items-center gap-3 rounded-control px-3 py-2.5 text-sm font-semibold transition-colors ${
                active
                  ? "bg-primary-soft text-primary"
                  : "text-muted-foreground hover:bg-surface hover:text-foreground"
              }`}
            >
              <Icon className="size-4.5 shrink-0" aria-hidden />
              <span>{item.label}</span>
            </button>
          );
        })}
      </nav>

      {/* User + sign out */}
      <div className="border-t border-border p-3">
        <div className="mb-2 flex items-center gap-2 rounded-control bg-surface px-3 py-2">
          <span className="flex size-8 items-center justify-center rounded-full bg-primary-soft text-xs font-bold text-primary">
            {userName.slice(0, 1).toUpperCase()}
          </span>
          <div className="min-w-0">
            <p className="truncate text-sm font-semibold">{userName}</p>
            <p className="truncate text-[0.65rem] text-muted-foreground">
              Espace sécurisé
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={onSignOut}
          className="flex w-full items-center gap-2 rounded-control px-3 py-2 text-sm font-semibold text-muted-foreground transition-colors hover:bg-surface hover:text-accent"
        >
          <LogOut className="size-4" aria-hidden />
          Déconnexion
        </button>
      </div>
    </aside>
  );
}

/** « Abonnement » entry (owner/admin) — opens /abonnement (see / pay). */
function BillingLink({ billing, compact = false }: { billing: { note: string | null; urgent: boolean }; compact?: boolean }) {
  return (
    <Link
      href="/abonnement"
      data-testid="nav-abonnement"
      className={
        compact
          ? `flex shrink-0 items-center gap-1.5 rounded-control px-3 py-2 text-xs font-bold ${billing.urgent ? "bg-warning-soft text-warning" : "bg-success-soft text-success"}`
          : `flex w-full items-center gap-3 rounded-control px-3 py-2.5 text-sm font-bold transition-colors ${billing.urgent ? "bg-warning-soft text-warning" : "text-success hover:bg-success-soft"}`
      }
    >
      <CreditCard className={compact ? "size-4 shrink-0" : "size-4.5 shrink-0"} aria-hidden />
      <span>Abonnement</span>
      {billing.note && !compact ? (
        <span className="ml-auto rounded-full bg-background px-2 py-0.5 text-[0.65rem] font-extrabold">{billing.note}</span>
      ) : null}
    </Link>
  );
}

/** Mobile top bar — compact nav for small screens (sidebar hidden < lg). */
export function AdminMobileNav({
  section,
  onNavigate,
  permissions,
  billing,
}: {
  section: AdminSection;
  onNavigate: (s: AdminSection) => void;
  permissions: string[];
  billing?: { note: string | null; urgent: boolean } | null | undefined;
}) {
  return (
    <div className="flex gap-1 overflow-x-auto border-b border-border bg-background p-2 lg:hidden">
      {billing && <BillingLink billing={billing} compact />}
      {NAV.filter((item) => canSee(item, permissions)).map((item) => {
        const Icon = item.icon;
        const active = section === item.id;
        return (
          <button
            key={item.id}
            type="button"
            onClick={() => onNavigate(item.id)}
            className={`flex shrink-0 items-center gap-1.5 rounded-control px-3 py-2 text-xs font-semibold transition-colors ${
              active
                ? "bg-primary-soft text-primary"
                : "text-muted-foreground hover:bg-surface"
            }`}
          >
            <Icon className="size-3.5" aria-hidden />
            {item.label}
          </button>
        );
      })}
    </div>
  );
}
