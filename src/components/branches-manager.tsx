"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowRightLeft,
  Building2,
  CheckCircle2,
  History,
  PauseCircle,
  Pencil,
  PlayCircle,
  Plus,
  Store,
  Trash2,
  UserCog,
  Users,
  Wallet,
} from "lucide-react";
import { useMemo, useState } from "react";
import { ApiErrorText, Badge, Button, Card, EmptyState, Field, Input, Select, Spinner } from "@/components/ui";
import { deleteJson, getJson, patchJson, postJson } from "@/lib/http-client";
import { useActivities } from "@/components/catalog-wizard";
import { PERMISSION_LABELS } from "@/components/team-panel";

/**
 * 0024 — Succursales (lieux) + « Gestionnaire des succursales et du
 * personnel » (affectations) + Command Center de l'Owner.
 *
 * Rappel métier affiché à l'écran :
 *   Entreprise (à vous) → Succursales (lieux, chacune avec son activité,
 *   son stock, sa caisse) → Affectations (une personne, un rôle par lieu).
 * Toutes les vérifications sont faites par le serveur : cacher un bouton
 * n'est jamais la sécurité.
 */

const SECTORS: { value: string; label: string; emoji: string }[] = [
  { value: "clothing", label: "Boutique d’habits", emoji: "👕" },
  { value: "bar_restaurant", label: "Bar / restaurant", emoji: "🍺" },
  { value: "pharmacy", label: "Pharmacie", emoji: "💊" },
  { value: "salon", label: "Salon de coiffure / beauté", emoji: "💇" },
  { value: "grocery", label: "Alimentation", emoji: "🛒" },
  { value: "general", label: "Commerce général", emoji: "🏪" },
];
const sectorEmoji = (s?: string) => SECTORS.find((x) => x.value === s)?.emoji ?? "🏪";

export interface BranchRow {
  id: string;
  name: string;
  code: string | null;
  address: string | null;
  phone: string | null;
  isActive: boolean;
  allowedCurrencies: string[];
  managerUserId: string | null;
  primaryActivityId: string | null;
  activities: { id: string; name: string; sector: string }[];
  myRole: string;
  myRoleLabel: string;
  myJobTitle: string | null;
  myStatus: "active" | "suspended";
}

interface MemberRow {
  userId: string;
  role: string;
  user: { name: string; email: string };
}

function fmt(minor: number, cur: "USD" | "CDF") {
  return cur === "USD"
    ? `${(minor / 100).toLocaleString("fr-FR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} $`
    : `${Math.round(minor).toLocaleString("fr-FR")} FC`;
}

function useAct() {
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  async function act(key: string, fn: () => Promise<unknown>, after?: () => void) {
    setBusy(key);
    setError(undefined);
    try {
      await fn();
      after?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Action impossible");
    } finally {
      setBusy(undefined);
    }
  }
  return { busy, error, act, setError };
}

// ---------------------------------------------------------------------------
// Succursales : liste, création (avec activité), modification, désactivation
// ---------------------------------------------------------------------------

type FormState = {
  id?: string;
  name: string;
  code: string;
  address: string;
  phone: string;
  activityMode: "existing" | "new" | "none";
  activityId: string;
  sector: string;
  usd: boolean;
  cdf: boolean;
  managerUserId: string;
};

const emptyForm: FormState = {
  name: "",
  code: "",
  address: "",
  phone: "",
  activityMode: "new",
  activityId: "",
  sector: "",
  usd: true,
  cdf: true,
  managerUserId: "",
};

export function BranchesManager({ canManage }: { canManage: boolean }) {
  const qc = useQueryClient();
  const branches = useQuery({ queryKey: ["branches"], queryFn: () => getJson<BranchRow[]>("/api/branches") });
  const activities = useActivities(canManage);
  const members = useQuery({
    queryKey: ["members"],
    queryFn: () => getJson<{ members: MemberRow[] }>("/api/members").then((r) => r.members),
    enabled: canManage,
  });
  const [form, setForm] = useState<FormState | null>(null);
  const { busy, error, act } = useAct();
  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["branches"] });
    qc.invalidateQueries({ queryKey: ["branch-staff"] });
    qc.invalidateQueries({ queryKey: ["catalog-activities"] });
    qc.invalidateQueries({ queryKey: ["command-center"] });
  };

  function edit(b: BranchRow) {
    setForm({
      id: b.id,
      name: b.name,
      code: b.code ?? "",
      address: b.address ?? "",
      phone: b.phone ?? "",
      activityMode: b.primaryActivityId ? "existing" : "none",
      activityId: b.primaryActivityId ?? "",
      sector: "",
      usd: b.allowedCurrencies.includes("USD"),
      cdf: b.allowedCurrencies.includes("CDF"),
      managerUserId: b.managerUserId ?? "",
    });
  }

  function save() {
    if (!form) return;
    const currencies = [...(form.usd ? ["USD"] : []), ...(form.cdf ? ["CDF"] : [])];
    const common = {
      name: form.name.trim(),
      address: form.address.trim() || (form.id ? null : undefined),
      phone: form.phone.trim() || (form.id ? null : undefined),
      allowedCurrencies: currencies,
    };
    if (form.id) {
      return act("save", () =>
        patchJson("/api/branches", {
          id: form.id,
          ...common,
          code: form.code.trim() || null,
          primaryActivityId: form.activityMode === "existing" && form.activityId ? form.activityId : null,
          managerUserId: form.managerUserId || null,
        }),
        () => {
          setForm(null);
          refresh();
        },
      );
    }
    return act("save", () =>
      postJson("/api/branches", {
        ...common,
        ...(form.code.trim() ? { code: form.code.trim() } : {}),
        ...(form.activityMode === "existing" && form.activityId ? { primaryActivityId: form.activityId } : {}),
        ...(form.activityMode === "new" && form.sector ? { newActivity: { sector: form.sector } } : {}),
        ...(form.managerUserId ? { managerUserId: form.managerUserId } : {}),
      }),
      () => {
        setForm(null);
        refresh();
      },
    );
  }

  const list = branches.data ?? [];
  const formInvalid =
    !form ||
    !form.name.trim() ||
    (!form.usd && !form.cdf) ||
    (form.activityMode === "new" && !form.id && !form.sector) ||
    (form.activityMode === "existing" && !form.activityId);

  return (
    <Card
      title="Vos succursales"
      subtitle="Une succursale = un lieu (boutique, bar, pharmacie…). Chacune a SON activité, SON stock, SA caisse et SES employés. Elles restent toutes dans votre entreprise."
      icon={Store}
      actions={
        canManage && !form ? (
          <Button onClick={() => setForm({ ...emptyForm })} className="gap-1.5">
            <Plus className="size-4" aria-hidden /> Nouvelle
          </Button>
        ) : null
      }
    >
      <div className="space-y-3">
        {branches.isLoading ? <Spinner /> : null}
        {!branches.isLoading && list.length === 0 ? (
          <EmptyState icon={Store} title="Aucune succursale" hint="Touchez « Nouvelle » pour ajouter votre premier lieu de vente." />
        ) : null}
        <ul className="grid gap-3 sm:grid-cols-2">
          {list.map((b) => (
            <li
              key={b.id}
              className={`rounded-control border p-3 transition-shadow duration-200 hover:shadow-card ${b.isActive ? "border-border bg-surface-raised" : "border-dashed border-border bg-surface-inset opacity-75"}`}
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="truncate text-base font-bold">
                    <span aria-hidden className="mr-1">{sectorEmoji(b.activities[0]?.sector)}</span>
                    {b.name}
                  </p>
                  <div className="mt-1 flex flex-wrap gap-1">
                    {b.code ? <Badge tone="primary">{b.code}</Badge> : null}
                    {b.activities.map((a) => (
                      <Badge key={a.id}>{a.name}</Badge>
                    ))}
                    {b.activities.length === 0 ? <Badge>Tout le catalogue</Badge> : null}
                    {b.allowedCurrencies.map((c) => (
                      <Badge key={c} tone="success">{c}</Badge>
                    ))}
                    {!b.isActive ? <Badge tone="warning">Désactivée</Badge> : null}
                  </div>
                  {b.address ? <p className="mt-1 truncate text-xs text-muted-foreground">{b.address}</p> : null}
                </div>
              </div>
              {canManage ? (
                <div className="mt-3 flex flex-wrap gap-2">
                  <Button variant="outline" className="h-10 gap-1.5 px-3 text-xs" onClick={() => edit(b)}>
                    <Pencil className="size-3.5" aria-hidden /> Modifier
                  </Button>
                  <Button
                    variant="soft"
                    className="h-10 gap-1.5 px-3 text-xs"
                    loading={busy === `active-${b.id}`}
                    onClick={() => act(`active-${b.id}`, () => patchJson("/api/branches", { id: b.id, isActive: !b.isActive }), refresh)}
                  >
                    {b.isActive ? <PauseCircle className="size-3.5" aria-hidden /> : <PlayCircle className="size-3.5" aria-hidden />}
                    {b.isActive ? "Désactiver" : "Réactiver"}
                  </Button>
                  <Button
                    variant="ghost"
                    className="h-10 gap-1.5 px-3 text-xs text-accent"
                    loading={busy === `del-${b.id}`}
                    onClick={() => {
                      if (!window.confirm(`Supprimer « ${b.name} » ? Possible seulement si elle n’a encore rien vendu. Sinon, utilisez « Désactiver » : rien ne sera perdu.`)) return;
                      void act(`del-${b.id}`, () => deleteJson(`/api/branches/${b.id}`), refresh);
                    }}
                  >
                    <Trash2 className="size-3.5" aria-hidden /> Supprimer
                  </Button>
                </div>
              ) : (
                <p className="mt-2 text-xs font-semibold text-primary">
                  Votre rôle ici : {b.myRoleLabel}
                  {b.myStatus === "suspended" ? " · suspendu" : ""}
                </p>
              )}
            </li>
          ))}
        </ul>
        {!form ? <ApiErrorText error={error} /> : null}

        {canManage && form ? (
          <div className="animate-fade-up space-y-3 rounded-control border border-primary/30 bg-surface-inset p-3">
            <p className="text-sm font-bold">{form.id ? `Modifier « ${form.name} »` : "Nouvelle succursale"}</p>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Nom (obligatoire)">
                <Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="Ex. Bar Le Palmier" />
              </Field>
              <Field label="Code court (facultatif)">
                <Input value={form.code} onChange={(e) => setForm({ ...form, code: e.target.value.toUpperCase() })} placeholder="Ex. BAR1" maxLength={20} />
              </Field>
            </div>

            <Field label="Ce qu’on vend ici (activité principale)">
              <div className="flex flex-wrap gap-2">
                {!form.id ? (
                  <Button variant={form.activityMode === "new" ? "primary" : "outline"} className="h-10 text-xs" onClick={() => setForm({ ...form, activityMode: "new" })}>
                    Nouveau métier
                  </Button>
                ) : null}
                <Button variant={form.activityMode === "existing" ? "primary" : "outline"} className="h-10 text-xs" onClick={() => setForm({ ...form, activityMode: "existing" })}>
                  Métier déjà créé
                </Button>
                <Button variant={form.activityMode === "none" ? "primary" : "outline"} className="h-10 text-xs" onClick={() => setForm({ ...form, activityMode: "none" })}>
                  Tout le catalogue
                </Button>
              </div>
            </Field>
            {form.activityMode === "new" && !form.id ? (
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                {SECTORS.map((s) => (
                  <button
                    key={s.value}
                    type="button"
                    onClick={() => setForm({ ...form, sector: s.value })}
                    className={`min-h-14 rounded-control border p-2 text-left text-sm font-semibold transition-all duration-150 active:scale-[0.97] ${form.sector === s.value ? "border-primary bg-primary-soft text-primary ring-2 ring-primary/30" : "border-border bg-surface-raised hover:bg-surface"}`}
                  >
                    <span aria-hidden className="mr-1 text-lg">{s.emoji}</span>
                    {s.label}
                  </button>
                ))}
              </div>
            ) : null}
            {form.activityMode === "existing" ? (
              <Select value={form.activityId} onChange={(e) => setForm({ ...form, activityId: e.target.value })}>
                <option value="">— choisir le métier —</option>
                {activities.data?.activities.map((a) => (
                  <option key={a.id} value={a.id}>
                    {sectorEmoji(a.sector)} {a.name}
                  </option>
                ))}
              </Select>
            ) : null}
            <p className="text-xs text-muted-foreground">
              Le métier décide des catégories et des fiches (tailles pour les habits, lots et péremption pour la pharmacie…). Une pharmacie ne verra jamais les champs d’une boutique.
            </p>

            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Adresse (facultatif)">
                <Input value={form.address} onChange={(e) => setForm({ ...form, address: e.target.value })} />
              </Field>
              <Field label="Téléphone (facultatif)">
                <Input value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} inputMode="tel" />
              </Field>
              <Field label="Monnaies acceptées">
                <div className="flex gap-2">
                  {(["usd", "cdf"] as const).map((k) => (
                    <Button key={k} variant={form[k] ? "primary" : "outline"} className="h-10 flex-1 text-xs" onClick={() => setForm({ ...form, [k]: !form[k] })}>
                      {form[k] ? <CheckCircle2 className="size-3.5" aria-hidden /> : null}
                      {k === "usd" ? "Dollars (USD)" : "Francs (CDF)"}
                    </Button>
                  ))}
                </div>
              </Field>
              <Field label="Gérant (facultatif)">
                <Select value={form.managerUserId} onChange={(e) => setForm({ ...form, managerUserId: e.target.value })}>
                  <option value="">— personne —</option>
                  {members.data
                    ?.filter((m) => !m.role.includes("owner"))
                    .map((m) => (
                      <option key={m.userId} value={m.userId}>
                        {m.user.name}
                      </option>
                    ))}
                </Select>
              </Field>
            </div>
            <ApiErrorText error={error} />
            <div className="flex gap-2">
              <Button variant="outline" className="flex-1" onClick={() => setForm(null)}>
                Annuler
              </Button>
              <Button className="flex-1" loading={busy === "save"} disabled={formInvalid} onClick={() => void save()}>
                {form.id ? "Enregistrer" : "Créer la succursale"}
              </Button>
            </div>
          </div>
        ) : null}
      </div>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Gestionnaire des succursales et du personnel (affectations)
// ---------------------------------------------------------------------------

interface Assignment {
  branchId: string;
  role: string;
  roleLabel: string;
  inheritedRole: boolean;
  jobTitle: string | null;
  grants: string[];
  denies: string[];
  status: "active" | "suspended";
  permissions: string[];
}
interface Person {
  userId: string;
  name: string;
  email: string;
  mainRole: string;
  mainRoleLabel: string;
  orgWide: boolean;
  personStatus: string;
  assignments: Assignment[];
}
interface Directory {
  roles: { code: string; label: string }[];
  delegable: string[];
  branches: { id: string; name: string; code: string | null; isActive: boolean; activities: { name: string; sector: string }[] }[];
  people: Person[];
}
interface HistoryRow {
  id: string;
  action: string;
  branchName: string | null;
  roleLabel: string | null;
  jobTitle: string | null;
  actorName: string;
  userName: string;
  createdAt: string;
  detail: { reason?: string };
}

const ACTION_LABELS: Record<string, string> = {
  assigned: "Affecté",
  updated: "Modifié",
  suspended: "Suspendu",
  reactivated: "Réactivé",
  revoked: "Retiré",
};

function AssignmentEditor({
  person,
  branch,
  current,
  dir,
  onDone,
}: {
  person: Person;
  branch: Directory["branches"][number];
  current: Assignment | undefined;
  dir: Directory;
  onDone: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [role, setRole] = useState(current?.role ?? "seller");
  const [jobTitle, setJobTitle] = useState(current?.jobTitle ?? "");
  const [grants, setGrants] = useState<string[]>(current?.grants ?? []);
  const [denies, setDenies] = useState<string[]>(current?.denies ?? []);
  const { busy, error, act } = useAct();

  function toggle(p: string, on: boolean, byRole: boolean) {
    setGrants((g) => g.filter((x) => x !== p).concat(on && !byRole ? [p] : []));
    setDenies((d) => d.filter((x) => x !== p).concat(!on && byRole ? [p] : []));
  }
  // What the selected role gives by itself (computed from the current effective set when the role is unchanged).
  const roleDefaults = useMemo(() => {
    if (current && current.role === role) {
      const s = new Set(current.permissions);
      for (const g of current.grants) s.delete(g);
      for (const d of current.denies) s.add(d);
      return s;
    }
    return null;
  }, [current, role]);

  return (
    <li className={`rounded-control border p-3 transition-colors duration-200 ${current ? (current.status === "active" ? "border-success/40 bg-success-soft/30" : "border-warning/40 bg-surface-inset") : "border-border bg-surface-raised"}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <p className="truncate text-sm font-bold">
            <span aria-hidden className="mr-1">{sectorEmoji(branch.activities[0]?.sector)}</span>
            {branch.name}
          </p>
          <p className="text-xs text-muted-foreground">
            {current ? (
              <>
                <span className="font-semibold text-foreground">{current.roleLabel}</span>
                {current.jobTitle ? ` · ${current.jobTitle}` : ""}
                {current.inheritedRole ? " · rôle principal" : ""}
                {current.status === "suspended" ? " · SUSPENDU" : ""}
              </>
            ) : (
              "Pas d’accès"
            )}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant={current ? "outline" : "soft"} className="h-10 gap-1.5 px-3 text-xs" onClick={() => setOpen((o) => !o)}>
            {current ? <Pencil className="size-3.5" aria-hidden /> : <Plus className="size-3.5" aria-hidden />}
            {current ? "Changer" : "Donner accès"}
          </Button>
          {current ? (
            <Button
              variant="ghost"
              className="h-10 gap-1.5 px-3 text-xs"
              loading={busy === "status"}
              onClick={() => {
                const reason = current.status === "active" ? window.prompt("Pourquoi suspendre ? (facultatif)") ?? undefined : undefined;
                void act("status", () => patchJson("/api/branches/staff", { userId: person.userId, branchId: branch.id, status: current.status === "active" ? "suspended" : "active", ...(reason ? { reason } : {}) }), onDone);
              }}
            >
              {current.status === "active" ? <PauseCircle className="size-3.5" aria-hidden /> : <PlayCircle className="size-3.5" aria-hidden />}
              {current.status === "active" ? "Suspendre" : "Réactiver"}
            </Button>
          ) : null}
          {current ? (
            <Button
              variant="ghost"
              className="h-10 px-3 text-xs text-accent"
              loading={busy === "revoke"}
              onClick={() => {
                if (!window.confirm(`Retirer l’accès de ${person.name} à « ${branch.name} » ? L’historique est gardé.`)) return;
                void act("revoke", () => postJson("/api/team/branch-revoke", { userId: person.userId, branchId: branch.id }), onDone);
              }}
            >
              Retirer
            </Button>
          ) : null}
        </div>
      </div>
      {open ? (
        <div className="animate-fade-up mt-3 space-y-3">
          <div className="grid gap-2 sm:grid-cols-2">
            <Field label="Rôle dans CETTE succursale">
              <Select value={role} onChange={(e) => setRole(e.target.value)}>
                {dir.roles.map((r) => (
                  <option key={r.code} value={r.code}>
                    {r.label}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="Fonction (facultatif)">
              <Input value={jobTitle} onChange={(e) => setJobTitle(e.target.value)} placeholder="Ex. Responsable d’activité" maxLength={60} />
            </Field>
          </div>
          <details className="rounded-control bg-surface p-2">
            <summary className="cursor-pointer text-xs font-semibold">Droits à la carte (pour cette succursale seulement)</summary>
            <div className="mt-2 grid gap-1 sm:grid-cols-2">
              {dir.delegable.map((p) => {
                const byRole = roleDefaults ? roleDefaults.has(p) : false;
                const on = (byRole && !denies.includes(p)) || grants.includes(p);
                return (
                  <label key={p} className="flex min-h-9 items-center gap-2 text-xs">
                    <input type="checkbox" className="size-4" checked={on} onChange={(e) => toggle(p, e.target.checked, byRole)} />
                    <span className={grants.includes(p) || denies.includes(p) ? "font-semibold text-primary" : ""}>{PERMISSION_LABELS[p] ?? p}</span>
                  </label>
                );
              })}
            </div>
            {!roleDefaults ? <p className="mt-1 text-[11px] text-muted-foreground">Enregistrez d’abord le rôle pour voir ce qu’il donne déjà.</p> : null}
          </details>
          <ApiErrorText error={error} />
          <Button
            className="w-full"
            loading={busy === "save"}
            onClick={() =>
              act(
                "save",
                () => postJson("/api/branches/staff", { userId: person.userId, branchId: branch.id, role, jobTitle: jobTitle.trim() || null, grants, denies }),
                () => {
                  setOpen(false);
                  onDone();
                },
              )
            }
          >
            Enregistrer pour {branch.name}
          </Button>
        </div>
      ) : (
        <ApiErrorText error={error} />
      )}
    </li>
  );
}

export function StaffAssignments() {
  const qc = useQueryClient();
  const dir = useQuery({ queryKey: ["branch-staff"], queryFn: () => getJson<Directory>("/api/branches/staff") });
  const [selected, setSelected] = useState<string>("");
  const history = useQuery({
    queryKey: ["branch-staff-history", selected],
    queryFn: () => getJson<HistoryRow[]>(`/api/branches/staff/history${selected ? `?userId=${encodeURIComponent(selected)}` : ""}`),
  });
  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["branch-staff"] });
    qc.invalidateQueries({ queryKey: ["branch-staff-history"] });
    qc.invalidateQueries({ queryKey: ["team-overview"] });
  };
  const people = dir.data?.people ?? [];
  const person = people.find((p) => p.userId === selected);

  return (
    <Card
      title="Gestionnaire des succursales et du personnel"
      subtitle="Une personne = un seul compte. Donnez-lui un rôle différent dans chaque succursale (ex. Gérant au bar, Caissier à la pharmacie). Ses droits changent selon la succursale où elle travaille."
      icon={UserCog}
    >
      {dir.isLoading ? <Spinner /> : null}
      {dir.error ? <ApiErrorText error={(dir.error as Error).message} /> : null}
      {dir.data ? (
        <div className="space-y-4">
          <div className="flex gap-2 overflow-x-auto pb-1">
            {people
              .filter((p) => !p.orgWide)
              .map((p) => (
                <button
                  key={p.userId}
                  type="button"
                  onClick={() => setSelected(p.userId)}
                  className={`min-h-14 shrink-0 rounded-control border px-3 py-2 text-left transition-all duration-150 active:scale-[0.97] ${selected === p.userId ? "border-primary bg-primary-soft ring-2 ring-primary/30" : "border-border bg-surface-raised hover:bg-surface"}`}
                >
                  <p className="text-sm font-bold">{p.name}</p>
                  <p className="text-[11px] text-muted-foreground">
                    {p.assignments.filter((a) => a.status === "active").length} succursale(s)
                    {p.personStatus !== "active" ? " · compte suspendu" : ""}
                  </p>
                </button>
              ))}
          </div>
          {people.filter((p) => !p.orgWide).length === 0 ? (
            <EmptyState icon={Users} title="Aucun employé" hint="Invitez d’abord vos employés dans « Équipe »." />
          ) : null}
          {person ? (
            <div className="space-y-2">
              <p className="text-sm">
                <span className="font-bold">{person.name}</span> <span className="text-muted-foreground">· rôle principal : {person.mainRoleLabel}</span>
              </p>
              <ul className="grid gap-2">
                {dir.data.branches.map((b) => (
                  <AssignmentEditor
                    key={`${person.userId}-${b.id}-${person.assignments.find((a) => a.branchId === b.id)?.role ?? "none"}-${person.assignments.find((a) => a.branchId === b.id)?.status ?? ""}`}
                    person={person}
                    branch={b}
                    current={person.assignments.find((a) => a.branchId === b.id)}
                    dir={dir.data!}
                    onDone={refresh}
                  />
                ))}
              </ul>
            </div>
          ) : people.some((p) => !p.orgWide) ? (
            <p className="rounded-control bg-surface p-3 text-sm text-muted-foreground">👆 Touchez un employé pour voir et changer ses succursales.</p>
          ) : null}

          <details className="rounded-control border border-border p-3" open={Boolean(selected)}>
            <summary className="flex cursor-pointer items-center gap-2 text-sm font-semibold">
              <History className="size-4" aria-hidden /> Historique des affectations {person ? `de ${person.name}` : ""}
            </summary>
            <ul className="mt-2 max-h-72 space-y-1 overflow-y-auto text-xs">
              {(history.data ?? []).map((h) => (
                <li key={h.id} className="flex flex-wrap gap-x-2 border-b border-border/60 py-1.5">
                  <span className="tabular-nums text-muted-foreground">{new Date(h.createdAt).toLocaleString("fr-FR", { dateStyle: "short", timeStyle: "short" })}</span>
                  <span className="font-semibold">{ACTION_LABELS[h.action] ?? h.action}</span>
                  {!person ? <span>{h.userName}</span> : null}
                  <span>→ {h.branchName ?? "?"}</span>
                  {h.roleLabel ? <span className="text-primary">{h.roleLabel}</span> : null}
                  {h.detail?.reason ? <span className="italic">« {h.detail.reason} »</span> : null}
                  <span className="text-muted-foreground">par {h.actorName}</span>
                </li>
              ))}
              {history.data?.length === 0 ? <li className="text-muted-foreground">Rien pour le moment.</li> : null}
            </ul>
          </details>
        </div>
      ) : null}
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Command Center (Owner) — une carte par succursale, USD et CDF séparés
// ---------------------------------------------------------------------------

interface CCBranch {
  id: string;
  name: string;
  code: string | null;
  isActive: boolean;
  activities: { name: string; sector: string }[];
  today: { USD: number; CDF: number; count: number };
  month: { USD: number; CDF: number };
  openCashSessions: number;
  staffActive: number;
  staffSuspended: number;
  receivables: { USD: number; CDF: number };
  transfersOut: number;
  transfersIn: number;
}
interface CC {
  orgWide: boolean;
  timezone: string;
  totals: { today: { USD: number; CDF: number }; month: { USD: number; CDF: number }; branches: number; activeBranches: number; openCashSessions: number; transfersInTransit: number };
  branches: CCBranch[];
}

export function CommandCenter({ onOpenReports }: { onOpenReports?: (branchId: string) => void }) {
  const cc = useQuery({ queryKey: ["command-center"], queryFn: () => getJson<CC>("/api/branches/command-center"), refetchInterval: 60_000 });
  if (cc.isLoading) return <Spinner />;
  if (cc.error || !cc.data) return null;
  const d = cc.data;
  if (d.branches.length <= 1 && d.orgWide) return null; // one shop: the normal overview is enough
  return (
    <Card
      title={d.orgWide ? "Toutes vos succursales" : "Vos succursales"}
      subtitle={`Aujourd’hui : ${fmt(d.totals.today.USD, "USD")} · ${fmt(d.totals.today.CDF, "CDF")} — ce mois : ${fmt(d.totals.month.USD, "USD")} · ${fmt(d.totals.month.CDF, "CDF")}`}
      icon={Building2}
    >
      <div className="mb-3 flex flex-wrap gap-2 text-xs">
        <Badge tone="primary">{d.totals.activeBranches} actives / {d.totals.branches}</Badge>
        <Badge tone={d.totals.openCashSessions > 0 ? "success" : "neutral"}>{d.totals.openCashSessions} caisse(s) ouverte(s)</Badge>
        {d.totals.transfersInTransit > 0 ? <Badge tone="warning">{d.totals.transfersInTransit} transfert(s) en route</Badge> : null}
      </div>
      <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {d.branches.map((b) => (
          <li key={b.id}>
            <button
              type="button"
              onClick={() => onOpenReports?.(b.id)}
              className={`w-full rounded-control border p-3 text-left transition-all duration-200 hover:-translate-y-0.5 hover:shadow-card active:scale-[0.99] ${b.isActive ? "border-border bg-surface-raised" : "border-dashed border-border bg-surface-inset opacity-70"}`}
            >
              <p className="truncate text-sm font-bold">
                <span aria-hidden className="mr-1">{sectorEmoji(b.activities[0]?.sector)}</span>
                {b.name} {b.code ? <span className="text-xs font-normal text-muted-foreground">({b.code})</span> : null}
              </p>
              <p className="mt-1 text-lg font-extrabold tabular-nums">{fmt(b.today.USD, "USD")}</p>
              <p className="text-sm font-bold tabular-nums text-muted-foreground">{fmt(b.today.CDF, "CDF")}</p>
              <p className="text-[11px] text-muted-foreground">aujourd’hui · {b.today.count} vente(s)</p>
              <div className="mt-2 flex flex-wrap gap-1 text-[11px]">
                <Badge tone={b.openCashSessions > 0 ? "success" : "neutral"}>
                  <Wallet className="mr-1 inline size-3" aria-hidden />
                  {b.openCashSessions > 0 ? "Caisse ouverte" : "Caisse fermée"}
                </Badge>
                <Badge>
                  <Users className="mr-1 inline size-3" aria-hidden />
                  {b.staffActive}
                  {b.staffSuspended ? ` (+${b.staffSuspended} susp.)` : ""}
                </Badge>
                {b.transfersIn + b.transfersOut > 0 ? (
                  <Badge tone="warning">
                    <ArrowRightLeft className="mr-1 inline size-3" aria-hidden />
                    {b.transfersIn} à recevoir · {b.transfersOut} envoyé(s)
                  </Badge>
                ) : null}
                {b.receivables.USD + b.receivables.CDF > 0 ? (
                  <Badge tone="danger">Crédits : {[b.receivables.USD ? fmt(b.receivables.USD, "USD") : "", b.receivables.CDF ? fmt(b.receivables.CDF, "CDF") : ""].filter(Boolean).join(" · ")}</Badge>
                ) : null}
              </div>
              <p className="mt-2 text-[11px] text-muted-foreground">
                Ce mois : {fmt(b.month.USD, "USD")} · {fmt(b.month.CDF, "CDF")}
              </p>
            </button>
          </li>
        ))}
      </ul>
    </Card>
  );
}
