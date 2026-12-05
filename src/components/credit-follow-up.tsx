"use client";

/**
 * 0028 — RELANCES (follow-ups) of customer credits.
 *
 * Built for people who are not at ease with phones: one big green button
 * « Relancer sur WhatsApp » (message already written), a clear colored badge
 * (« En retard de 5 jours », « Promis pour le 10/12 »), and the rest folded
 * under « Autres actions ».
 */
import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { CalendarClock, ChevronDown, MessageCircle, PhoneCall } from "lucide-react";
import { formatMinor, type Currency } from "@/lib/money";
import { creditStatus, daysBetween, reminderMessage, whatsappLink, type CreditStatus } from "@/lib/receivables";
import { ApiErrorText, Badge, Button, Input } from "@/components/ui";

export interface FollowUpRow {
  saleId: string;
  customerName: string;
  customerPhone?: string | null;
  currency: Currency;
  dueMinor: number;
  dueOn: string;
  saleDate: string;
  today: string;
  reminderCount: number;
  lastReminderAt: string | null;
  lastReminderChannel: string | null;
  promisedOn: string | null;
}

const CHANNEL_LABEL: Record<string, string> = {
  whatsapp: "WhatsApp", call: "appel", visit: "visite", sms: "SMS", other: "autre",
};

function frDate(iso: string) {
  return `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;
}

export function statusBadge(status: CreditStatus, days: number, promisedOn: string | null) {
  switch (status) {
    case "late": return <Badge tone="danger">En retard de {days} jour{days > 1 ? "s" : ""}</Badge>;
    case "broken": return <Badge tone="danger">Promesse non tenue ({days} j)</Badge>;
    case "today": return <Badge tone="warning">À payer aujourd’hui</Badge>;
    case "soon": return <Badge tone="warning">À payer dans {days} jour{days > 1 ? "s" : ""}</Badge>;
    case "promised": return <Badge tone="primary">Promis pour le {frDate(promisedOn ?? "")}</Badge>;
    default: return <Badge tone="neutral">Dans {days} jours</Badge>;
  }
}

async function send(path: string, method: "POST" | "PUT", body: unknown) {
  const res = await fetch(path, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || "Action impossible. Réessayez.");
  return data;
}

export function CreditFollowUp({ row, shopName, branchId, canFollowUp }: {
  row: FollowUpRow;
  shopName: string;
  branchId: string;
  canFollowUp: boolean;
}) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState("");
  const [promise, setPromise] = useState("");
  const [newDue, setNewDue] = useState("");
  const [done, setDone] = useState("");
  const refresh = () => qc.invalidateQueries({ queryKey: ["receivables", branchId] });

  const remind = useMutation({
    mutationFn: (body: { channel: "whatsapp" | "call" | "visit"; note?: string | undefined; promisedOn?: string | null | undefined }) =>
      send(`/api/sales/${row.saleId}/reminders`, "POST", body),
    onSuccess: async (_, body) => {
      setDone(body.channel === "whatsapp" ? "Relance WhatsApp enregistrée." : body.promisedOn ? `Promesse notée pour le ${frDate(body.promisedOn)}.` : "Relance enregistrée.");
      setNote(""); setPromise("");
      await refresh();
    },
  });
  const changeDue = useMutation({
    mutationFn: (dueOn: string) => send(`/api/sales/${row.saleId}/due-date`, "PUT", { dueOn }),
    onSuccess: async (_, dueOn) => { setDone(`Nouvelle échéance : ${frDate(dueOn)}.`); setNewDue(""); await refresh(); },
  });

  const { status, days } = creditStatus(row.dueOn, row.today, row.promisedOn);
  const amount = formatMinor(row.dueMinor, row.currency);
  const message = reminderMessage({ customerName: row.customerName, shopName, amount, saleDate: row.saleDate, dueOn: row.dueOn, today: row.today });
  const link = whatsappLink(row.customerPhone, message);
  const lastAgo = row.lastReminderAt ? daysBetween(row.lastReminderAt.slice(0, 10), row.today) : null;
  const busy = remind.isPending || changeDue.isPending;

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        {statusBadge(status, days, row.promisedOn)}
        <span>Échéance {frDate(row.dueOn)}</span>
        {lastAgo !== null ? (
          <span>· Relancé {lastAgo === 0 ? "aujourd’hui" : `il y a ${lastAgo} j`} ({CHANNEL_LABEL[row.lastReminderChannel ?? ""] ?? "relance"}{row.reminderCount > 1 ? `, ${row.reminderCount} fois` : ""})</span>
        ) : <span>· Jamais relancé</span>}
      </div>
      {canFollowUp ? (
        <div className="flex flex-wrap gap-2">
          {link ? (
            <a
              href={link}
              target="_blank"
              rel="noopener noreferrer"
              onClick={() => { setDone(""); remind.mutate({ channel: "whatsapp" }); }}
              className="inline-flex min-h-11 items-center gap-2 rounded-control bg-[#1f9d55] px-4 text-sm font-semibold text-white hover:bg-[#188047]"
            >
              <MessageCircle className="size-4" /> Relancer sur WhatsApp
            </a>
          ) : (
            <span className="inline-flex min-h-11 items-center rounded-control bg-surface-inset px-3 text-xs text-muted-foreground">
              Pas de numéro WhatsApp : appelez ou passez voir le client.
            </span>
          )}
          <Button type="button" variant="outline" className="min-h-11" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
            Autres actions <ChevronDown className={`size-4 transition-transform ${open ? "rotate-180" : ""}`} />
          </Button>
        </div>
      ) : null}
      {canFollowUp && open ? (
        <div className="space-y-3 rounded-control border border-border bg-surface-raised p-3">
          <div className="space-y-2">
            <p className="text-sm font-semibold">J’ai appelé ou vu le client</p>
            <Input value={note} maxLength={300} onChange={(e) => setNote(e.target.value)} placeholder="Ce qu’il a dit (facultatif)" aria-label="Note de la relance" />
            <label className="block text-xs text-muted-foreground">
              Il promet de payer le (facultatif)
              <Input type="date" value={promise} min={row.today} onChange={(e) => setPromise(e.target.value)} className="mt-1" />
            </label>
            <div className="flex flex-wrap gap-2">
              <Button type="button" disabled={busy} loading={remind.isPending} onClick={() => { setDone(""); remind.mutate({ channel: "call", note: note.trim() || undefined, promisedOn: promise || null }); }}>
                <PhoneCall className="size-4" /> Noter l’appel
              </Button>
              <Button type="button" variant="outline" disabled={busy} onClick={() => { setDone(""); remind.mutate({ channel: "visit", note: note.trim() || undefined, promisedOn: promise || null }); }}>
                Noter la visite
              </Button>
            </div>
          </div>
          <div className="space-y-2 border-t border-border pt-3">
            <p className="text-sm font-semibold">Donner plus de temps</p>
            <div className="flex flex-wrap items-center gap-2">
              <Input type="date" value={newDue} min={row.today} onChange={(e) => setNewDue(e.target.value)} className="w-auto" aria-label="Nouvelle date d’échéance" />
              <Button type="button" variant="outline" disabled={busy || !newDue} loading={changeDue.isPending} onClick={() => { setDone(""); changeDue.mutate(newDue); }}>
                <CalendarClock className="size-4" /> Changer l’échéance
              </Button>
            </div>
          </div>
        </div>
      ) : null}
      <ApiErrorText error={remind.error instanceof Error ? remind.error.message : changeDue.error instanceof Error ? changeDue.error.message : ""} />
      {done ? <p role="status" className="text-xs text-success">{done}</p> : null}
    </div>
  );
}

/** Totals strip at the top of the list: what is late, what is promised. */
export function CreditSummary({ rows, onlyLate, setOnlyLate }: {
  rows: FollowUpRow[];
  onlyLate: boolean;
  setOnlyLate: (v: boolean) => void;
}) {
  const late = rows.filter((r) => { const s = creditStatus(r.dueOn, r.today, r.promisedOn).status; return s === "late" || s === "broken"; });
  const totals = new Map<Currency, number>();
  for (const r of late) totals.set(r.currency, (totals.get(r.currency) ?? 0) + r.dueMinor);
  const amount = [...totals].map(([c, v]) => formatMinor(v, c)).join(" + ");
  if (rows.length === 0) return null;
  return (
    <div className={`mt-3 flex flex-wrap items-center justify-between gap-2 rounded-control p-3 ${late.length ? "bg-accent-soft" : "bg-success-soft"}`}>
      <p className={`text-sm font-semibold ${late.length ? "text-accent" : "text-success"}`}>
        {late.length ? `${late.length} crédit(s) en retard · ${amount} à récupérer` : "Aucun crédit en retard. Bravo !"}
      </p>
      {late.length ? (
        <Button type="button" variant="outline" className="min-h-10 text-xs" onClick={() => setOnlyLate(!onlyLate)}>
          {onlyLate ? "Voir tous les crédits" : "Voir seulement les retards"}
        </Button>
      ) : null}
    </div>
  );
}
