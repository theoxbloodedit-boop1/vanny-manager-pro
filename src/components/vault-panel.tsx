"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import {
  Banknote,
  CalendarClock,
  CheckCircle2,
  PiggyBank,
  Plus,
  RefreshCw,
  Trash2,
  TrendingDown,
  TrendingUp,
} from "lucide-react";
import { obligationProgressPercent, vaultGoalProgressPercent } from "@/lib/vault";
import { readApiResponse } from "@/lib/api-response";
import {
  ApiErrorText,
  Badge,
  Button,
  Card,
  Field,
  Input,
  Select,
  Spinner,
  Stat,
} from "@/components/ui";

/**
 * ADR-0022 — COFFRE-FORT (vault) panel.
 *
 * Lets the business accumulate money gradually to pay its obligations
 * (factures, loyer) at the end of the month — without stress. Permission-
 * gated: vault.view to read, vault.deposit to move money, vault.manage to
 * create/settle obligations.
 */

interface VaultData {
  summary: {
    balanceUsdMinor: number;
    balanceCdfMinor: number;
    openObligations: number;
    openObligationsUsdMinor: number;
    openObligationsCdfMinor: number;
    overdueObligations: number;
    goalUsdMinor: number;
    goalCdfMinor: number;
  };
  obligations: Array<{
    id: string;
    title: string;
    kind: string;
    amountMinor: number;
    currency: string;
    dueAt: string | null;
    paidMinor: number;
    status: string;
    repeatMonthly?: boolean;
    note: string | null;
  }>;
  entries: Array<{
    id: string;
    kind: string;
    amountMinor: number;
    currency: string;
    note: string | null;
    createdAt: string;
  }>;
}

const KIND_LABELS: Record<string, string> = {
  expense: "Dépense",
  rent: "Loyer",
  invoice: "Facture",
  tax: "Impôt",
};

const ENTRY_LABELS: Record<string, string> = {
  deposit: "Dépôt",
  withdrawal: "Retrait",
  payment: "Paiement",
};

function money(amountMinor: number, currency: string) {
  return `${(amountMinor / 100).toLocaleString("fr-FR")} ${currency}`;
}

export function VaultPanel({ permissions }: { permissions: string[] }) {
  const qc = useQueryClient();
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();

  const vault = useQuery({
    queryKey: ["vault"],
    queryFn: async (): Promise<VaultData> => {
      const res = await fetch("/api/vault", { cache: "no-store" });
      const data = await readApiResponse<VaultData>(res, "Coffre inaccessible");
      if (!data) throw new Error("Le serveur n’a pas renvoyé les données du coffre. Réessayez.");
      return data;
    },
  });

  const canDeposit = permissions.includes("vault.deposit");
  const canManage = permissions.includes("vault.manage");

  async function post(path: string, body: unknown, method: "POST" | "PATCH" = "POST"): Promise<boolean> {
    setBusy(path);
    setError(undefined);
    try {
      const res = await fetch(path, {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      await readApiResponse(res, "Action impossible");
      // A successful empty response is valid for some proxies; refresh the ledger
      // instead of surfacing a misleading JSON parser error to the cashier.
      await qc.invalidateQueries({ queryKey: ["vault"] });
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : "Erreur");
      return false;
    } finally {
      setBusy(undefined);
    }
  }

  async function del(path: string): Promise<boolean> {
    setBusy(path);
    setError(undefined);
    try {
      const res = await fetch(path, { method: "DELETE" });
      await readApiResponse(res, "Action impossible");
      // A successful empty response is valid for some proxies; refresh the ledger
      // instead of surfacing a misleading JSON parser error to the cashier.
      await qc.invalidateQueries({ queryKey: ["vault"] });
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : "Erreur");
      return false;
    } finally {
      setBusy(undefined);
    }
  }

  const summary = vault.data?.summary;
  const obligations = vault.data?.obligations ?? [];
  const entries = vault.data?.entries ?? [];

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-lg font-extrabold tracking-tight">Coffre-fort</h1>
        <p className="text-sm text-muted-foreground">
          Mettez petit à petit pour solder vos factures et loyers à la fin du
          mois — sans vous casser la tête.
        </p>
      </div>

      {vault.isLoading ? (
        <div className="flex justify-center py-10" role="status" aria-label="Chargement du coffre">
          <Spinner />
        </div>
      ) : vault.isError ? (
        <Card title="Coffre temporairement indisponible" icon={CalendarClock}>
          <p className="text-sm text-muted-foreground">
            Les soldes et obligations ne sont pas affichés pour éviter de confondre une erreur de chargement avec des données vides.
          </p>
          <ApiErrorText error={vault.error instanceof Error ? vault.error.message : "Impossible de charger le coffre."} />
          <Button type="button" variant="outline" className="mt-3" onClick={() => void vault.refetch()}>
            <RefreshCw className="size-4" /> Réessayer
          </Button>
        </Card>
      ) : (
        <>
          {/* Balance */}
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <Stat label="Solde USD" value={summary ? money(summary.balanceUsdMinor, "USD") : "—"} icon={Banknote} tone="primary" />
            <Stat label="Solde CDF" value={summary ? money(summary.balanceCdfMinor, "CDF") : "—"} icon={Banknote} tone="neutral" />
            <Stat
              label="Obligations ouvertes"
              value={summary ? summary.openObligations : "—"}
              icon={CalendarClock}
              tone={summary && summary.overdueObligations > 0 ? "warning" : "neutral"}
            />
            <Stat
              label="En retard"
              value={summary ? summary.overdueObligations : "—"}
              icon={CalendarClock}
              tone={summary && summary.overdueObligations > 0 ? "warning" : "neutral"}
            />
          </div>

          <VaultSavingsGoals
            key={`${summary?.goalUsdMinor ?? 0}-${summary?.goalCdfMinor ?? 0}`}
            balanceUsdMinor={summary?.balanceUsdMinor ?? 0}
            balanceCdfMinor={summary?.balanceCdfMinor ?? 0}
            goalUsdMinor={summary?.goalUsdMinor ?? 0}
            goalCdfMinor={summary?.goalCdfMinor ?? 0}
            canManage={canManage}
          />

          <div className="grid gap-5 md:grid-cols-2">
            {/* Obligations */}
            <Card title="Obligations à solder" icon={CalendarClock}>
              <ObligationForm onSubmit={(b) => post("/api/vault/obligations", b)} disabled={!canManage || !!busy} />
              <ApiErrorText error={error} />
              <div className="mt-4 space-y-2.5">
                {obligations.length === 0 ? (
                  <p className="py-4 text-center text-sm text-muted-foreground">
                    Aucune obligation. Créez une facture ou un loyer à payer.
                  </p>
                ) : (
                  obligations.map((o) => {
                    const remaining = Math.max(0, o.amountMinor - o.paidMinor);
                    const pct = obligationProgressPercent(o.paidMinor, o.amountMinor);
                    return (
                      <div
                        key={o.id}
                        className="rounded-control border border-border bg-surface-raised p-3"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <p className="text-sm font-semibold">{o.title}</p>
                            <p className="text-xs text-muted-foreground">
                              {KIND_LABELS[o.kind] ?? o.kind} · à payer {money(remaining, o.currency)}
                              {o.dueAt ? ` · échéance ${new Date(o.dueAt).toLocaleDateString("fr-FR")}` : ""}
                              {o.repeatMonthly ? " · chaque mois" : ""}
                            </p>
                          </div>
                          {o.status === "paid" ? (
                            <Badge tone="success">Payé</Badge>
                          ) : (
                            <Badge tone={o.dueAt && new Date(o.dueAt) < new Date() ? "warning" : "neutral"}>
                              {o.dueAt && new Date(o.dueAt) < new Date() ? "En retard" : "En cours"}
                            </Badge>
                          )}
                        </div>
                        {/* progress */}
                        <div
                          className="mt-2 h-2 w-full overflow-hidden rounded-full bg-surface-inset"
                          role="progressbar"
                          aria-label={`Progression du paiement de ${o.title}`}
                          aria-valuemin={0}
                          aria-valuemax={100}
                          aria-valuenow={pct}
                        >
                          <div
                            className="h-full rounded-full bg-primary transition-[width] duration-300"
                            style={{ width: `${pct}%` }}
                          />
                        </div>
                        <p className="mt-1.5 flex justify-between gap-2 text-xs text-muted-foreground">
                          <span>{money(o.paidMinor, o.currency)} de {money(o.amountMinor, o.currency)} déjà versé</span>
                          <span className="shrink-0 font-semibold tabular-nums">{pct} %</span>
                        </p>

                        {o.status !== "paid" && canDeposit && (
                          <div className="mt-2.5 flex items-center gap-2">
                            <input
                              type="number"
                              min={0.01}
                              max={remaining / 100}
                              step={0.01}
                              placeholder={`Paiement en ${o.currency}`}
                              id={`pay-${o.id}`}
                              className="w-full rounded-control border border-border bg-surface px-2.5 py-1.5 text-sm"
                            />
                            <Button
                              type="button"
                              className="min-h-10 px-2 text-xs"
                              loading={!!busy}
                              disabled={!!busy}
                              onClick={async () => {
                                const value = Number((document.getElementById(`pay-${o.id}`) as HTMLInputElement)?.value);
                                const amountMinor = Math.round(value * 100);
                                if (!Number.isFinite(amountMinor) || amountMinor <= 0) return;
                                if (amountMinor > remaining) {
                                  setError("Le paiement dépasse le montant restant.");
                                  return;
                                }
                                await post("/api/vault/pay", { obligationId: o.id, amountMinor });
                              }}
                            >
                              Payer
                            </Button>
                          </div>
                        )}
                        {canManage && o.status !== "paid" && (
                          <Button
                            type="button"
                            className="min-h-10 mt-2 px-2 text-xs"
                            variant="outline"
                            loading={!!busy}
                            disabled={!!busy}
                            onClick={() => {
                              if (!window.confirm(`Marquer « ${o.title} » comme payée en dehors du coffre ? Le solde du coffre ne change pas.`)) return;
                              void post("/api/vault/obligations/" + o.id, {}, "PATCH");
                            }}
                          >
                            <CheckCircle2 className="size-3.5" />
                            Marquer payée (hors coffre)
                          </Button>
                        )}
                        {canManage && o.paidMinor === 0 && (
                          <Button
                            type="button"
                            className="min-h-10 mt-2 px-2 text-xs text-danger"
                            variant="ghost"
                            loading={!!busy}
                            disabled={!!busy}
                            onClick={() => {
                              if (!window.confirm(`Supprimer « ${o.title} » ?`)) return;
                              void del("/api/vault/obligations/" + o.id);
                            }}
                          >
                            <Trash2 className="size-3.5" />
                            Supprimer
                          </Button>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
            </Card>

            {/* Vault movements */}
            <Card title="Mouvements du coffre" icon={PiggyBank}>
              <VaultActions
                canDeposit={canDeposit}
                busy={!!busy}
                onDeposit={(b) => post("/api/vault/deposit", b)}
                onWithdraw={(b) => post("/api/vault/withdraw", b)}
              />
              <div className="mt-4 max-h-72 space-y-2 overflow-y-auto">
                {entries.length === 0 ? (
                  <p className="py-4 text-center text-sm text-muted-foreground">
                    Aucun mouvement. Déposez de l’argent dans le coffre.
                  </p>
                ) : (
                  entries.map((e) => (
                    <div
                      key={e.id}
                      className="flex items-center justify-between rounded-control border border-border bg-surface-raised px-3 py-2"
                    >
                      <div className="flex items-center gap-2">
                        <span
                          className={`flex size-7 items-center justify-center rounded-control ${
                            e.kind === "deposit"
                              ? "bg-success-soft text-success"
                              : e.kind === "payment"
                                ? "bg-primary-soft text-primary"
                                : "bg-danger-soft text-danger"
                          }`}
                        >
                          {e.kind === "deposit" ? <TrendingUp className="size-3.5" /> : e.kind === "payment" ? <Banknote className="size-3.5" /> : <TrendingDown className="size-3.5" />}
                        </span>
                        <div>
                          <p className="text-sm font-semibold">
                            {ENTRY_LABELS[e.kind] ?? e.kind} · {money(e.amountMinor, e.currency)}
                          </p>
                          {e.note ? <p className="text-xs text-muted-foreground">{e.note}</p> : null}
                        </div>
                      </div>
                      <p className="text-xs text-muted-foreground">
                        {new Date(e.createdAt).toLocaleDateString("fr-FR")}
                      </p>
                    </div>
                  ))
                )}
              </div>
            </Card>
          </div>
        </>
      )}
    </div>
  );
}

function VaultSavingsGoals({
  balanceUsdMinor,
  balanceCdfMinor,
  goalUsdMinor,
  goalCdfMinor,
  canManage,
}: {
  balanceUsdMinor: number;
  balanceCdfMinor: number;
  goalUsdMinor: number;
  goalCdfMinor: number;
  canManage: boolean;
}) {
  const qc = useQueryClient();
  const [goalUsd, setGoalUsd] = useState(goalUsdMinor ? String(goalUsdMinor / 100) : "");
  const [goalCdf, setGoalCdf] = useState(goalCdfMinor ? String(goalCdfMinor / 100) : "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  async function saveGoals() {
    const usd = goalUsd.trim() === "" ? 0 : Number(goalUsd);
    const cdf = goalCdf.trim() === "" ? 0 : Number(goalCdf);
    if (!Number.isFinite(usd) || !Number.isFinite(cdf) || usd < 0 || cdf < 0) {
      setError("Saisissez des objectifs valides ou laissez le champ vide pour désactiver l’objectif.");
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      const res = await fetch("/api/vault/goals", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ goalUsdMinor: Math.round(usd * 100), goalCdfMinor: Math.round(cdf * 100) }),
      });
      await readApiResponse(res, "Enregistrement des objectifs impossible");
      await qc.invalidateQueries({ queryKey: ["vault"] });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Erreur lors de l’enregistrement des objectifs.");
    } finally {
      setBusy(false);
    }
  }

  const goals = [
    { currency: "USD", balance: balanceUsdMinor, goal: goalUsdMinor, value: goalUsd, setValue: setGoalUsd },
    { currency: "CDF", balance: balanceCdfMinor, goal: goalCdfMinor, value: goalCdf, setValue: setGoalCdf },
  ];

  return (
    <Card title="Objectifs d’épargne" icon={PiggyBank} subtitle="Le propriétaire fixe une cible; la progression compare le solde disponible à cette cible, séparément en USD et en CDF.">
      <div className="grid gap-4 sm:grid-cols-2">
        {goals.map((item) => {
          const pct = vaultGoalProgressPercent(item.balance, item.goal);
          return (
            <div key={item.currency} className="space-y-2 rounded-control border border-border bg-surface-inset p-3">
              <div className="flex items-center justify-between gap-2">
                <p className="text-sm font-bold">Objectif {item.currency}</p>
                {item.goal > 0 ? <span className="text-sm font-extrabold tabular-nums text-primary">{pct}%</span> : null}
              </div>
              {item.goal > 0 ? (
                <>
                  <div className="h-2.5 w-full overflow-hidden rounded-full bg-surface" role="progressbar" aria-label={`Progression de l’objectif ${item.currency}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.min(100, pct)}>
                    <div className="h-full rounded-full bg-primary transition-[width] duration-300" style={{ width: `${Math.min(100, pct)}%` }} />
                  </div>
                  <p className="text-xs text-muted-foreground">{money(item.balance, item.currency)} sur {money(item.goal, item.currency)}{pct > 100 ? ` · objectif dépassé de ${pct - 100}%` : ""}</p>
                </>
              ) : (
                <p className="text-xs text-muted-foreground">Aucun objectif défini pour l’instant.</p>
              )}
              {canManage && (
                <Field label={`Objectif ${item.currency}`} hint="Montant cible; vide ou 0 pour désactiver.">
                  <Input type="number" min={0} step="0.01" value={item.value} onChange={(event) => item.setValue(event.target.value)} placeholder={`Montant en ${item.currency}`} />
                </Field>
              )}
            </div>
          );
        })}
      </div>
      {canManage ? (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
          <ApiErrorText error={error} />
          <Button type="button" loading={busy} disabled={busy} onClick={() => void saveGoals()}>Enregistrer les objectifs</Button>
        </div>
      ) : <p className="mt-3 text-xs text-muted-foreground">Seul un membre autorisé peut modifier les objectifs d’épargne.</p>}
    </Card>
  );
}

/** Deposit / withdraw quick actions. */
function VaultActions({
  canDeposit,
  busy,
  onDeposit,
  onWithdraw,
}: {
  canDeposit: boolean;
  busy: boolean;
  onDeposit: (b: { amountMinor: number; currency: "USD" | "CDF"; note: string | null }) => Promise<boolean>;
  onWithdraw: (b: { amountMinor: number; currency: "USD" | "CDF"; note: string | null }) => Promise<boolean>;
}) {
  const [amount, setAmount] = useState("");
  const [currency, setCurrency] = useState<"USD" | "CDF">("USD");
  const [note, setNote] = useState("");

  async function submit(kind: "deposit" | "withdraw") {
    const value = Math.round(Number(amount) * 100);
    if (!value || value <= 0) return;
    const succeeded = await (kind === "deposit" ? onDeposit : onWithdraw)({
      amountMinor: value,
      currency,
      note: note || null,
    });
    if (succeeded) {
      setAmount("");
      setNote("");
    }
  }

  if (!canDeposit) {
    return (
      <p className="py-3 text-sm text-muted-foreground">
        Vos permissions ne permettent pas d’effectuer des opérations sur le coffre.
      </p>
    );
  }

  return (
    <div className="space-y-3">
      <div className="flex gap-2">
        <Input
          type="number"
          min={0.01}
          step={0.01}
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
          placeholder="Montant"
        />
        <Select
          value={currency}
          onChange={(e) => setCurrency(e.target.value as "USD" | "CDF")}
          className="w-28"
        >
          <option value="USD">USD</option>
          <option value="CDF">CDF</option>
        </Select>
      </div>
      <Field label="Note (optionnelle)">
        <Input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Ex. caisse du jour" maxLength={200} />
      </Field>
      <div className="flex gap-2">
        <Button type="button" className="min-h-10 px-2 text-xs" loading={busy} onClick={() => submit("deposit")}>
          <Plus className="size-3.5" />
          Déposer
        </Button>
        <Button type="button" className="min-h-10 px-2 text-xs" variant="outline" loading={busy} onClick={() => submit("withdraw")}>
          <TrendingDown className="size-3.5" />
          Retirer
        </Button>
      </div>
    </div>
  );
}

/** Create an obligation (facture, loyer, ...). */
function ObligationForm({
  onSubmit,
  disabled,
}: {
  onSubmit: (b: {
    title: string;
    kind: "expense" | "rent" | "invoice" | "tax";
    amountMinor: number;
    currency: "USD" | "CDF";
    dueAt: string | null;
    note: string | null;
    repeatMonthly: boolean;
  }) => Promise<boolean>;
  disabled: boolean;
}) {
  const [title, setTitle] = useState("");
  const [kind, setKind] = useState<"expense" | "rent" | "invoice" | "tax">("rent");
  const [amount, setAmount] = useState("");
  const [currency, setCurrency] = useState<"USD" | "CDF">("USD");
  const [dueAt, setDueAt] = useState("");
  const [repeatMonthly, setRepeatMonthly] = useState(false);

  async function submit() {
    const value = Math.round(Number(amount) * 100);
    if (!title.trim() || !value || value <= 0) return;
    const succeeded = await onSubmit({
      title: title.trim(),
      kind,
      amountMinor: value,
      currency,
      dueAt: dueAt ? new Date(`${dueAt}T12:00:00`).toISOString() : null,
      note: null,
      repeatMonthly,
    });
    if (succeeded) {
      setTitle("");
      setAmount("");
      setDueAt("");
      setRepeatMonthly(false);
    }
  }

  return (
    <div className="space-y-3">
      <Field label="Nom de l’obligation">
        <Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Ex. Loyer novembre" />
      </Field>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <Select value={kind} onChange={(e) => setKind(e.target.value as typeof kind)}>
          <option value="rent">Loyer</option>
          <option value="invoice">Facture</option>
          <option value="tax">Impôt</option>
          <option value="expense">Dépense</option>
        </Select>
        <Select value={currency} onChange={(e) => setCurrency(e.target.value as "USD" | "CDF")}>
          <option value="USD">USD</option>
          <option value="CDF">CDF</option>
        </Select>
      </div>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <Input
          type="number"
          min={0.01}
          step={0.01}
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
          placeholder="Montant"
        />
        <Input type="date" value={dueAt} onChange={(e) => setDueAt(e.target.value)} aria-label="Date d’échéance" />
      </div>
      <label className="flex min-h-10 items-center gap-2 text-sm">
        <input type="checkbox" className="size-4" checked={repeatMonthly} onChange={(e) => setRepeatMonthly(e.target.checked)} />
        Revient chaque mois (loyer, salaire…)
      </label>
      <Button type="button" className="min-h-10 px-2 text-xs" loading={disabled} onClick={submit}>
        <Plus className="size-3.5" />
        Ajouter l’obligation
      </Button>
    </div>
  );
}
