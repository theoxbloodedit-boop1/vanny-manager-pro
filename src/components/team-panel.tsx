"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { BellRing, ChevronDown, ChevronUp, KeyRound, ShieldCheck, ShoppingBag, Target, UserCog } from "lucide-react";
import { useState } from "react";
import { Badge, Button, Card, Input, Segmented, Spinner } from "@/components/ui";
import { getJson, patchJson, postJson } from "@/lib/http-client";
import { usePush } from "@/components/team-bar";

/**
 * 0023 — "Équipe" version pro (Owner/Admin) + préférences de notifications
 * (tout le monde) + mode de vente imposé (Owner).
 */

const ROLE_LABELS: Record<string, string> = {
  owner: "Propriétaire",
  admin: "Administrateur",
  manager: "Manager",
  cashier: "Caissier",
  seller: "Vendeur",
  stock_manager: "Gestionnaire de stock",
  accountant: "Comptable",
};

/** Plain-French label for each permission the Owner can switch per person. */
export const PERMISSION_LABELS: Record<string, string> = {
  "sales.discount": "Faire des remises",
  "sales.credit": "Vendre à crédit",
  "sales.price_override": "Modifier un prix à la vente",
  "sales.cancel": "Annuler une vente",
  "sales.refund": "Rembourser une vente",
  "reports.view": "Voir les rapports",
  "reports.export": "Exporter les rapports",
  "products.create": "Créer des produits",
  "products.update": "Modifier des produits",
  "categories.manage": "Gérer les catégories",
  "promotions.manage": "Gérer les promotions",
  "inventory.view": "Voir le stock",
  "inventory.adjust": "Ajuster le stock",
  "inventory.transfer": "Transférer du stock",
  "customers.manage": "Créer / modifier des clients",
  "suppliers.view": "Voir les fournisseurs",
  "suppliers.manage": "Gérer les fournisseurs",
  "expenses.create": "Saisir des dépenses",
  "expenses.view": "Voir les dépenses",
  "cash.open": "Ouvrir la caisse",
  "cash.close": "Fermer la caisse",
  "cash.view": "Voir les caisses",
  "vault.view": "Voir le coffre-fort",
  "vault.deposit": "Déposer au coffre-fort",
};

interface TeamMember {
  memberId: string;
  userId: string;
  role: string;
  sellerGoalMinor: number;
  status: "active" | "suspended" | "removed";
  statusReason: string | null;
  grants: string[];
  denies: string[];
  permissions: string[];
  branchIds: string[];
  lastActivityAt: string | null;
}
interface Overview {
  delegable: string[];
  members: TeamMember[];
}
interface BasicMember {
  id: string;
  userId: string;
  role: string;
  user: { name: string; email: string; phone?: string | null };
}
interface BasicBranch {
  id: string;
  name: string;
}

function roleDefaults(member: TeamMember) {
  // permissions = role ∪ grants − denies  →  role = permissions − grants ∪ denies
  const set = new Set(member.permissions);
  for (const g of member.grants) set.delete(g);
  for (const d of member.denies) set.add(d);
  return set;
}

function MemberControls({
  m,
  info,
  branches,
  delegable,
  isSelf,
  currency,
  onChanged,
}: {
  m: TeamMember;
  info: BasicMember | undefined;
  branches: BasicBranch[];
  delegable: string[];
  isSelf: boolean;
  currency: string;
  onChanged: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const [reason, setReason] = useState("");
  const goalExp = currency === "CDF" ? 0 : 2;
  const [goal, setGoal] = useState(m.sellerGoalMinor ? String(m.sellerGoalMinor / 10 ** goalExp) : "");
  const isOwner = m.role.includes("owner");
  const defaults = roleDefaults(m);
  const name = info?.user.name ?? "Membre";
  const roleLabel = m.role.split(",").map((r) => ROLE_LABELS[r] ?? r).join(", ");

  async function act(key: string, fn: () => Promise<unknown>) {
    setBusy(key);
    setError(undefined);
    try {
      await fn();
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Action impossible");
    } finally {
      setBusy(undefined);
    }
  }

  function togglePermission(p: string, on: boolean) {
    const grants = new Set(m.grants);
    const denies = new Set(m.denies);
    grants.delete(p);
    denies.delete(p);
    const byRole = defaults.has(p);
    if (on && !byRole) grants.add(p);
    if (!on && byRole) denies.add(p);
    return act(`perm-${p}`, () => postJson("/api/team/permissions", { memberId: m.memberId, grants: [...grants], denies: [...denies] }));
  }

  const statusBadge =
    m.status === "active" ? <Badge tone="success">Actif</Badge> : m.status === "suspended" ? <Badge tone="warning">Suspendu</Badge> : <Badge tone="danger">Retiré</Badge>;

  return (
    <li className="py-3" data-testid={`team-member-${m.memberId}`}>
      <button type="button" onClick={() => setOpen((o) => !o)} className="flex w-full items-center justify-between gap-3 text-left" aria-expanded={open}>
        <span className="min-w-0">
          <span className="block truncate text-sm font-semibold">
            {name}
            {isSelf ? " (vous)" : ""}
          </span>
          <span className="block truncate text-xs text-muted-foreground">
            {roleLabel}
            {m.grants.length + m.denies.length > 0 ? ` · ${m.grants.length + m.denies.length} droit(s) personnalisé(s)` : ""}
            {m.lastActivityAt ? ` · actif le ${new Date(m.lastActivityAt).toLocaleDateString("fr-FR")}` : ""}
          </span>
        </span>
        <span className="flex shrink-0 items-center gap-2">
          {statusBadge}
          {open ? <ChevronUp className="size-4" aria-hidden /> : <ChevronDown className="size-4" aria-hidden />}
        </span>
      </button>

      {open && (
        <div className="mt-3 space-y-4 rounded-control bg-surface-inset p-3">
          {isOwner ? (
            <p className="text-sm text-muted-foreground">Le propriétaire a tous les droits. Il ne peut être ni suspendu ni limité.</p>
          ) : (
            <>
              {/* Status */}
              <div className="space-y-2">
                <p className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wide text-muted-foreground">
                  <UserCog className="size-3.5" aria-hidden /> Accès
                </p>
                {m.status !== "active" && m.statusReason && <p className="text-xs text-muted-foreground">Motif : {m.statusReason}</p>}
                {m.status === "active" ? (
                  <div className="space-y-2">
                    <Input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Motif (obligatoire pour suspendre ou retirer)" maxLength={300} aria-label={`Motif pour ${name}`} />
                    <div className="flex flex-wrap gap-2">
                      <Button
                        variant="outline"
                        className="min-h-10"
                        disabled={isSelf || reason.trim().length < 3}
                        loading={busy === "suspend"}
                        onClick={() => act("suspend", () => postJson("/api/team/status", { memberId: m.memberId, status: "suspended", reason: reason.trim() }))}
                      >
                        Suspendre
                      </Button>
                      <Button
                        variant="danger"
                        className="min-h-10"
                        disabled={isSelf || reason.trim().length < 3}
                        loading={busy === "remove"}
                        onClick={() => {
                          if (!window.confirm(`Retirer ${name} de l’équipe ? Ses ventes passées restent dans l’historique. Vous pourrez le réactiver plus tard.`)) return;
                          void act("remove", () => postJson("/api/team/status", { memberId: m.memberId, status: "removed", reason: reason.trim() }));
                        }}
                      >
                        Retirer de l’équipe
                      </Button>
                    </div>
                    <p className="text-xs text-muted-foreground">L’effet est immédiat : la personne ne peut plus vendre ni rien consulter, même déjà connectée.</p>
                  </div>
                ) : (
                  <Button className="min-h-10" loading={busy === "reactivate"} onClick={() => act("reactivate", () => postJson("/api/team/status", { memberId: m.memberId, status: "active" }))}>
                    Réactiver l’accès
                  </Button>
                )}
              </div>

              {/* Branches */}
              <div className="space-y-2">
                <p className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wide text-muted-foreground">
                  <ShoppingBag className="size-3.5" aria-hidden /> Succursales où il/elle peut travailler
                </p>
                <div className="flex flex-wrap gap-2">
                  {branches.map((b) => {
                    const has = m.branchIds.includes(b.id);
                    return (
                      <label key={b.id} className={`flex cursor-pointer items-center gap-2 rounded-pill border px-3 py-1.5 text-sm ${has ? "border-primary bg-primary-soft text-primary" : "border-border"}`}>
                        <input
                          type="checkbox"
                          checked={has}
                          disabled={busy === `branch-${b.id}`}
                          onChange={(e) =>
                            act(`branch-${b.id}`, () =>
                              e.target.checked
                                ? postJson("/api/branches/access", { branchId: b.id, userId: m.userId })
                                : postJson("/api/team/branch-revoke", { branchId: b.id, userId: m.userId }),
                            )
                          }
                        />
                        {b.name}
                      </label>
                    );
                  })}
                </div>
              </div>

              {/* À-la-carte permissions */}
              <div className="space-y-2">
                <p className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wide text-muted-foreground">
                  <KeyRound className="size-3.5" aria-hidden /> Droits (en plus ou en moins du rôle)
                </p>
                <div className="grid grid-cols-1 gap-1 sm:grid-cols-2">
                  {delegable.map((p) => {
                    const on = m.permissions.includes(p);
                    const custom = m.grants.includes(p) || m.denies.includes(p);
                    return (
                      <label key={p} className="flex items-center gap-2 rounded-control px-2 py-1.5 text-sm hover:bg-surface">
                        <input type="checkbox" checked={on} disabled={!!busy} onChange={(e) => void togglePermission(p, e.target.checked)} />
                        <span className={custom ? "font-semibold text-primary" : ""}>{PERMISSION_LABELS[p] ?? p}</span>
                        {custom && <span className="text-[0.65rem] text-muted-foreground">(personnalisé)</span>}
                      </label>
                    );
                  })}
                </div>
                {m.grants.length + m.denies.length > 0 && (
                  <button
                    type="button"
                    className="text-xs font-semibold text-primary hover:underline"
                    onClick={() => act("reset", () => postJson("/api/team/permissions", { memberId: m.memberId, grants: [], denies: [] }))}
                  >
                    Revenir aux droits par défaut du rôle
                  </button>
                )}
              </div>

              {/* Seller goal */}
              {(m.role.includes("seller") || m.role.includes("cashier")) && (
                <div className="space-y-2">
                  <p className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wide text-muted-foreground">
                    <Target className="size-3.5" aria-hidden /> Objectif de ventes du mois ({currency})
                  </p>
                  <div className="flex gap-2">
                    <Input inputMode="decimal" value={goal} onChange={(e) => setGoal(e.target.value.replace(/[^0-9.,]/g, ""))} placeholder="0 = aucun objectif" aria-label={`Objectif de ${name}`} />
                    <Button
                      variant="outline"
                      className="min-h-11"
                      loading={busy === "goal"}
                      onClick={() => act("goal", () => postJson("/api/members/goal", { memberId: m.memberId, goalMinor: Math.round(Number(goal.replace(",", ".") || 0) * 10 ** goalExp) }))}
                    >
                      Enregistrer
                    </Button>
                  </div>
                </div>
              )}
            </>
          )}
          {error && <p className="text-sm text-accent">{error}</p>}
        </div>
      )}
    </li>
  );
}

export function TeamControlsPanel({
  members,
  branches,
  meId,
  currency,
}: {
  members: BasicMember[];
  branches: BasicBranch[];
  meId: string;
  currency: string;
}) {
  const qc = useQueryClient();
  const team = useQuery({ queryKey: ["team"], queryFn: () => getJson<Overview>("/api/team") });
  const byMember = new Map(members.map((m) => [m.id, m]));
  return (
    <Card
      title="Accès et droits de chaque personne"
      subtitle="Suspendre, retirer, choisir les succursales, ajouter ou enlever un droit précis. Effet immédiat, tout est tracé dans l’Activité."
      icon={ShieldCheck}
    >
      {team.isLoading ? (
        <div className="flex justify-center py-4">
          <Spinner />
        </div>
      ) : team.isError ? (
        <p className="text-sm text-muted-foreground">{(team.error as Error).message}</p>
      ) : (
        <ul className="divide-y divide-border">
          {(team.data?.members ?? []).map((m) => (
            <MemberControls
              key={`${m.memberId}-${m.status}-${m.grants.join()}-${m.denies.join()}`}
              m={m}
              info={byMember.get(m.memberId)}
              branches={branches}
              delegable={team.data?.delegable ?? []}
              isSelf={m.userId === meId}
              currency={currency}
              onChanged={() => {
                void qc.invalidateQueries({ queryKey: ["team"] });
                void qc.invalidateQueries({ queryKey: ["branches"] });
              }}
            />
          ))}
        </ul>
      )}
    </Card>
  );
}

/** Owner: impose the sale rhythm for everyone, or leave the choice to each seller. */
export function PosModePanel({ value }: { value: "free" | "simple" | "expert" }) {
  const qc = useQueryClient();
  const [mode, setMode] = useState(value);
  const [saved, setSaved] = useState<string>();
  const [error, setError] = useState<string>();
  async function save(next: "free" | "simple" | "expert") {
    setMode(next);
    setSaved(undefined);
    setError(undefined);
    try {
      await patchJson("/api/organization/pos-mode", { posMode: next });
      setSaved("Enregistré — appliqué à toute l’équipe.");
      void qc.invalidateQueries({ queryKey: ["me"] });
    } catch (e) {
      setError(e instanceof Error ? e.message : "Enregistrement impossible");
    }
  }
  return (
    <Card title="Mode de vente" subtitle="Vente simple : produit → payé, en 3 touches. Vente experte : client, remises, crédit, devises." icon={ShoppingBag}>
      <Segmented
        value={mode}
        onChange={(v) => void save(v)}
        options={[
          { value: "free", label: "Au choix du vendeur" },
          { value: "simple", label: "Toujours simple" },
          { value: "expert", label: "Toujours expert" },
        ]}
      />
      {saved && <p className="mt-2 text-xs text-success">{saved}</p>}
      {error && <p className="mt-2 text-xs text-accent">{error}</p>}
    </Card>
  );
}

/** Everyone: which alerts I receive + activate push on this device. */
export function NotificationPrefsPanel({ mutes }: { mutes: string[] }) {
  const qc = useQueryClient();
  const types = useQuery({ queryKey: ["notification-types"], queryFn: () => getJson<{ types: Record<string, string> }>("/api/notifications/preferences") });
  const [muted, setMuted] = useState<string[]>(mutes);
  const [msg, setMsg] = useState<string>();
  const push = usePush();

  async function toggle(type: string, on: boolean) {
    const next = on ? muted.filter((m) => m !== type) : [...muted, type];
    setMuted(next);
    try {
      await postJson("/api/notifications/preferences", { mutes: next });
      setMsg(undefined);
      void qc.invalidateQueries({ queryKey: ["me"] });
    } catch (e) {
      setMsg(e instanceof Error ? e.message : "Enregistrement impossible");
    }
  }

  return (
    <Card title="Mes notifications" subtitle="Choisissez les alertes que vous voulez recevoir (cloche + téléphone)." icon={BellRing}>
      <div className="mb-3 rounded-control bg-surface-inset p-3 text-sm">
        {push.state === "unsupported" && <p className="text-muted-foreground">Ce navigateur ne gère pas les notifications push. Sur iPhone : ajoutez l’appli à l’écran d’accueil d’abord.</p>}
        {push.state === "unavailable" && <p className="text-muted-foreground">Les notifications sur téléphone ne sont pas encore activées sur ce serveur. La cloche fonctionne.</p>}
        {push.state === "denied" && <p className="text-muted-foreground">Notifications bloquées dans le navigateur : autorisez-les via l’icône 🔒 à côté de l’adresse.</p>}
        {(push.state === "default" || push.state === "working" || (push.state === "granted" && !push.subscribed)) && (
          <div className="flex items-center justify-between gap-3">
            <p className="text-muted-foreground">Recevoir les alertes sur cet appareil, même appli fermée.</p>
            <Button className="min-h-10 shrink-0" loading={push.state === "working"} onClick={() => void push.enable()}>
              Activer
            </Button>
          </div>
        )}
        {push.state === "granted" && push.subscribed && <p className="text-success">✓ Cet appareil reçoit les notifications.</p>}
      </div>
      <div className="grid grid-cols-1 gap-1 sm:grid-cols-2">
        {Object.entries(types.data?.types ?? {}).map(([type, label]) => (
          <label key={type} className="flex items-center gap-2 rounded-control px-2 py-1.5 text-sm hover:bg-surface">
            <input type="checkbox" checked={!muted.includes(type)} onChange={(e) => void toggle(type, e.target.checked)} />
            {label}
          </label>
        ))}
      </div>
      {msg && <p className="mt-2 text-xs text-accent">{msg}</p>}
    </Card>
  );
}
