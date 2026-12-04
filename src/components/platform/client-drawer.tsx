"use client";

import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  Ban,
  Building2,
  CalendarClock,
  CalendarRange,
  Eye,
  ShieldAlert,
  ShieldCheck,
  Undo2,
  Check,
  CreditCard,
  Mail,
  MessageCircle,
  Package,
  Phone,
  ShoppingCart,
  Store,
  Users,
  X,
} from "lucide-react";
import type { CrmClientDetail } from "@/server/platform-crm";
import { getJson, postJson } from "./api";
import {
  ago,
  BILLING_ACTION_LABELS,
  date,
  dateTime,
  HEALTH_META,
  money,
  NOTE_META,
  num,
  sectorLabel,
  STATUS_META,
  whatsappLink,
} from "./format";
import { AccessForm, NoteForm, PaymentForm, PeriodForm, ReverseForm, SubscriptionForm, TrialForm } from "./forms";
import { Bars, Btn, ErrorNote, Pill } from "./kit";

type Tab = "overview" | "billing" | "access" | "followup" | "team";

const ACCESS_META = {
  active: { label: "Accès normal", tone: "green" as const, icon: ShieldCheck },
  read_only: { label: "Lecture seule", tone: "amber" as const, icon: Eye },
  suspended: { label: "Suspendu", tone: "red" as const, icon: Ban },
};

export function ClientDrawer({
  orgId,
  catalog,
  onClose,
  onChanged,
}: {
  orgId: string;
  catalog: { code: string; label: string; amountMinor: number; seats: number }[];
  onClose: () => void;
  onChanged: () => void;
}) {
  const [tab, setTab] = useState<Tab>("overview");
  const [action, setAction] = useState<null | "payment" | "trial" | "subscription" | "period">(null);
  const [reversing, setReversing] = useState<string | null>(null);
  const q = useQuery({
    queryKey: ["crm-client", orgId],
    queryFn: () => getJson<CrmClientDetail>(`/api/platform/crm/clients/${orgId}`),
  });

  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [onClose]);

  async function refresh() {
    setAction(null);
    setReversing(null);
    await q.refetch();
    onChanged();
  }

  const d = q.data;
  const c = d?.client;
  const s = c?.subscription;
  const st = s ? STATUS_META[s.effectiveStatus] : null;
  const wa = whatsappLink(c?.owner?.phone);
  const acc = c?.access;
  const accMeta = acc ? ACCESS_META[acc.level] : null;

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-slate-900/30 backdrop-blur-[1px]" onClick={onClose}>
      <aside
        role="dialog"
        aria-modal="true"
        aria-label="Fiche client"
        className="flex h-full w-full max-w-2xl flex-col bg-slate-50 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <header className="border-b border-slate-200 bg-white px-5 pt-4">
          <div className="flex items-start justify-between gap-3">
            <div className="flex min-w-0 items-center gap-3">
              <span className="flex size-12 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-blue-600 to-indigo-700 text-lg font-extrabold text-white">
                {(c?.name ?? "·").slice(0, 1).toUpperCase()}
              </span>
              <div className="min-w-0">
                <h2 className="truncate text-lg font-extrabold text-slate-900">{c?.name ?? "Chargement…"}</h2>
                <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-slate-500">
                  {st && <Pill tone={st.tone}>{st.label}</Pill>}
                  {acc && accMeta && acc.level !== "active" && (
                    <Pill tone={accMeta.tone}>
                      {accMeta.label}
                      {acc.source === "billing" ? " (auto)" : ""}
                    </Pill>
                  )}
                  {c && <Pill tone={HEALTH_META[c.health].tone}>Usage : {HEALTH_META[c.health].label.toLowerCase()}</Pill>}
                  {c && <span>{sectorLabel(c.sector)} · client depuis le {date(c.createdAt)}</span>}
                </div>
              </div>
            </div>
            <button type="button" onClick={onClose} className="rounded-lg p-2 text-slate-400 hover:bg-slate-100 hover:text-slate-700" aria-label="Fermer">
              <X className="size-5" />
            </button>
          </div>
          {c?.owner && (
            <div className="mt-3 flex flex-wrap items-center gap-2 text-sm">
              <span className="font-semibold text-slate-700">{c.owner.name}</span>
              {wa && (
                <a href={wa} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700">
                  <MessageCircle className="size-3.5" /> WhatsApp
                </a>
              )}
              {c.owner.phone && (
                <a href={`tel:${c.owner.phone}`} className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50">
                  <Phone className="size-3.5" /> {c.owner.phone}
                </a>
              )}
              {c.owner.email && (
                <a href={`mailto:${c.owner.email}`} className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50">
                  <Mail className="size-3.5" /> {c.owner.email}
                </a>
              )}
            </div>
          )}
          <nav className="mt-3 -mb-px flex gap-1 overflow-x-auto" role="tablist">
            {(
              [
                ["overview", "Aperçu"],
                ["billing", "Abonnement & paiements"],
                ["access", "Accès & sanctions"],
                ["followup", `Suivi${d?.notes.length ? ` (${d.notes.length})` : ""}`],
                ["team", "Équipe"],
              ] as [Tab, string][]
            ).map(([k, l]) => (
              <button
                key={k}
                type="button"
                role="tab"
                aria-selected={tab === k}
                onClick={() => setTab(k)}
                className={`border-b-2 px-3 py-2.5 text-sm font-semibold whitespace-nowrap transition ${
                  tab === k ? "border-blue-600 text-blue-700" : "border-transparent text-slate-500 hover:text-slate-800"
                }`}
              >
                {l}
              </button>
            ))}
          </nav>
        </header>

        <div className="flex-1 space-y-4 overflow-y-auto p-5">
          {q.isLoading && <p className="text-sm text-slate-500">Chargement de la fiche…</p>}
          <ErrorNote text={q.error instanceof Error ? q.error.message : null} />

          {d && c && tab === "overview" && (
            <>
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                {[
                  { icon: ShoppingCart, label: "Ventes (30 j)", value: num(c.activity.sales30) },
                  { icon: CreditCard, label: "CA USD (30 j)", value: money(c.activity.usd30, "USD") },
                  { icon: CalendarClock, label: "Dernière vente", value: c.activity.lastSaleAt ? ago(c.activity.lastSaleAt) : "Aucune" },
                  { icon: Package, label: "Produits", value: num(c.productCount) },
                ].map((k) => (
                  <div key={k.label} className="rounded-xl border border-slate-200 bg-white p-3">
                    <k.icon className="size-4 text-blue-600" aria-hidden />
                    <p className="mt-2 text-base font-extrabold text-slate-900 tabular-nums">{k.value}</p>
                    <p className="text-[0.7rem] font-medium text-slate-500">{k.label}</p>
                  </div>
                ))}
              </div>
              {c.activity.cdf30 > 0 && (
                <p className="text-xs text-slate-500">CA en francs sur 30 jours : <b>{money(c.activity.cdf30, "CDF")}</b></p>
              )}
              <section className="rounded-xl border border-slate-200 bg-white p-4">
                <h3 className="mb-3 text-sm font-bold text-slate-800">Ventes par jour (30 derniers jours)</h3>
                {d.capabilities.activity ? (
                  <Bars values={d.salesSeries.map((x) => x.n)} labels={d.salesSeries.map((x) => x.day.slice(5).split("-").reverse().join("/"))} />
                ) : (
                  <p className="text-sm text-slate-500">Activité indisponible pour le moment.</p>
                )}
              </section>
              <section className="grid gap-3 sm:grid-cols-2">
                <div className="rounded-xl border border-slate-200 bg-white p-4 text-sm">
                  <h3 className="mb-2 font-bold text-slate-800">Utilisation</h3>
                  <dl className="space-y-1.5 text-slate-600">
                    <div className="flex justify-between"><dt>Dernière vente</dt><dd className="font-semibold text-slate-800">{ago(c.activity.lastSaleAt)}</dd></div>
                    <div className="flex justify-between"><dt>Dernière connexion</dt><dd className="font-semibold text-slate-800">{ago(c.activity.lastSeenAt)}</dd></div>
                    <div className="flex justify-between"><dt>Membres</dt><dd className="font-semibold text-slate-800">{c.memberCount}</dd></div>
                    <div className="flex justify-between"><dt>Succursales</dt><dd className="font-semibold text-slate-800">{c.branchCount}</dd></div>
                  </dl>
                </div>
                <div className="rounded-xl border border-slate-200 bg-white p-4 text-sm">
                  <h3 className="mb-2 font-bold text-slate-800">Abonnement</h3>
                  {s ? (
                    <dl className="space-y-1.5 text-slate-600">
                      <div className="flex justify-between"><dt>Plan</dt><dd className="font-semibold text-slate-800">{s.planLabel}</dd></div>
                      <div className="flex justify-between"><dt>Prix</dt><dd className="font-semibold text-slate-800">{money(s.amountMinor, s.currency)} / mois</dd></div>
                      <div className="flex justify-between"><dt>Échéance</dt><dd className="font-semibold text-slate-800">{date(s.periodEnd)}</dd></div>
                      <div className="flex justify-between"><dt>Total payé</dt><dd className="font-semibold text-slate-800">{money(c.paidUsd, "USD")}{c.paidCdf ? ` + ${money(c.paidCdf, "CDF")}` : ""}</dd></div>
                    </dl>
                  ) : (
                    <p className="text-slate-500">Aucun abonnement.</p>
                  )}
                </div>
              </section>
            </>
          )}

          {d && c && tab === "billing" && (
            <>
              {s && (
                <section className="rounded-xl border border-slate-200 bg-white p-4">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <p className="text-xs font-semibold text-slate-500 uppercase">Plan actuel</p>
                      <p className="text-xl font-extrabold text-slate-900">
                        {s.planLabel} <span className="text-sm font-semibold text-slate-500">· {money(s.amountMinor, s.currency)} / mois</span>
                      </p>
                      <p className="mt-1 text-sm text-slate-600">
                        {s.daysLeft >= 0 ? `Échéance le ${date(s.periodEnd)} (dans ${s.daysLeft} j)` : `Échéance dépassée depuis le ${date(s.periodEnd)}`}
                      </p>
                    </div>
                    {st && <Pill tone={st.tone}>{st.label}</Pill>}
                  </div>
                  <div className="mt-4 flex flex-wrap gap-2">
                    <Btn variant="success" onClick={() => setAction(action === "payment" ? null : "payment")}>
                      <CreditCard className="size-4" /> Enregistrer un paiement
                    </Btn>
                    {s.status === "trialing" && (
                      <Btn variant="outline" onClick={() => setAction(action === "trial" ? null : "trial")}>
                        <CalendarClock className="size-4" /> Prolonger l’essai
                      </Btn>
                    )}
                    <Btn variant="outline" onClick={() => setAction(action === "period" ? null : "period")}>
                      <CalendarRange className="size-4" /> Décaler l’échéance
                    </Btn>
                    <Btn variant="ghost" onClick={() => setAction(action === "subscription" ? null : "subscription")}>
                      Changer plan / prix / statut
                    </Btn>
                  </div>
                  {action && (
                    <div className="mt-4 border-t border-slate-100 pt-4">
                      {!d.capabilities.payments && action === "payment" ? (
                        <ErrorNote text="Les paiements seront disponibles après l’application de la migration 0020 sur la base." />
                      ) : action === "payment" ? (
                        <PaymentForm client={c} onDone={refresh} />
                      ) : action === "trial" ? (
                        <TrialForm client={c} onDone={refresh} />
                      ) : action === "period" ? (
                        <PeriodForm client={c} onDone={refresh} />
                      ) : (
                        <SubscriptionForm client={c} catalog={catalog} onDone={refresh} />
                      )}
                    </div>
                  )}
                </section>
              )}
              <section className="rounded-xl border border-slate-200 bg-white">
                <h3 className="border-b border-slate-100 px-4 py-3 text-sm font-bold text-slate-800">Paiements reçus</h3>
                {d.payments.length === 0 ? (
                  <p className="px-4 py-6 text-center text-sm text-slate-500">Aucun paiement enregistré.</p>
                ) : (
                  <ul className="divide-y divide-slate-100">
                    {d.payments.map((p) => (
                      <li key={p.id} className="px-4 py-3 text-sm">
                        <div className="flex items-center justify-between gap-3">
                          <div className="min-w-0">
                            <p className={`font-semibold ${p.reversed ? "text-slate-400 line-through" : p.reversalOf ? "text-red-700" : "text-slate-800"}`}>
                              {p.reversalOf ? "Annulation · " : ""}
                              {money(p.amountMinor, p.currency)} · {p.methodLabel}
                            </p>
                            <p className="text-xs text-slate-500">
                              {date(p.paidAt)}
                              {p.reversalOf ? "" : ` · ${p.months} mois`}
                              {p.reference && !p.reversalOf ? ` · réf. ${p.reference}` : ""}
                              {p.note ? ` · ${p.note}` : ""}
                              {p.reversed ? " · annulé" : ""}
                            </p>
                          </div>
                          {p.reversalOf ? (
                            <Undo2 className="size-4 shrink-0 text-red-500" aria-label="Annulation" />
                          ) : p.reversed ? (
                            <X className="size-4 shrink-0 text-slate-400" aria-label="Annulé" />
                          ) : (
                            <span className="flex shrink-0 items-center gap-2">
                              <Check className="size-4 text-emerald-600" aria-hidden />
                              <button
                                type="button"
                                onClick={() => setReversing(reversing === p.id ? null : p.id)}
                                className="text-xs font-semibold text-red-600 hover:underline"
                              >
                                Annuler
                              </button>
                            </span>
                          )}
                        </div>
                        {reversing === p.id && <ReverseForm payment={p} onDone={refresh} onCancel={() => setReversing(null)} />}
                      </li>
                    ))}
                  </ul>
                )}
              </section>
              <section className="rounded-xl border border-slate-200 bg-white">
                <h3 className="border-b border-slate-100 px-4 py-3 text-sm font-bold text-slate-800">Historique de l’abonnement (audit)</h3>
                <ul className="divide-y divide-slate-100">
                  {d.billing.map((b, i) => (
                    <li key={i} className="px-4 py-3 text-sm">
                      <p className="font-semibold text-slate-800">{BILLING_ACTION_LABELS[b.action] ?? b.action}</p>
                      <p className="text-xs text-slate-500">{dateTime(b.at)} · {b.reason}</p>
                    </li>
                  ))}
                  {d.billing.length === 0 && <li className="px-4 py-6 text-center text-sm text-slate-500">Aucun événement.</li>}
                </ul>
              </section>
            </>
          )}

          {d && c && acc && accMeta && tab === "access" && (
            <>
              <section
                className={`rounded-xl border p-4 ${
                  acc.level === "suspended" ? "border-red-200 bg-red-50" : acc.level === "read_only" ? "border-amber-200 bg-amber-50" : "border-slate-200 bg-white"
                }`}
              >
                <div className="flex items-start gap-3">
                  <accMeta.icon
                    className={`mt-0.5 size-6 shrink-0 ${acc.level === "suspended" ? "text-red-600" : acc.level === "read_only" ? "text-amber-600" : "text-emerald-600"}`}
                    aria-hidden
                  />
                  <div className="min-w-0 text-sm">
                    <p className="text-base font-extrabold text-slate-900">{accMeta.label}</p>
                    <p className="mt-0.5 text-slate-700">
                      {acc.level === "active"
                        ? "Le client utilise l’application normalement."
                        : acc.source === "billing"
                          ? "Lecture seule automatique : l’échéance est dépassée et le délai de grâce est écoulé. Elle sera levée dès que vous enregistrez un paiement ou décalez l’échéance."
                          : acc.level === "read_only"
                            ? "Lecture seule décidée par la plateforme."
                            : "Suspension décidée par la plateforme : plus aucun accès."}
                    </p>
                    {acc.level === "active" && acc.daysToLock !== null && acc.daysToLock >= 0 && acc.lockAt && (
                      <p className="mt-1 flex items-center gap-1.5 font-semibold text-amber-700">
                        <ShieldAlert className="size-4" aria-hidden />
                        Lecture seule automatique le {date(acc.lockAt)} (dans {acc.daysToLock} j) sans paiement.
                      </p>
                    )}
                    {acc.note && acc.level !== "active" && (
                      <p className="mt-2 rounded-lg bg-white/70 px-3 py-2 text-xs text-slate-700">
                        Message affiché au client : « {acc.note} »
                      </p>
                    )}
                  </div>
                </div>
              </section>
              <section className="rounded-xl border border-slate-200 bg-white p-4">
                <h3 className="mb-3 text-sm font-bold text-slate-800">Changer l’accès</h3>
                {d.capabilities.access ? (
                  <AccessForm key={`${acc.manual}-${acc.note ?? ""}`} client={c} onDone={refresh} />
                ) : (
                  <ErrorNote text="Les sanctions seront disponibles après l’application de la migration 0021 sur la base." />
                )}
              </section>
              <section className="rounded-xl border border-slate-200 bg-white">
                <h3 className="border-b border-slate-100 px-4 py-3 text-sm font-bold text-slate-800">Historique des sanctions</h3>
                <ul className="divide-y divide-slate-100">
                  {d.notes
                    .filter((n) => n.kind === "sanction")
                    .map((n) => (
                      <li key={n.id} className="px-4 py-3 text-sm">
                        <p className="font-semibold whitespace-pre-wrap text-slate-800">{n.body}</p>
                        <p className="text-xs text-slate-500">
                          {dateTime(n.createdAt)}
                          {n.operatorName ? ` · ${n.operatorName}` : ""}
                        </p>
                      </li>
                    ))}
                  {!d.notes.some((n) => n.kind === "sanction") && <li className="px-4 py-6 text-center text-sm text-slate-500">Aucune sanction.</li>}
                </ul>
              </section>
            </>
          )}

          {d && c && tab === "followup" && (
            <>
              <section className="rounded-xl border border-slate-200 bg-white p-4">
                {d.capabilities.notes ? (
                  <NoteForm client={c} onDone={refresh} />
                ) : (
                  <ErrorNote text="Le suivi sera disponible après l’application de la migration 0020 sur la base." />
                )}
              </section>
              <ol className="relative space-y-3 border-l-2 border-slate-200 pl-5">
                {d.notes.map((n) => {
                  const meta = NOTE_META[n.kind] ?? NOTE_META.note!;
                  const overdue = n.kind === "task" && !n.doneAt && n.dueAt && new Date(n.dueAt).getTime() < q.dataUpdatedAt;
                  return (
                    <li key={n.id} className="relative">
                      <span className="absolute top-1 -left-[1.95rem] flex size-6 items-center justify-center rounded-full bg-white text-sm ring-2 ring-slate-200">
                        {meta.emoji}
                      </span>
                      <div className={`rounded-xl border bg-white p-3 ${overdue ? "border-red-200" : "border-slate-200"}`}>
                        <div className="flex items-start justify-between gap-2">
                          <p className={`text-sm whitespace-pre-wrap text-slate-800 ${n.doneAt ? "text-slate-400 line-through" : ""}`}>{n.body}</p>
                          {n.kind === "task" && !n.doneAt && (
                            <Btn
                              variant="outline"
                              className="h-7 shrink-0 px-2 text-xs"
                              onClick={async () => {
                                await postJson(`/api/platform/crm/notes/${n.id}/done`, {});
                                await refresh();
                              }}
                            >
                              <Check className="size-3.5" /> Fait
                            </Btn>
                          )}
                        </div>
                        <p className="mt-1.5 text-[0.7rem] text-slate-500">
                          {meta.label} · {dateTime(n.createdAt)}
                          {n.operatorName ? ` · ${n.operatorName}` : ""}
                          {n.kind === "task" && n.dueAt && (
                            <span className={overdue ? "font-bold text-red-600" : ""}> · échéance {date(n.dueAt)}</span>
                          )}
                          {n.doneAt && ` · terminée le ${date(n.doneAt)}`}
                        </p>
                      </div>
                    </li>
                  );
                })}
                {d.notes.length === 0 && <li className="text-sm text-slate-500">Aucune note pour l’instant. Notez vos appels, échanges WhatsApp et visites.</li>}
              </ol>
            </>
          )}

          {d && tab === "team" && (
            <>
              <section className="rounded-xl border border-slate-200 bg-white">
                <h3 className="flex items-center gap-2 border-b border-slate-100 px-4 py-3 text-sm font-bold text-slate-800">
                  <Users className="size-4" /> Membres ({d.members.length})
                </h3>
                <ul className="divide-y divide-slate-100">
                  {d.members.map((m, i) => (
                    <li key={i} className="flex items-center justify-between gap-3 px-4 py-3 text-sm">
                      <div className="min-w-0">
                        <p className="truncate font-semibold text-slate-800">{m.name}</p>
                        <p className="truncate text-xs text-slate-500">{[m.phone, m.email].filter(Boolean).join(" · ") || "—"}</p>
                      </div>
                      <span className="shrink-0 rounded-md bg-slate-100 px-2 py-0.5 text-xs font-semibold text-slate-600">{m.role}</span>
                    </li>
                  ))}
                </ul>
              </section>
              <section className="rounded-xl border border-slate-200 bg-white">
                <h3 className="flex items-center gap-2 border-b border-slate-100 px-4 py-3 text-sm font-bold text-slate-800">
                  <Store className="size-4" /> Succursales ({d.branches.length})
                </h3>
                <ul className="divide-y divide-slate-100">
                  {d.branches.map((b) => (
                    <li key={b.id} className="flex items-center justify-between px-4 py-3 text-sm">
                      <span className="flex items-center gap-2 font-semibold text-slate-800"><Building2 className="size-4 text-slate-400" />{b.name}</span>
                      <Pill tone={b.isActive ? "green" : "slate"}>{b.isActive ? "Active" : "Inactive"}</Pill>
                    </li>
                  ))}
                  {d.branches.length === 0 && <li className="px-4 py-6 text-center text-sm text-slate-500">Aucune succursale.</li>}
                </ul>
              </section>
            </>
          )}
        </div>
      </aside>
    </div>
  );
}
