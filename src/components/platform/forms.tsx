"use client";

import { useState } from "react";
import type { CrmClient, PaymentRow } from "@/server/platform-crm";
import type { CrmSettings } from "@/server/platform-settings";
import { localDayToIso, postJson, todayLocal } from "./api";
import { money, PAYMENT_METHOD_OPTIONS } from "./format";
import { Btn, ErrorNote, FormField, inputCls } from "./kit";

/** Record a payment received (renews the subscription). */
export function PaymentForm({
  client,
  clients,
  onDone,
}: {
  client?: CrmClient | undefined;
  clients?: CrmClient[] | undefined;
  onDone: () => void;
}) {
  const [orgId, setOrgId] = useState(client?.orgId ?? "");
  const selected = client ?? clients?.find((c) => c.orgId === orgId);
  const planAmount = selected?.subscription?.amountMinor ?? 0;
  const [amount, setAmount] = useState(planAmount ? String(planAmount / 100) : "");
  const [currency, setCurrency] = useState<"USD" | "CDF">("USD");
  const [method, setMethod] = useState("mpesa");
  const [reference, setReference] = useState("");
  const [months, setMonths] = useState(1);
  const [paidAt, setPaidAt] = useState(todayLocal());
  const [plan, setPlan] = useState("");
  const [note, setNote] = useState("");
  const [lift, setLift] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const sanctioned = selected?.access && selected.access.manual !== "active";

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!selected) return setError("Choisissez un client.");
    const value = Number(amount.replace(",", "."));
    if (!Number.isFinite(value) || value <= 0) return setError("Montant invalide.");
    setBusy(true);
    setError(undefined);
    try {
      await postJson(`/api/platform/crm/clients/${selected.orgId}/payments`, {
        amount: value,
        currency,
        method,
        months,
        paidAt: localDayToIso(paidAt),
        ...(reference.trim() ? { reference: reference.trim() } : {}),
        ...(note.trim() ? { note: note.trim() } : {}),
        ...(plan ? { plan } : {}),
        ...(sanctioned && lift ? { liftSanction: true } : {}),
      });
      onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Erreur inattendue");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="space-y-3">
      {!client && clients && (
        <FormField label="Client">
          <select
            className={inputCls}
            value={orgId}
            onChange={(e) => {
              setOrgId(e.target.value);
              const c = clients.find((x) => x.orgId === e.target.value);
              if (c?.subscription?.amountMinor) setAmount(String(c.subscription.amountMinor / 100));
            }}
            required
          >
            <option value="">Choisir un client…</option>
            {clients.map((c) => (
              <option key={c.orgId} value={c.orgId}>
                {c.name}
              </option>
            ))}
          </select>
        </FormField>
      )}
      <div className="grid grid-cols-[1fr_auto] gap-2">
        <FormField label="Montant reçu" hint={planAmount ? `Prix du plan : ${money(planAmount, "USD")} / mois` : undefined}>
          <input className={inputCls} inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="25" required />
        </FormField>
        <FormField label="Devise">
          <select className={inputCls} value={currency} onChange={(e) => setCurrency(e.target.value as "USD" | "CDF")}>
            <option value="USD">USD</option>
            <option value="CDF">CDF</option>
          </select>
        </FormField>
      </div>
      <div className="grid grid-cols-2 gap-2">
        <FormField label="Moyen de paiement">
          <select className={inputCls} value={method} onChange={(e) => setMethod(e.target.value)}>
            {PAYMENT_METHOD_OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        </FormField>
        <FormField label="Référence (transaction)">
          <input className={inputCls} value={reference} onChange={(e) => setReference(e.target.value)} placeholder="Ex. MP241204.1532" maxLength={120} />
        </FormField>
      </div>
      <div className="grid grid-cols-3 gap-2">
        <FormField label="Durée payée">
          <select className={inputCls} value={months} onChange={(e) => setMonths(Number(e.target.value))}>
            {[1, 2, 3, 6, 12].map((m) => (
              <option key={m} value={m}>
                {m} mois
              </option>
            ))}
          </select>
        </FormField>
        <FormField label="Payé le">
          <input type="date" className={inputCls} value={paidAt} max={todayLocal()} onChange={(e) => setPaidAt(e.target.value)} />
        </FormField>
        <FormField label="Plan">
          <select className={inputCls} value={plan} onChange={(e) => setPlan(e.target.value)}>
            <option value="">Inchangé</option>
            <option value="pro">Solo (1 activité)</option>
            <option value="duo">Duo (2 activités)</option>
            <option value="enterprise">Illimité</option>
          </select>
        </FormField>
      </div>
      <FormField label="Note (facultatif)">
        <input className={inputCls} value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} />
      </FormField>
      <p className="rounded-lg bg-blue-50 px-3 py-2 text-xs leading-5 text-blue-800">
        L’abonnement passe en <b>Actif</b> et est prolongé de {months} mois (à partir de l’échéance actuelle si le client est à jour, sinon
        d’aujourd’hui). Le paiement est enregistré définitivement dans le journal.
      </p>
      {sanctioned && (
        <label className="flex items-start gap-2 rounded-lg bg-amber-50 px-3 py-2 text-xs leading-5 text-amber-900">
          <input type="checkbox" className="mt-0.5" checked={lift} onChange={(e) => setLift(e.target.checked)} />
          <span>
            Ce client est <b>{selected?.access.manual === "suspended" ? "suspendu" : "en lecture seule"}</b> par décision manuelle. Lever la sanction
            en même temps que le paiement.
          </span>
        </label>
      )}
      <ErrorNote text={error} />
      <Btn type="submit" variant="success" loading={busy} className="w-full">
        Enregistrer le paiement
      </Btn>
    </form>
  );
}

/** Extend the free trial. */
export function TrialForm({ client, onDone }: { client: CrmClient; onDone: () => void }) {
  const [days, setDays] = useState(7);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  return (
    <form
      className="space-y-3"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        setError(undefined);
        try {
          await postJson(`/api/platform/crm/clients/${client.orgId}/trial`, { days, reason: reason.trim() || "Geste commercial" });
          onDone();
        } catch (err) {
          setError(err instanceof Error ? err.message : "Erreur inattendue");
        } finally {
          setBusy(false);
        }
      }}
    >
      <div className="grid grid-cols-[auto_1fr] gap-2">
        <FormField label="Prolonger de">
          <select className={inputCls} value={days} onChange={(e) => setDays(Number(e.target.value))}>
            {[3, 7, 14, 30].map((d) => (
              <option key={d} value={d}>
                {d} jours
              </option>
            ))}
          </select>
        </FormField>
        <FormField label="Raison">
          <input className={inputCls} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Ex. le client finit sa mise en place" maxLength={500} />
        </FormField>
      </div>
      <ErrorNote text={error} />
      <Btn type="submit" variant="outline" loading={busy} className="w-full">
        Prolonger l’essai
      </Btn>
    </form>
  );
}

/** Change plan / status through the existing audited endpoint. */
export function SubscriptionForm({
  client,
  catalog,
  onDone,
}: {
  client: CrmClient;
  catalog: { code: string; label: string; amountMinor: number; seats: number }[];
  onDone: () => void;
}) {
  const s = client.subscription;
  const [plan, setPlan] = useState(s?.plan ?? "pro");
  const [status, setStatus] = useState(s?.status ?? "trialing");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  return (
    <form
      className="space-y-3"
      onSubmit={async (e) => {
        e.preventDefault();
        if (reason.trim().length < 4) return setError("Indiquez une raison (4 caractères minimum) : elle est gardée dans l’audit.");
        setBusy(true);
        setError(undefined);
        try {
          await postJson(`/api/platform/organizations/${client.orgId}/subscription`, {
            // A plan change takes the plan's catalog price and seats.
            ...(plan !== s?.plan
              ? {
                  plan,
                  amountMinor: catalog.find((p) => p.code === plan)?.amountMinor ?? 0,
                  seats: catalog.find((p) => p.code === plan)?.seats ?? 1,
                }
              : {}),
            ...(status !== s?.status ? { status } : {}),
            ...(plan === s?.plan && status === s?.status ? { plan } : {}),
            reason: reason.trim(),
          });
          onDone();
        } catch (err) {
          setError(err instanceof Error ? err.message : "Erreur inattendue");
        } finally {
          setBusy(false);
        }
      }}
    >
      <div className="grid grid-cols-2 gap-2">
        <FormField label="Plan">
          <select className={inputCls} value={plan} onChange={(e) => setPlan(e.target.value)}>
            {plan === "free" ? <option value="free">Gratuit (ancien plan)</option> : null}
            <option value="pro">Solo (1 activité)</option>
            <option value="duo">Duo (2 activités)</option>
            <option value="enterprise">Illimité</option>
          </select>
        </FormField>
        <FormField label="Statut">
          <select className={inputCls} value={status} onChange={(e) => setStatus(e.target.value)}>
            <option value="trialing">Essai</option>
            <option value="active">Actif</option>
            <option value="past_due">Impayé</option>
            <option value="suspended">Suspendu</option>
            <option value="canceled">Résilié</option>
          </select>
        </FormField>
      </div>
      <FormField label="Raison (obligatoire, gardée dans l’audit)">
        <input className={inputCls} value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} />
      </FormField>
      <p className="text-[0.7rem] leading-5 text-slate-500">
        Le statut est pour l’instant informatif : il n’empêche pas encore le client d’utiliser l’application (activation séparée, point F5 de
        l’audit).
      </p>
      <ErrorNote text={error} />
      <Btn type="submit" variant="outline" loading={busy} className="w-full">
        Enregistrer la modification
      </Btn>
    </form>
  );
}

/** Add a note / call / WhatsApp / visit, or a task with a due date. */
export function NoteForm({
  client,
  clients,
  defaultKind = "note",
  onDone,
}: {
  client?: CrmClient | undefined;
  clients?: CrmClient[] | undefined;
  defaultKind?: string;
  onDone: () => void;
}) {
  const [orgId, setOrgId] = useState(client?.orgId ?? "");
  const [kind, setKind] = useState(defaultKind);
  const [body, setBody] = useState("");
  const [due, setDue] = useState(todayLocal(1));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const target = client?.orgId ?? orgId;
  return (
    <form
      className="space-y-3"
      onSubmit={async (e) => {
        e.preventDefault();
        if (!target) return setError("Choisissez un client.");
        if (!body.trim()) return setError("Écrivez le contenu.");
        setBusy(true);
        setError(undefined);
        try {
          await postJson(`/api/platform/crm/clients/${target}/notes`, {
            kind,
            body: body.trim(),
            ...(kind === "task" ? { dueAt: localDayToIso(due) } : {}),
          });
          setBody("");
          onDone();
        } catch (err) {
          setError(err instanceof Error ? err.message : "Erreur inattendue");
        } finally {
          setBusy(false);
        }
      }}
    >
      {!client && clients && (
        <FormField label="Client">
          <select className={inputCls} value={orgId} onChange={(e) => setOrgId(e.target.value)} required>
            <option value="">Choisir un client…</option>
            {clients.map((c) => (
              <option key={c.orgId} value={c.orgId}>
                {c.name}
              </option>
            ))}
          </select>
        </FormField>
      )}
      <div className="flex flex-wrap gap-1.5">
        {[
          ["note", "📝 Note"],
          ["call", "📞 Appel"],
          ["whatsapp", "💬 WhatsApp"],
          ["visit", "🏪 Visite"],
          ["task", "✅ Tâche"],
        ].map(([v, l]) => (
          <button
            key={v}
            type="button"
            onClick={() => setKind(v!)}
            className={`rounded-full px-3 py-1.5 text-xs font-semibold ring-1 ring-inset transition ${
              kind === v ? "bg-blue-600 text-white ring-blue-600" : "bg-white text-slate-600 ring-slate-200 hover:bg-slate-50"
            }`}
          >
            {l}
          </button>
        ))}
      </div>
      <textarea
        className={`${inputCls} h-auto min-h-20 py-2`}
        value={body}
        onChange={(e) => setBody(e.target.value)}
        placeholder={kind === "task" ? "Ex. Relancer pour le paiement du mois" : "Ex. Appel de suivi : satisfait, demande une formation"}
        maxLength={2000}
      />
      {kind === "task" && (
        <FormField label="Échéance">
          <input type="date" className={inputCls} value={due} min={todayLocal()} onChange={(e) => setDue(e.target.value)} />
        </FormField>
      )}
      <ErrorNote text={error} />
      <Btn type="submit" loading={busy} className="w-full">
        {kind === "task" ? "Créer la tâche" : "Ajouter au suivi"}
      </Btn>
    </form>
  );
}

/* ------------------------------------------------------------------ *
 * Access control (sanctions)
 * ------------------------------------------------------------------ */

const LEVEL_CHOICES = [
  {
    value: "active",
    label: "Accès normal",
    desc: "Le client utilise l’application sans restriction.",
    cls: "peer-checked:border-emerald-500 peer-checked:bg-emerald-50",
  },
  {
    value: "read_only",
    label: "Lecture seule",
    desc: "Il peut consulter et exporter ses données, mais ne peut plus vendre, encaisser ni modifier.",
    cls: "peer-checked:border-amber-500 peer-checked:bg-amber-50",
  },
  {
    value: "suspended",
    label: "Suspendu",
    desc: "Plus aucun accès : il voit seulement un écran avec votre message et votre contact.",
    cls: "peer-checked:border-red-500 peer-checked:bg-red-50",
  },
] as const;

/** Sanction / restore a client. Every change is audited (reason required). */
export function AccessForm({ client, onDone }: { client: CrmClient; onDone: () => void }) {
  const [level, setLevel] = useState<string>(client.access.manual === "active" ? "read_only" : "active");
  const [reason, setReason] = useState("");
  const [note, setNote] = useState(client.access.note ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const unchanged = level === client.access.manual && (note.trim() || null) === (client.access.note ?? null);

  return (
    <form
      className="space-y-3"
      onSubmit={async (e) => {
        e.preventDefault();
        if (reason.trim().length < 4) return setError("Indiquez une raison (4 caractères minimum) : elle est gardée dans l’audit.");
        if (level === "suspended" && !window.confirm(`Suspendre ${client.name} ? Toute son équipe perdra l’accès immédiatement.`)) return;
        setBusy(true);
        setError(undefined);
        try {
          await postJson(`/api/platform/crm/clients/${client.orgId}/access`, {
            level,
            reason: reason.trim(),
            ...(level !== "active" && note.trim() ? { note: note.trim() } : {}),
          });
          onDone();
        } catch (err) {
          setError(err instanceof Error ? err.message : "Erreur inattendue");
        } finally {
          setBusy(false);
        }
      }}
    >
      <fieldset className="grid gap-2 sm:grid-cols-3">
        <legend className="mb-1 text-xs font-semibold text-slate-600">Niveau d’accès</legend>
        {LEVEL_CHOICES.map((o) => (
          <label key={o.value} className="cursor-pointer">
            <input type="radio" name="level" value={o.value} checked={level === o.value} onChange={() => setLevel(o.value)} className="peer sr-only" />
            <span className={`block h-full rounded-xl border-2 border-slate-200 p-3 transition hover:border-slate-300 ${o.cls}`}>
              <span className="block text-sm font-bold text-slate-900">
                {o.label}
                {client.access.manual === o.value && <span className="ml-1 text-[0.65rem] font-semibold text-slate-500">(actuel)</span>}
              </span>
              <span className="mt-1 block text-[0.72rem] leading-4 text-slate-600">{o.desc}</span>
            </span>
          </label>
        ))}
      </fieldset>
      <FormField label="Raison (gardée dans l’audit, non visible par le client)">
        <input className={inputCls} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Ex. 2 relances sans réponse" maxLength={500} required />
      </FormField>
      {level !== "active" && (
        <FormField label="Message affiché au client (facultatif)" hint="Ex. « Merci de régulariser votre abonnement au +243… »">
          <textarea className={`${inputCls} h-auto py-2`} rows={2} value={note} onChange={(e) => setNote(e.target.value)} maxLength={300} />
        </FormField>
      )}
      {client.access.source === "billing" && level === "active" && (
        <p className="rounded-lg bg-blue-50 px-3 py-2 text-xs leading-5 text-blue-800">
          La lecture seule actuelle est <b>automatique</b> (échéance dépassée). Pour la lever, enregistrez un paiement ou décalez l’échéance.
        </p>
      )}
      <ErrorNote text={error} />
      <Btn type="submit" variant={level === "active" ? "success" : "danger"} loading={busy} disabled={unchanged} className="w-full">
        {level === "active" ? "Rétablir l’accès" : level === "read_only" ? "Passer en lecture seule" : "Suspendre le client"}
      </Btn>
    </form>
  );
}

/** Move the due date: offered/removed days, or an exact date. */
export function PeriodForm({ client, onDone }: { client: CrmClient; onDone: () => void }) {
  const [mode, setMode] = useState<"days" | "date">("days");
  const [days, setDays] = useState(7);
  const [until, setUntil] = useState(client.subscription?.periodEnd.slice(0, 10) ?? todayLocal(30));
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  return (
    <form
      className="space-y-3"
      onSubmit={async (e) => {
        e.preventDefault();
        if (reason.trim().length < 4) return setError("Indiquez une raison (4 caractères minimum).");
        if (mode === "days" && (!Number.isInteger(days) || days === 0)) return setError("Nombre de jours invalide.");
        setBusy(true);
        setError(undefined);
        try {
          await postJson(`/api/platform/crm/clients/${client.orgId}/period`, {
            ...(mode === "days" ? { days } : { until: localDayToIso(until) }),
            reason: reason.trim(),
          });
          onDone();
        } catch (err) {
          setError(err instanceof Error ? err.message : "Erreur inattendue");
        } finally {
          setBusy(false);
        }
      }}
    >
      <div className="flex rounded-lg bg-slate-100 p-0.5 text-xs font-semibold">
        {(
          [
            ["days", "Ajouter / retirer des jours"],
            ["date", "Choisir une date"],
          ] as const
        ).map(([k, l]) => (
          <button
            key={k}
            type="button"
            onClick={() => setMode(k)}
            className={`flex-1 rounded-md px-2.5 py-1.5 ${mode === k ? "bg-white text-slate-900 shadow-sm" : "text-slate-500"}`}
          >
            {l}
          </button>
        ))}
      </div>
      {mode === "days" ? (
        <FormField label="Jours (négatif pour retirer)" hint="Ex. 7 = une semaine offerte ; -3 = corriger une erreur.">
          <div className="flex gap-2">
            {[7, 15, 30].map((n) => (
              <Btn key={n} variant={days === n ? "primary" : "outline"} onClick={() => setDays(n)} className="px-3">
                +{n} j
              </Btn>
            ))}
            <input type="number" className={inputCls} value={days} min={-365} max={365} onChange={(e) => setDays(Number(e.target.value))} />
          </div>
        </FormField>
      ) : (
        <FormField label="Nouvelle échéance">
          <input type="date" className={inputCls} value={until} onChange={(e) => setUntil(e.target.value)} required />
        </FormField>
      )}
      <FormField label="Raison (audit)">
        <input className={inputCls} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Ex. geste commercial, panne réseau…" maxLength={500} required />
      </FormField>
      <p className="rounded-lg bg-slate-50 px-3 py-2 text-xs leading-5 text-slate-600">
        Si l’échéance repasse dans le futur, une lecture seule automatique est levée tout de suite. Le plan et le statut ne changent pas.
      </p>
      <ErrorNote text={error} />
      <Btn type="submit" loading={busy} className="w-full">
        Appliquer
      </Btn>
    </form>
  );
}

/** Cancel a payment entered by mistake (append-only: a negative row is added). */
export function ReverseForm({ payment, onDone, onCancel }: { payment: PaymentRow; onDone: () => void; onCancel: () => void }) {
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  return (
    <form
      className="mt-2 space-y-2 rounded-lg border border-red-100 bg-red-50/60 p-3"
      onSubmit={async (e) => {
        e.preventDefault();
        if (reason.trim().length < 4) return setError("Indiquez une raison (4 caractères minimum).");
        setBusy(true);
        setError(undefined);
        try {
          await postJson(`/api/platform/crm/payments/${payment.id}/reverse`, { reason: reason.trim() });
          onDone();
        } catch (err) {
          setError(err instanceof Error ? err.message : "Erreur inattendue");
        } finally {
          setBusy(false);
        }
      }}
    >
      <p className="text-xs leading-5 text-red-900">
        Annuler ce paiement de <b>{money(payment.amountMinor, payment.currency)}</b> : l’échéance recule d’autant. Le paiement reste visible dans
        l’historique, barré, avec une ligne d’annulation.
      </p>
      <input className={inputCls} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Raison (ex. erreur de saisie, doublon)" maxLength={500} />
      <ErrorNote text={error} />
      <div className="flex gap-2">
        <Btn type="submit" variant="danger" loading={busy} className="h-8 text-xs">
          Confirmer l’annulation
        </Btn>
        <Btn variant="ghost" onClick={onCancel} className="h-8 text-xs">
          Retour
        </Btn>
      </div>
    </form>
  );
}

/* ------------------------------------------------------------------ *
 * Plans & settings
 * ------------------------------------------------------------------ */

const PLAN_ROWS = [
  ["free", "Gratuit"],
  ["pro", "Solo (1 activité)"],
  ["duo", "Duo (2 activités)"],
  ["enterprise", "Illimité"],
] as const;
/** The Free plan is retired from the offer (15-day trial, then paid): hidden here, values kept as-is. */
const VISIBLE_PLAN_ROWS = PLAN_ROWS.filter(([k]) => k !== "free");

export function SettingsForm({ settings, onDone }: { settings: CrmSettings; onDone: () => void }) {
  const [f, setF] = useState(() => ({
    trialDays: String(settings.trialDays),
    trialPlan: settings.trialPlan,
    graceDays: String(settings.graceDays),
    reminderDays: String(settings.reminderDays),
    supportPhone: settings.supportPhone,
    paymentInstructions: settings.paymentInstructions,
    plans: Object.fromEntries(
      PLAN_ROWS.map(([k]) => [
        k,
        {
          price: String(settings.plans[k].amountMinor / 100),
          priceCdf: String(settings.plans[k].amountCdfMinor ?? 0),
          seats: String(settings.plans[k].seats),
        },
      ]),
    ) as Record<(typeof PLAN_ROWS)[number][0], { price: string; priceCdf: string; seats: string }>,
  }));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [saved, setSaved] = useState(false);
  const set = (patch: Partial<typeof f>) => {
    setSaved(false);
    setF((x) => ({ ...x, ...patch }));
  };
  const int = (v: string) => (/^\d+$/.test(v.trim()) ? Number(v) : NaN);

  return (
    <form
      className="space-y-5"
      onSubmit={async (e) => {
        e.preventDefault();
        const plans = Object.fromEntries(
          PLAN_ROWS.map(([k]) => {
            const price = Number(f.plans[k].price.replace(",", "."));
            return [
              k,
              {
                amountMinor: Math.round(price * 100),
                // Francs have no cents: whole number, spaces allowed ("50 000").
                amountCdfMinor: int(f.plans[k].priceCdf.replace(/[\s\u00a0.]/g, "") || "0"),
                seats: int(f.plans[k].seats),
              },
            ];
          }),
        );
        const body = {
          trialDays: int(f.trialDays),
          trialPlan: f.trialPlan,
          graceDays: int(f.graceDays),
          reminderDays: int(f.reminderDays),
          plans,
          supportPhone: f.supportPhone.trim(),
          paymentInstructions: f.paymentInstructions.trim(),
        };
        const bad = [body.trialDays, body.graceDays, body.reminderDays, ...Object.values(plans).flatMap((p) => [p.amountMinor, p.amountCdfMinor, p.seats])].some(
          (n) => !Number.isFinite(n) || n < 0,
        );
        if (bad) return setError("Vérifiez les nombres : uniquement des chiffres positifs.");
        setBusy(true);
        setError(undefined);
        try {
          await postJson("/api/platform/crm/settings", body);
          setSaved(true);
          onDone();
        } catch (err) {
          setError(err instanceof Error ? err.message : "Erreur inattendue");
        } finally {
          setBusy(false);
        }
      }}
    >
      <section>
        <h3 className="mb-2 text-sm font-bold text-slate-800">Prix des plans (par mois)</h3>
        <div className="overflow-hidden rounded-xl border border-slate-200">
          <table className="w-full text-sm">
            <thead className="bg-slate-50 text-left text-xs font-semibold text-slate-500">
              <tr>
                <th className="px-3 py-2">Plan</th>
                <th className="px-3 py-2">Prix (USD)</th>
                <th className="px-3 py-2">Prix (FC)</th>
                <th className="px-3 py-2">Utilisateurs inclus</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {VISIBLE_PLAN_ROWS.map(([k, label]) => (
                <tr key={k}>
                  <td className="px-3 py-2 font-semibold text-slate-800">{label}</td>
                  <td className="px-3 py-2">
                    <input
                      className={inputCls}
                      inputMode="decimal"
                      aria-label={`Prix ${label}`}
                      value={f.plans[k].price}
                      onChange={(e) => set({ plans: { ...f.plans, [k]: { ...f.plans[k], price: e.target.value } } })}
                    />
                  </td>
                  <td className="px-3 py-2">
                    <input
                      className={inputCls}
                      inputMode="numeric"
                      aria-label={`Prix en francs ${label}`}
                      placeholder="0"
                      value={f.plans[k].priceCdf}
                      onChange={(e) => set({ plans: { ...f.plans, [k]: { ...f.plans[k], priceCdf: e.target.value } } })}
                    />
                  </td>
                  <td className="px-3 py-2">
                    <input
                      className={inputCls}
                      inputMode="numeric"
                      aria-label={`Utilisateurs ${label}`}
                      value={f.plans[k].seats}
                      onChange={(e) => set({ plans: { ...f.plans, [k]: { ...f.plans[k], seats: e.target.value } } })}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="mt-1.5 text-[0.72rem] text-slate-500">
          Les nouveaux prix s’appliquent aux nouveaux clients et aux changements de plan. Les clients existants gardent leur prix actuel (modifiable
          dans leur fiche). Prix (FC) : prix du paiement en ligne en francs congolais, jamais converti depuis le dollar — laissez 0 pour ne proposer
          que le dollar.
        </p>
      </section>

      <section className="grid gap-3 sm:grid-cols-2">
        <FormField label="Durée de l’essai gratuit (jours)">
          <input className={inputCls} inputMode="numeric" value={f.trialDays} onChange={(e) => set({ trialDays: e.target.value })} />
        </FormField>
        <FormField label="Plan pendant l’essai">
          <select className={inputCls} value={f.trialPlan} onChange={(e) => set({ trialPlan: e.target.value as CrmSettings["trialPlan"] })}>
            {VISIBLE_PLAN_ROWS.concat(f.trialPlan === "free" ? [PLAN_ROWS[0]] : []).map(([k, l]) => (
              <option key={k} value={k}>
                {l}
              </option>
            ))}
          </select>
        </FormField>
        <FormField label="Rappel avant l’échéance (jours)" hint="Le client voit un bandeau de rappel à partir de ce moment.">
          <input className={inputCls} inputMode="numeric" value={f.reminderDays} onChange={(e) => set({ reminderDays: e.target.value })} />
        </FormField>
        <FormField label="Délai de grâce (jours)" hint="Après l’échéance, le client passe automatiquement en lecture seule au bout de ce délai.">
          <input className={inputCls} inputMode="numeric" value={f.graceDays} onChange={(e) => set({ graceDays: e.target.value })} />
        </FormField>
      </section>

      <section className="grid gap-3">
        <FormField label="Numéro WhatsApp / téléphone du support" hint="Affiché aux clients pour payer ou demander de l’aide.">
          <input className={inputCls} value={f.supportPhone} onChange={(e) => set({ supportPhone: e.target.value })} placeholder="+243 …" maxLength={40} />
        </FormField>
        <FormField label="Instructions de paiement" hint="Ex. « M-Pesa 081 234 5678 au nom de VANNY SARL — envoyez la référence par WhatsApp. »">
          <textarea
            className={`${inputCls} h-auto py-2`}
            rows={3}
            value={f.paymentInstructions}
            onChange={(e) => set({ paymentInstructions: e.target.value })}
            maxLength={500}
          />
        </FormField>
      </section>

      <ErrorNote text={error} />
      {saved && <p className="rounded-lg bg-emerald-50 px-3 py-2 text-sm font-medium text-emerald-700">Réglages enregistrés ✔</p>}
      <Btn type="submit" loading={busy}>
        Enregistrer les réglages
      </Btn>
    </form>
  );
}
