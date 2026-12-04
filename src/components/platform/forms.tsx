"use client";

import { useState } from "react";
import type { CrmClient } from "@/server/platform-crm";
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
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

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
            <option value="pro">Pro</option>
            <option value="enterprise">Entreprise</option>
            <option value="free">Gratuit</option>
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
            <option value="free">Gratuit</option>
            <option value="pro">Pro</option>
            <option value="enterprise">Entreprise</option>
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
