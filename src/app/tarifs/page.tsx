import type { Metadata } from "next";
import Link from "next/link";
import { ArrowRight, Check, Mail, MessageCircle, Smartphone } from "lucide-react";
import { Logo } from "@/components/ui";
import { OFFICIAL_EMAIL, contactEmail, whatsappLink } from "@/lib/contact";
import { PAID_PLAN_CODES, PLATFORM_PLANS } from "@/server/plans";
import { defaultCrmSettings, readCrmSettings, type CrmSettings } from "@/server/platform-settings";

/**
 * Page Tarifs (B5 — launch audit). Public, no account needed.
 * Prices come from the console settings (Réglages), so the page always shows
 * what the payment page will charge. Falls back to the code defaults when the
 * database cannot be read.
 */
export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Tarifs",
  description: "15 jours d’essai gratuit, puis 5 $ par mois pour une activité, 10 $ pour deux, 25 $ sans limite. Paiement par M-Pesa, Airtel Money, Orange Money.",
};

const INCLUDED = [
  "Caisse et ventes, en USD et en FC séparés",
  "Stock, alertes et transferts entre succursales",
  "Équipe : chaque personne avec ses droits",
  "Rapports et export Excel de vos ventes et de votre stock",
  "Discussion d’équipe et notifications",
];

const PLAN_TEXT: Record<(typeof PAID_PLAN_CODES)[number], string> = {
  pro: "Pour une boutique, un bar, une pharmacie, un salon…",
  duo: "Pour deux métiers, par exemple une boutique et un bar.",
  enterprise: "Pour les groupes : autant d’activités que vous voulez.",
};

function usd(minor: number): string {
  return `${new Intl.NumberFormat("fr-FR", { minimumFractionDigits: minor % 100 ? 2 : 0 }).format(minor / 100)} $`;
}
function fc(minor: number): string {
  return `${new Intl.NumberFormat("fr-FR").format(minor)} FC`;
}

async function settingsOrDefaults(): Promise<CrmSettings> {
  try {
    return (await readCrmSettings()).settings;
  } catch {
    return defaultCrmSettings();
  }
}

export default async function PricingPage() {
  const s = await settingsOrDefaults();
  const wa = whatsappLink(s.supportPhone, "Bonjour VANNY, j’ai une question sur les tarifs.");
  const email = contactEmail() || OFFICIAL_EMAIL;

  return (
    <div className="min-h-screen bg-background">
      <header className="sticky top-0 z-40 border-b border-border bg-background/85 backdrop-blur">
        <div className="mx-auto flex h-16 max-w-5xl items-center justify-between gap-4 px-4 sm:px-6">
          <Logo />
          <Link
            href="/auth"
            className="inline-flex min-h-11 items-center gap-1.5 rounded-control bg-primary px-4 text-sm font-semibold text-white shadow-card hover:bg-primary-hover"
          >
            Essai gratuit <ArrowRight className="size-4" aria-hidden />
          </Link>
        </div>
      </header>

      <main className="mx-auto max-w-5xl space-y-12 px-4 py-10 sm:px-6 md:py-14">
        <section className="text-center">
          <h1 className="font-display text-3xl font-extrabold tracking-tight sm:text-4xl">Des prix simples</h1>
          <p className="mx-auto mt-3 max-w-xl text-base leading-7 text-muted-foreground">
            <b className="text-foreground">{s.trialDays} jours gratuits</b> pour tout essayer, sans rien payer à l’avance. Ensuite, vous payez
            selon le nombre d’<b className="text-foreground">activités</b> de votre entreprise.
          </p>
        </section>

        <section className="grid gap-4 md:grid-cols-3" aria-label="Formules">
          {PAID_PLAN_CODES.map((code) => {
            const def = PLATFORM_PLANS[code]!;
            const p = s.plans[code];
            return (
              <article key={code} className="flex flex-col rounded-card border-2 border-border bg-surface-raised p-6 shadow-card">
                <h2 className="text-lg font-extrabold">{def.label}</h2>
                <p className="text-sm font-bold text-primary">{def.tagline}</p>
                <p className="mt-4">
                  <span className="text-4xl font-extrabold tracking-tight">{usd(p.amountMinor)}</span>
                  <span className="text-sm text-muted-foreground"> / mois</span>
                </p>
                {p.amountCdfMinor > 0 && <p className="text-sm text-muted-foreground">ou {fc(p.amountCdfMinor)} / mois</p>}
                <p className="mt-3 flex-1 text-sm leading-6 text-muted-foreground">{PLAN_TEXT[code]}</p>
                <Link
                  href="/auth"
                  className="mt-5 inline-flex min-h-12 items-center justify-center rounded-control bg-primary px-4 text-sm font-bold text-white hover:bg-primary-hover"
                >
                  Commencer l’essai gratuit
                </Link>
              </article>
            );
          })}
        </section>

        <section className="grid gap-6 md:grid-cols-2">
          <div className="rounded-card border border-border bg-surface p-6">
            <h2 className="font-bold">Inclus dans toutes les formules</h2>
            <ul className="mt-3 space-y-2">
              {INCLUDED.map((t) => (
                <li key={t} className="flex items-start gap-2 text-sm leading-6">
                  <Check className="mt-1 size-4 shrink-0 text-success" aria-hidden /> {t}
                </li>
              ))}
            </ul>
          </div>
          <div className="rounded-card border border-border bg-surface p-6">
            <h2 className="flex items-center gap-2 font-bold">
              <Smartphone className="size-5 text-primary" aria-hidden /> Comment payer ?
            </h2>
            <p className="mt-3 text-sm leading-6">
              Directement dans l’application, par <b>M-Pesa</b>, <b>Airtel Money</b>, <b>Orange Money</b> ou carte. Vous choisissez 1, 3, 6 ou
              12 mois, en dollars ou en francs. <b>Aucun frais en plus</b> : vous payez le prix affiché.
            </p>
            <p className="mt-2 text-sm leading-6 text-muted-foreground">Sans engagement : vous arrêtez quand vous voulez.</p>
          </div>
        </section>

        <section className="space-y-3">
          <h2 className="text-xl font-extrabold tracking-tight">Questions fréquentes</h2>
          <Faq q="Qu’est-ce qu’une activité ?">
            Un métier : boutique, bar, restaurant, pharmacie, salon… Une activité peut avoir plusieurs succursales (par exemple deux boutiques
            dans deux quartiers). Exemple : une boutique et un bar = 2 activités = formule Duo.
          </Faq>
          <Faq q={`Que se passe-t-il après les ${s.trialDays} jours ?`}>
            Vous choisissez votre formule et vous payez dans l’application. Sans paiement, vous avez encore {s.graceDays} jours. Ensuite,
            VANNY passe en <b>lecture seule</b> : vous voyez et exportez toujours vos données, mais vous ne pouvez plus vendre. Rien n’est
            effacé : tout revient dès le paiement.
          </Faq>
          <Faq q="Si je paie pendant l’essai, je perds mes jours gratuits ?">
            Non. Les jours gratuits qui restent sont gardés : le mois payé commence à la fin de l’essai.
          </Faq>
          <Faq q="Puis-je changer de formule ?">
            Oui, à tout moment, au moment de payer. Si vous ajoutez une activité, l’application vous propose la bonne formule.
          </Faq>
          <Faq q="Mes données sont-elles en sécurité ?">
            Oui. Les données de chaque entreprise sont séparées : aucune autre entreprise ne peut les voir.
          </Faq>
        </section>

        <section className="rounded-card border border-border bg-gradient-to-br from-primary-faint via-background to-primary-soft/70 p-6 text-center sm:p-10">
          <h2 className="text-xl font-extrabold tracking-tight">Une question ? Parlez-nous.</h2>
          <div className="mt-5 flex flex-col items-center justify-center gap-3 sm:flex-row">
            {wa && (
              <a href={wa} target="_blank" rel="noreferrer" className="inline-flex min-h-12 items-center gap-2 rounded-control bg-success px-5 text-sm font-bold text-white">
                <MessageCircle className="size-5" aria-hidden /> WhatsApp {s.supportPhone}
              </a>
            )}
            <a href={`mailto:${email}`} className="inline-flex min-h-12 items-center gap-2 rounded-control border border-border bg-background px-5 text-sm font-bold">
              <Mail className="size-5" aria-hidden /> {email}
            </a>
          </div>
        </section>
      </main>

      <footer className="border-t border-border bg-surface">
        <nav className="mx-auto flex max-w-5xl flex-wrap items-center justify-center gap-4 px-4 py-6 text-xs text-muted-foreground">
          <Link href="/" className="underline">Accueil</Link>
          <Link href="/conditions" className="underline">Conditions d’utilisation</Link>
          <Link href="/confidentialite" className="underline">Confidentialité</Link>
        </nav>
      </footer>
    </div>
  );
}

function Faq({ q, children }: { q: string; children: React.ReactNode }) {
  return (
    <details className="group rounded-card border border-border bg-surface-raised p-4">
      <summary className="cursor-pointer list-none text-sm font-bold">
        <span className="mr-2 inline-block text-primary transition-transform group-open:rotate-90">›</span>
        {q}
      </summary>
      <p className="mt-2 text-sm leading-6 text-muted-foreground">{children}</p>
    </details>
  );
}
