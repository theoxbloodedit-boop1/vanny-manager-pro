"use client";

import Link from "next/link";
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { ArrowLeft, CheckCircle2, Clock3, MessageCircle, ShieldCheck, Smartphone, XCircle } from "lucide-react";
import { ApiErrorText, Button, Logo, Segmented, Spinner } from "@/components/ui";

/**
 * Online payment of the VANNY subscription (SasPay hosted checkout).
 * Built for people not at ease with phones: one screen, big buttons, plain
 * French, three choices at most, and the price always visible.
 */

type Currency = "USD" | "CDF";
type Status = "creating" | "pending" | "paid" | "expired" | "cancelled" | "failed" | "review";

interface Offer {
  plan: "pro" | "duo" | "enterprise";
  label: string;
  tagline: string;
  maxActivities: number | null;
  tooSmall: boolean;
  monthly: Partial<Record<Currency, number>>;
  current: boolean;
}
interface CheckoutView {
  id: string;
  status: Status;
  planLabel: string;
  months: number;
  currency: Currency;
  amountMinor: number;
  createdAt: string;
  paidAt: string | null;
  checkoutUrl: string | null;
}
interface BillingPage {
  enabled: boolean;
  unavailable: null | "not_configured" | "org_sanctioned";
  sandbox: boolean;
  subscription: null | { plan: string; planLabel: string; status: string; periodEnd: string; expired: boolean; trialing: boolean };
  offers: Offer[];
  activityCount: number;
  suggestedPlan: Offer["plan"];
  months: number[];
  checkouts: CheckoutView[];
  supportPhone: string;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function api<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method: body === undefined ? "GET" : "POST",
    cache: "no-store",
    ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  const data = (await res.json().catch(() => ({}))) as T & { message?: string };
  if (!res.ok) throw new HttpError(res.status, data.message || "Une erreur est survenue. Réessayez.");
  return data;
}

function money(minor: number, currency: string): string {
  return currency === "CDF"
    ? `${new Intl.NumberFormat("fr-FR").format(minor)} FC`
    : `${new Intl.NumberFormat("fr-FR", { minimumFractionDigits: minor % 100 ? 2 : 0 }).format(minor / 100)} $`;
}

function day(iso: string): string {
  return new Intl.DateTimeFormat("fr-FR", { day: "numeric", month: "long", year: "numeric" }).format(new Date(iso));
}

function waLink(phone: string): string | null {
  const d = phone.replace(/\D/g, "");
  return d.length >= 8 ? `https://wa.me/${d}` : null;
}

function HelpLink({ phone }: { phone: string }) {
  const wa = phone ? waLink(phone) : null;
  if (!wa) return null;
  return (
    <a
      href={wa}
      target="_blank"
      rel="noreferrer"
      className="inline-flex min-h-11 items-center justify-center gap-2 rounded-control border border-border bg-background px-4 text-sm font-bold"
    >
      <MessageCircle className="size-4 text-success" aria-hidden /> Besoin d’aide ? WhatsApp VANNY
    </a>
  );
}

export default function SubscriptionPage() {
  return (
    <Suspense
      fallback={
        <div className="flex min-h-screen items-center justify-center">
          <Spinner />
        </div>
      }
    >
      <SubscriptionScreen />
    </Suspense>
  );
}

function SubscriptionScreen() {
  const params = useSearchParams();
  const returnedId = params.get("paiement");
  const [page, setPage] = useState<BillingPage>();
  const [loadError, setLoadError] = useState<HttpError>();

  const load = useCallback(async () => {
    try {
      setPage(await api<BillingPage>("/api/billing"));
      setLoadError(undefined);
    } catch (e) {
      setLoadError(e instanceof HttpError ? e : new HttpError(0, "Pas de connexion. Vérifiez internet puis réessayez."));
    }
  }, []);

  useEffect(() => {
    // One-shot fetch on mount (state is set after the await, not synchronously).
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load]);

  return (
    <main className="min-h-screen bg-surface">
      <div className="mx-auto w-full max-w-lg space-y-5 p-4 sm:p-6">
        <header className="flex items-center justify-between gap-3">
          <Logo to="/admin" compact />
          <Link href="/admin" className="inline-flex min-h-11 items-center gap-1.5 text-sm font-bold text-muted-foreground">
            <ArrowLeft className="size-4" aria-hidden /> Retour
          </Link>
        </header>

        <div>
          <h1 className="text-xl font-extrabold tracking-tight">Payer mon abonnement</h1>
          <p className="text-sm text-muted-foreground">Par M-Pesa, Airtel Money, Orange Money ou carte.</p>
        </div>

        {loadError ? (
          <LoadErrorBox error={loadError} onRetry={load} />
        ) : !page ? (
          <div className="flex justify-center py-16">
            <Spinner />
          </div>
        ) : returnedId ? (
          <ResultBox checkoutId={returnedId} supportPhone={page.supportPhone} />
        ) : (
          <PayForm page={page} />
        )}
      </div>
    </main>
  );
}

function LoadErrorBox({ error, onRetry }: { error: HttpError; onRetry: () => void }) {
  if (error.status === 401) {
    return (
      <Box tone="neutral" title="Connectez-vous d’abord">
        <Link href="/auth" className="font-bold text-primary underline">
          Se connecter
        </Link>
      </Box>
    );
  }
  return (
    <Box tone="danger" title={error.status === 403 ? "Accès réservé" : "Impossible d’afficher la page"}>
      <p>{error.message}</p>
      {error.status !== 403 && (
        <Button variant="outline" onClick={onRetry}>
          Réessayer
        </Button>
      )}
    </Box>
  );
}

function Box({ tone, title, icon, children }: { tone: "neutral" | "success" | "danger" | "warning"; title: string; icon?: React.ReactNode; children?: React.ReactNode }) {
  const cls =
    tone === "success"
      ? "border-success/30 bg-success-soft"
      : tone === "danger"
        ? "border-red-200 bg-red-50"
        : tone === "warning"
          ? "border-warning/30 bg-warning-soft"
          : "border-border bg-background";
  return (
    <section className={`space-y-3 rounded-card border p-5 text-sm leading-6 ${cls}`} role={tone === "danger" ? "alert" : "status"}>
      <div className="flex items-center gap-2">
        {icon}
        <h2 className="text-base font-extrabold">{title}</h2>
      </div>
      {children}
    </section>
  );
}

/* ------------------------------------------------------------------ */
/* Choose and pay                                                     */
/* ------------------------------------------------------------------ */

function PayForm({ page }: { page: BillingPage }) {
  const offers = page.offers;
  const [plan, setPlan] = useState<Offer["plan"] | undefined>(() => page.suggestedPlan ?? offers.find((o) => !o.tooSmall)?.plan);
  const offer = offers.find((o) => o.plan === plan);
  const currencies = useMemo(() => (offer ? (["USD", "CDF"] as const).filter((c) => (offer.monthly[c] ?? 0) > 0) : []), [offer]);
  const [currency, setCurrency] = useState<Currency>("USD");
  const [months, setMonths] = useState<number>(1);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const cur: Currency | undefined = currencies.includes(currency as never) ? currency : currencies[0];
  const total = offer && cur ? (offer.monthly[cur] ?? 0) * months : 0;
  const sub = page.subscription;
  const open = page.checkouts.find((c) => c.status === "pending" && c.checkoutUrl);

  async function pay() {
    if (!offer || !cur) return;
    setBusy(true);
    setError(undefined);
    try {
      const r = await api<{ checkoutUrl: string }>("/api/billing/checkout", { plan: offer.plan, months, currency: cur });
      window.location.assign(r.checkoutUrl);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Une erreur est survenue.");
      setBusy(false);
    }
  }

  return (
    <div className="space-y-5">
      {sub && (
        <section className="rounded-card border border-border bg-background p-4 text-sm">
          <p className="text-muted-foreground">Votre abonnement</p>
          <p className="text-base font-extrabold">
            {sub.trialing ? "Essai gratuit" : `Formule ${sub.planLabel}`}
            {" · "}
            {sub.expired ? `expiré le ${day(sub.periodEnd)}` : `jusqu’au ${day(sub.periodEnd)}`}
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            {sub.trialing
              ? "Payez avant la fin de l’essai pour continuer sans interruption. Vos jours gratuits restants sont gardés : le temps payé commence après l’essai."
              : "Le temps payé s’ajoute à la fin de votre abonnement : vous ne perdez aucun jour."}
          </p>
        </section>
      )}

      {page.sandbox && (
        <p className="rounded-control bg-warning-soft px-3 py-2 text-xs font-bold">Mode TEST : aucun argent réel ne sera pris.</p>
      )}

      {!page.enabled ? (
        <Box tone="warning" title={page.unavailable === "org_sanctioned" ? "Paiement en ligne indisponible" : "Bientôt disponible"}>
          <p>
            {page.unavailable === "org_sanctioned"
              ? "Votre compte a été limité par l’équipe VANNY. Contactez-la pour régler."
              : "Le paiement en ligne n’est pas encore activé. Contactez l’équipe VANNY pour payer."}
          </p>
          <HelpLink phone={page.supportPhone} />
        </Box>
      ) : offers.length === 0 ? (
        <Box tone="warning" title="Aucun prix disponible">
          <p>Contactez l’équipe VANNY pour payer votre abonnement.</p>
          <HelpLink phone={page.supportPhone} />
        </Box>
      ) : (
        <>
          {open && (
            <Box tone="neutral" title="Un paiement est déjà commencé" icon={<Clock3 className="size-5 text-info" aria-hidden />}>
              <p>
                {open.planLabel} · {open.months} mois · <b>{money(open.amountMinor, open.currency)}</b>
              </p>
              <div className="flex flex-wrap gap-2">
                <a href={open.checkoutUrl!} className="inline-flex min-h-11 items-center rounded-control bg-primary px-4 text-sm font-bold text-white">
                  Continuer ce paiement
                </a>
                <Link href={`/abonnement?paiement=${open.id}`} className="inline-flex min-h-11 items-center rounded-control border border-border px-4 text-sm font-bold">
                  J’ai déjà payé
                </Link>
              </div>
            </Box>
          )}

          {offers.length > 1 && (
            <fieldset className="space-y-2">
              <legend className="mb-1 text-sm font-bold">1. Choisissez votre formule</legend>
              <p className="text-xs text-muted-foreground">
                Une activité = un métier (boutique, bar, pharmacie…). Vous en avez <b>{page.activityCount || 1}</b>.
              </p>
              {offers.map((o) => {
                const price = o.monthly.USD ?? o.monthly.CDF ?? 0;
                const c: Currency = o.monthly.USD ? "USD" : "CDF";
                const selected = o.plan === plan;
                return (
                  <button
                    key={o.plan}
                    type="button"
                    disabled={o.tooSmall}
                    onClick={() => setPlan(o.plan)}
                    aria-pressed={selected}
                    className={`flex min-h-16 w-full items-center justify-between gap-3 rounded-card border-2 px-4 py-3 text-left disabled:cursor-not-allowed disabled:opacity-50 ${
                      selected ? "border-primary bg-primary-soft" : "border-border bg-background"
                    }`}
                  >
                    <span>
                      <span className="block text-base font-extrabold">
                        {o.label} {o.current && <span className="text-xs font-bold text-primary">(actuelle)</span>}
                      </span>
                      <span className="text-xs text-muted-foreground">
                        {o.tooSmall ? `Vous avez ${page.activityCount} activités : trop petit` : o.tagline}
                      </span>
                    </span>
                    <span className="text-sm font-bold">{money(price, c)} / mois</span>
                  </button>
                );
              })}
            </fieldset>
          )}

          <div className="space-y-2">
            <p className="text-sm font-bold">{offers.length > 1 ? "2." : "1."} Combien de mois ?</p>
            <Segmented
              className="grid-cols-4"
              value={String(months)}
              onChange={(v) => setMonths(Number(v))}
              options={page.months.map((m) => ({ value: String(m), label: `${m} mois` }))}
            />
          </div>

          {currencies.length > 1 && (
            <div className="space-y-2">
              <p className="text-sm font-bold">{offers.length > 1 ? "3." : "2."} Payer en</p>
              <Segmented
                className="grid-cols-2"
                value={cur ?? "USD"}
                onChange={(v) => setCurrency(v)}
                options={[
                  { value: "USD", label: "Dollars ($)" },
                  { value: "CDF", label: "Francs (FC)" },
                ]}
              />
            </div>
          )}

          <section className="space-y-3 rounded-card border border-border bg-background p-5">
            <div className="flex items-baseline justify-between gap-3">
              <span className="text-sm text-muted-foreground">À payer</span>
              <span className="text-2xl font-extrabold tracking-tight">{cur ? money(total, cur) : "—"}</span>
            </div>
            <p className="text-xs text-muted-foreground">
              {offer?.label} · {months} mois. Aucun frais en plus : vous payez exactement ce montant.
            </p>
            <ApiErrorText error={error} />
            <Button className="min-h-14 w-full text-base" loading={busy} disabled={busy || !cur || total <= 0} onClick={pay}>
              <Smartphone className="size-5" aria-hidden /> Payer {cur ? money(total, cur) : ""}
            </Button>
            <p className="flex items-start gap-1.5 text-xs text-muted-foreground">
              <ShieldCheck className="mt-0.5 size-3.5 shrink-0 text-success" aria-hidden />
              Vous allez sur la page sécurisée de notre partenaire SasPay. Choisissez votre opérateur, entrez votre numéro et validez sur votre
              téléphone. Vous revenez ensuite ici automatiquement.
            </p>
          </section>

          <HelpLink phone={page.supportPhone} />
        </>
      )}

      {page.checkouts.some((c) => c.status === "paid") && (
        <section className="space-y-2">
          <h2 className="text-sm font-bold">Derniers paiements en ligne</h2>
          <ul className="divide-y divide-border rounded-card border border-border bg-background text-sm">
            {page.checkouts
              .filter((c) => c.status === "paid")
              .map((c) => (
                <li key={c.id} className="flex items-center justify-between gap-3 px-4 py-3">
                  <span>
                    {day(c.paidAt ?? c.createdAt)} · {c.planLabel} · {c.months} mois
                  </span>
                  <b>{money(c.amountMinor, c.currency)}</b>
                </li>
              ))}
          </ul>
        </section>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Back from SasPay                                                   */
/* ------------------------------------------------------------------ */

const POLL_MS = 4000;
const POLL_MAX_MS = 4 * 60_000;

function ResultBox({ checkoutId, supportPhone }: { checkoutId: string; supportPhone: string }) {
  const [state, setState] = useState<{ checkout: CheckoutView; periodEnd: string | null }>();
  const [error, setError] = useState<HttpError>();
  const [gaveUp, setGaveUp] = useState(false);
  const started = useRef(0);

  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    started.current = Date.now();
    const tick = async () => {
      try {
        const s = await api<{ checkout: CheckoutView; periodEnd: string | null }>(`/api/billing/checkout/${encodeURIComponent(checkoutId)}`);
        if (!alive) return;
        setState(s);
        setError(undefined);
        const open = s.checkout.status === "pending" || s.checkout.status === "creating";
        if (!open) return;
      } catch (e) {
        if (!alive) return;
        const err = e instanceof HttpError ? e : new HttpError(0, "Pas de connexion. Nous réessayons…");
        if (err.status === 404 || err.status === 401 || err.status === 403) return setError(err);
        setError(err); // network: keep trying
      }
      if (Date.now() - started.current > POLL_MAX_MS) return setGaveUp(true);
      timer = setTimeout(() => void tick(), POLL_MS);
    };
    void tick();
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
    };
  }, [checkoutId]);

  const c = state?.checkout;
  const back = (
    <Link href="/admin" className="inline-flex min-h-12 w-full items-center justify-center rounded-control bg-primary px-4 text-base font-bold text-white">
      Retour à VANNY
    </Link>
  );
  const retry = (
    <Link href="/abonnement" className="inline-flex min-h-12 w-full items-center justify-center rounded-control bg-primary px-4 text-base font-bold text-white">
      Réessayer
    </Link>
  );

  if (error && (error.status === 404 || error.status === 401 || error.status === 403)) {
    return (
      <Box tone="danger" title="Paiement introuvable">
        <p>{error.message}</p>
        {retry}
      </Box>
    );
  }
  if (!c) {
    return (
      <Box tone="neutral" title="Vérification du paiement…" icon={<Spinner />}>
        {error && <p className="text-xs text-muted-foreground">{error.message}</p>}
      </Box>
    );
  }
  if (c.status === "paid") {
    return (
      <Box tone="success" title="Paiement reçu. Merci !" icon={<CheckCircle2 className="size-6 text-success" aria-hidden />}>
        <p>
          <b>{money(c.amountMinor, c.currency)}</b> · {c.planLabel} · {c.months} mois.
        </p>
        {state?.periodEnd && (
          <p className="text-base">
            Votre abonnement est actif jusqu’au <b>{day(state.periodEnd)}</b>.
          </p>
        )}
        {back}
      </Box>
    );
  }
  if (c.status === "review") {
    return (
      <Box tone="warning" title="Paiement en vérification" icon={<Clock3 className="size-6 text-warning" aria-hidden />}>
        <p>Nous avons bien reçu un paiement mais il doit être vérifié par l’équipe VANNY. Votre abonnement sera mis à jour rapidement.</p>
        <HelpLink phone={supportPhone} />
        {back}
      </Box>
    );
  }
  if (c.status === "pending" || c.status === "creating") {
    return (
      <Box tone="neutral" title={gaveUp ? "Paiement pas encore confirmé" : "En attente de votre paiement…"} icon={gaveUp ? <Clock3 className="size-6 text-info" aria-hidden /> : <Spinner />}>
        <p>
          {gaveUp
            ? "Si vous avez validé sur votre téléphone, la confirmation peut prendre quelques minutes. Revenez sur cette page plus tard : votre abonnement sera prolongé automatiquement."
            : "Si votre téléphone vous demande un code PIN, validez le paiement. Cette page se met à jour toute seule."}
        </p>
        <p>
          À payer : <b>{money(c.amountMinor, c.currency)}</b>
        </p>
        {c.checkoutUrl && (
          <a href={c.checkoutUrl} className="inline-flex min-h-11 w-full items-center justify-center rounded-control border border-border bg-background px-4 text-sm font-bold">
            Je n’ai pas encore payé : continuer
          </a>
        )}
        {gaveUp && (
          <Button variant="outline" className="w-full" onClick={() => window.location.reload()}>
            Vérifier à nouveau
          </Button>
        )}
        <HelpLink phone={supportPhone} />
      </Box>
    );
  }
  return (
    <Box tone="danger" title={c.status === "expired" ? "Temps écoulé" : "Paiement non effectué"} icon={<XCircle className="size-6 text-red-600" aria-hidden />}>
      <p>
        {c.status === "expired"
          ? "Le paiement n’a pas été fait à temps."
          : c.status === "cancelled"
            ? "Le paiement a été annulé."
            : "Le paiement n’a pas pu être lancé."}{" "}
        Aucun argent n’a été pris pour cet essai.
      </p>
      {retry}
      <HelpLink phone={supportPhone} />
    </Box>
  );
}
