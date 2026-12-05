import type { Metadata, Viewport } from "next";
import Image from "next/image";
import Link from "next/link";
import {
  ArrowRight,
  BadgeCheck,
  Banknote,
  BellRing,
  Boxes,
  Building2,
  Check,
  ChevronDown,
  Landmark,
  MessageCircle,
  Pill,
  Scissors,
  Shirt,
  ShoppingBasket,
  ShoppingCart,
  Smartphone,
  Users,
  Beer,
  WifiOff,
} from "lucide-react";
import { OFFICIAL_EMAIL, OFFICIAL_WHATSAPP, whatsappLink } from "@/lib/contact";
import { resolvePublicAppURL } from "@/auth/base-url";

export const dynamic = "force-static";

export const viewport: Viewport = { themeColor: "#0b0820" };

const YEAR = new Date().getFullYear();

/**
 * Page d'accueil — vitrine SaaS « anti-scroll » : 4 écrans courts.
 *
 * Règles :
 *  - on n'affiche jamais une fonctionnalité qui n'existe pas ;
 *  - pas d'avis ni de note inventés (ni dans la page, ni dans les données
 *    structurées) : à ajouter seulement avec de vrais clients ;
 *  - les textes visibles de la FAQ = ceux du JSON-LD (exigence Google).
 */

const TITLE = "VannyManager Pro — Logiciel de gestion de commerce en RDC : caisse, stock, crédits clients";
const DESCRIPTION =
  "Caisse, stock, crédits clients et relances WhatsApp, coffre-fort et équipes, pour une ou plusieurs boutiques. USD et CDF séparés, fonctionne hors ligne. 15 jours gratuits, puis dès 5 $/mois.";

export const metadata: Metadata = {
  title: { absolute: TITLE },
  description: DESCRIPTION,
  alternates: { canonical: "/" },
  keywords: [
    "logiciel de gestion de commerce RDC",
    "logiciel de caisse Kinshasa",
    "gestion de stock Lubumbashi",
    "application de gestion boutique Congo",
    "ERP CRM multi-succursales",
    "gestion pharmacie RDC",
    "gestion bar restaurant",
    "crédit client relance WhatsApp",
    "USD CDF",
    "M-Pesa Airtel Money Orange Money",
  ],
  openGraph: {
    type: "website",
    locale: "fr_CD",
    url: "/",
    siteName: "VannyManager Pro",
    title: TITLE,
    description: DESCRIPTION,
    images: [{ url: "/brand/og-vannymanager-pro.jpg", width: 1200, height: 630, alt: "VannyManager Pro — ERP, CRM, gestion multi-succursales" }],
  },
  twitter: {
    card: "summary_large_image",
    title: TITLE,
    description: DESCRIPTION,
    images: ["/brand/og-vannymanager-pro.jpg"],
  },
};

const ACTIVITIES = [
  { label: "Boutique", icon: Shirt, tone: "bg-[#6d28d9]" },
  { label: "Bar · Restaurant", icon: Beer, tone: "bg-[#d97706]" },
  { label: "Pharmacie", icon: Pill, tone: "bg-[#15803d]" },
  { label: "Salon", icon: Scissors, tone: "bg-[#be185d]" },
  { label: "Alimentation", icon: ShoppingBasket, tone: "bg-[#1d4ed8]" },
] as const;

const FEATURES = [
  { icon: ShoppingCart, title: "Caisse rapide", text: "Vendez en quelques touches, reçu inclus. Une caisse par vendeur." },
  { icon: Boxes, title: "Stock en temps réel", text: "Alertes de stock bas, lots et dates d’expiration." },
  { icon: MessageCircle, title: "Crédits et relances", text: "Qui vous doit quoi, et relance WhatsApp en un clic." },
  { icon: Landmark, title: "Coffre-fort", text: "Mettez de côté pour le loyer, les factures, l’impôt." },
  { icon: Building2, title: "Multi-succursales", text: "Toutes vos boutiques sur un seul écran." },
  { icon: Users, title: "Équipe et rôles", text: "Chaque employé voit seulement ce qu’il doit voir." },
  { icon: Banknote, title: "USD et CDF", text: "Deux caisses séparées, jamais mélangées." },
  { icon: WifiOff, title: "Hors ligne", text: "Vendez sans réseau, tout se synchronise au retour." },
] as const;

const PLANS = [
  { name: "Solo", price: 5, scope: "1 activité", note: "Pour une boutique qui démarre." },
  { name: "Duo", price: 10, scope: "2 activités", note: "Ex. boutique + bar, ou pharmacie + alimentation.", featured: true },
  { name: "Illimité", price: 25, scope: "Activités illimitées", note: "Pour les groupes et réseaux de succursales." },
] as const;

const FAQ = [
  {
    q: "Qu’est-ce que VannyManager Pro ?",
    a: "Un logiciel de gestion en ligne (ERP et CRM) pour les commerces de la RDC : caisse, stock, crédits clients, coffre-fort, équipes et plusieurs succursales, avec les prix en dollars (USD) et en francs congolais (CDF) gardés séparés.",
  },
  {
    q: "Combien coûte VannyManager Pro ?",
    a: "Les 15 premiers jours sont gratuits, sans carte bancaire. Ensuite : 5 $ par mois pour 1 activité, 10 $ pour 2 activités et 25 $ pour des activités illimitées.",
  },
  {
    q: "Comment payer l’abonnement ?",
    a: "Directement dans l’application, page Abonnement : M-Pesa, Airtel Money, Orange Money ou carte bancaire. L’accès est prolongé automatiquement après le paiement.",
  },
  {
    q: "Est-ce que ça marche sans internet ?",
    a: "Oui. Les ventes faites sans réseau restent enregistrées sur le téléphone et sont envoyées automatiquement dès que la connexion revient.",
  },
  {
    q: "Comment récupérer l’argent des clients qui achètent à crédit ?",
    a: "Chaque crédit a une date d’échéance. Les retards apparaissent en rouge, vous recevez une alerte chaque jour, et le bouton « Relancer sur WhatsApp » ouvre un message poli déjà écrit. Les promesses de paiement et les versements partiels sont notés.",
  },
  {
    q: "Faut-il un ordinateur ?",
    a: "Non. Un téléphone Android, un iPhone, une tablette ou un ordinateur suffit. L’application s’installe sur l’écran d’accueil comme une application normale.",
  },
  {
    q: "Mes données sont-elles protégées ?",
    a: "Oui. Les données de chaque entreprise sont séparées dans la base de données : aucune autre entreprise ne peut les voir. Chaque employé n’accède qu’à sa boutique et à ses droits.",
  },
  {
    q: "Pour quels commerces ?",
    a: "Boutiques (habillement, accessoires), bars et restaurants, pharmacies, salons de coiffure et de beauté, alimentation et épiceries — et plusieurs activités dans la même entreprise.",
  },
] as const;

function siteOrigin(): string {
  try {
    return resolvePublicAppURL().replace(/\/$/, "");
  } catch {
    return "https://www.vannymanagerpro.space";
  }
}

function JsonLd() {
  const origin = siteOrigin();
  const data = {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "Organization",
        "@id": `${origin}/#organization`,
        name: "VannyManager Pro",
        url: origin,
        logo: `${origin}/brand/vanny-mark.webp`,
        email: OFFICIAL_EMAIL,
        telephone: OFFICIAL_WHATSAPP.replace(/\s/g, ""),
        areaServed: { "@type": "Country", name: "République démocratique du Congo" },
        contactPoint: [{ "@type": "ContactPoint", contactType: "customer support", telephone: OFFICIAL_WHATSAPP.replace(/\s/g, ""), email: OFFICIAL_EMAIL, availableLanguage: ["fr"] }],
      },
      {
        "@type": "WebSite",
        "@id": `${origin}/#website`,
        url: origin,
        name: "VannyManager Pro",
        inLanguage: "fr",
        publisher: { "@id": `${origin}/#organization` },
      },
      {
        "@type": "SoftwareApplication",
        "@id": `${origin}/#app`,
        name: "VannyManager Pro",
        applicationCategory: "BusinessApplication",
        applicationSubCategory: "Logiciel de caisse et de gestion de stock (ERP, CRM)",
        operatingSystem: "Web, Android, iOS",
        url: origin,
        image: `${origin}/brand/og-vannymanager-pro.jpg`,
        description: DESCRIPTION,
        inLanguage: "fr",
        publisher: { "@id": `${origin}/#organization` },
        featureList: FEATURES.map((f) => `${f.title} : ${f.text}`),
        offers: {
          "@type": "AggregateOffer",
          priceCurrency: "USD",
          lowPrice: "5",
          highPrice: "25",
          offerCount: PLANS.length,
          offers: PLANS.map((p) => ({ "@type": "Offer", name: p.name, price: String(p.price), priceCurrency: "USD", description: `${p.scope} — par mois, après 15 jours d’essai gratuit` })),
        },
      },
      {
        "@type": "FAQPage",
        "@id": `${origin}/#faq`,
        mainEntity: FAQ.map((f) => ({ "@type": "Question", name: f.q, acceptedAnswer: { "@type": "Answer", text: f.a } })),
      },
    ],
  };
  return <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(data).replace(/</g, "\\u003c") }} />;
}

function Brand({ small = false }: { small?: boolean }) {
  return (
    <span className="flex items-center gap-2.5">
      <Image src="/brand/vanny-mark.webp" alt="" width={small ? 32 : 40} height={small ? 32 : 40} className="rounded-xl" />
      <span className={`font-extrabold tracking-tight text-white ${small ? "text-sm" : "text-base sm:text-lg"}`}>
        VANNYMANAGER{" "}
        <span className="rounded-md bg-gradient-to-b from-[#ffd34d] to-[#f0a500] px-1.5 py-px italic text-[#1a1033]">PRO</span>
      </span>
    </span>
  );
}

const ctaPrimary =
  "group inline-flex min-h-12 items-center justify-center gap-2 rounded-xl bg-gradient-to-b from-[#ffd34d] to-[#f0a500] px-6 text-sm font-extrabold text-[#1a1033] shadow-[0_10px_30px_-10px_rgba(240,165,0,0.7)] transition-transform hover:-translate-y-0.5";

export default function HomePage() {
  const wa = whatsappLink(OFFICIAL_WHATSAPP, "Bonjour VannyManager Pro, j’ai une question.") ?? "#";
  return (
    <div className="min-h-screen bg-[#0b0820] text-white">
      <JsonLd />
      {/* Navigation */}
      <header className="sticky top-0 z-40 border-b border-white/10 bg-[#0b0820]/85 backdrop-blur">
        <div className="mx-auto flex h-16 max-w-6xl items-center justify-between gap-3 px-4 sm:px-6">
          <Link href="/" aria-label="VannyManager Pro — accueil"><Brand /></Link>
          <nav className="flex items-center gap-1 text-sm font-semibold" aria-label="Navigation principale">
            <a href="#fonctionnalites" className="hidden min-h-10 items-center rounded-lg px-3 text-white/80 hover:text-white md:inline-flex">Fonctionnalités</a>
            <a href="#tarifs" className="hidden min-h-10 items-center rounded-lg px-3 text-white/80 hover:text-white md:inline-flex">Tarifs</a>
            <a href="#faq" className="hidden min-h-10 items-center rounded-lg px-3 text-white/80 hover:text-white md:inline-flex">Questions</a>
            <Link href="/auth" className="inline-flex min-h-10 items-center rounded-lg px-3 text-white/90 hover:text-white">Se connecter</Link>
            <Link href="/auth" className="hidden min-h-10 items-center rounded-lg bg-white/10 px-4 text-white ring-1 ring-white/20 hover:bg-white/15 sm:inline-flex">Essai gratuit</Link>
          </nav>
        </div>
      </header>

      <main>
        {/* 1 — HERO : tout l’essentiel au-dessus de la ligne de flottaison */}
        <section className="relative overflow-hidden">
          <div aria-hidden className="pointer-events-none absolute inset-0 bg-[radial-gradient(60%_60%_at_15%_10%,rgba(124,58,237,0.45),transparent_60%),radial-gradient(40%_50%_at_90%_80%,rgba(240,165,0,0.18),transparent_70%)]" />
          <div className="relative mx-auto grid max-w-6xl items-center gap-8 px-4 py-10 sm:px-6 md:grid-cols-[1.1fr_1fr] md:py-12">
            <div>
              <p className="inline-flex items-center gap-2 rounded-full border border-white/15 bg-white/5 px-3 py-1 text-[0.7rem] font-bold tracking-[0.14em] text-white/80">
                ERP <span className="size-1 rounded-full bg-[#a78bfa]" /> CRM <span className="size-1 rounded-full bg-[#a78bfa]" /> GESTION MULTI-SUCCURSALES
              </p>
              <h1 className="mt-4 text-[2rem] font-extrabold leading-[1.08] tracking-tight sm:text-5xl">
                Votre commerce, sous contrôle,{" "}
                <span className="bg-gradient-to-r from-[#ffd34d] to-[#f0a500] bg-clip-text text-transparent">depuis votre téléphone.</span>
              </h1>
              <p className="mt-4 max-w-xl text-base leading-7 text-white/75">
                Caisse, stock, crédits clients, coffre-fort et équipes — pour une ou plusieurs boutiques en RDC.
                Dollars et francs congolais toujours séparés. Même sans réseau.
              </p>
              <div className="mt-6 flex flex-col gap-3 sm:flex-row">
                <Link href="/auth" className={ctaPrimary}>
                  Essayer gratuitement 15 jours
                  <ArrowRight className="size-4 transition-transform group-hover:translate-x-1" aria-hidden />
                </Link>
                <a href={wa} target="_blank" rel="noopener noreferrer" className="inline-flex min-h-12 items-center justify-center gap-2 rounded-xl border border-white/20 bg-white/5 px-6 text-sm font-bold text-white hover:bg-white/10">
                  <MessageCircle className="size-4 text-[#25d366]" aria-hidden /> Parler sur WhatsApp
                </a>
              </div>
              <ul className="mt-5 flex flex-wrap gap-x-4 gap-y-1.5 text-xs font-medium text-white/70">
                {["Sans carte bancaire", "Puis dès 5 $/mois", "M-Pesa · Airtel Money · Orange Money"].map((t) => (
                  <li key={t} className="flex items-center gap-1.5"><Check className="size-3.5 text-[#ffd34d]" aria-hidden />{t}</li>
                ))}
              </ul>
              <ul className="mt-6 flex flex-wrap gap-2" aria-label="Activités prises en charge">
                {ACTIVITIES.map((a) => (
                  <li key={a.label} className="flex items-center gap-2 rounded-xl border border-white/10 bg-white/5 py-1.5 pl-1.5 pr-3 text-xs font-semibold">
                    <span className={`flex size-7 items-center justify-center rounded-lg ${a.tone}`}><a.icon className="size-4" aria-hidden /></span>
                    {a.label}
                  </li>
                ))}
              </ul>
            </div>

            {/* Photos : une seule sur mobile (moins de défilement), trois en éventail sur grand écran */}
            <div className="relative mx-auto h-[300px] w-full max-w-md sm:h-[420px] md:h-[520px]">
              <figure className="absolute left-0 top-10 hidden h-[78%] w-[46%] -rotate-6 overflow-hidden rounded-3xl border border-white/15 shadow-2xl md:block">
                <Image src="/brand/caissiere-point-de-vente.webp" alt="Caissière encaissant une vente sur la tablette VannyManager Pro, reçu imprimé" fill sizes="(min-width: 768px) 220px, 0px" className="object-cover" />
              </figure>
              <figure className="absolute right-0 top-10 hidden h-[78%] w-[46%] rotate-6 overflow-hidden rounded-3xl border border-white/15 shadow-2xl md:block">
                <Image src="/brand/gerante-multi-succursales.webp" alt="Gérante consultant les ventes de toutes ses succursales sur une tablette" fill sizes="(min-width: 768px) 220px, 0px" className="object-cover" />
              </figure>
              <figure className="absolute inset-x-[12%] top-0 h-full overflow-hidden rounded-3xl border border-[#a78bfa]/40 shadow-[0_30px_80px_-20px_rgba(124,58,237,0.6)] md:inset-x-[22%]">
                <Image src="/brand/commercant-tableau-de-bord.webp" alt="Commerçant montrant le tableau de bord VannyManager Pro sur son téléphone : ventes du jour, stock, créances clients" fill priority sizes="(min-width: 768px) 260px, 80vw" className="object-cover object-[50%_25%]" />
              </figure>
            </div>
          </div>
        </section>

        {/* 2 — FONCTIONNALITÉS : une grille compacte, lisible d’un coup d’œil */}
        <section id="fonctionnalites" className="scroll-mt-16 border-t border-white/10 bg-[#120c2e]">
          <div className="mx-auto max-w-6xl px-4 py-12 sm:px-6">
            <div className="flex flex-col justify-between gap-2 md:flex-row md:items-end">
              <h2 className="text-2xl font-extrabold tracking-tight sm:text-3xl">Tout votre commerce dans une seule application</h2>
              <p className="text-sm text-white/65">Prêt en 2 minutes · Aucune installation compliquée</p>
            </div>
            <ul className="mt-7 grid grid-cols-2 gap-3 lg:grid-cols-4">
              {FEATURES.map((f) => (
                <li key={f.title} className="rounded-2xl border border-white/10 bg-white/[0.04] p-4 transition-colors hover:border-[#a78bfa]/50">
                  <span className="flex size-10 items-center justify-center rounded-xl bg-gradient-to-br from-[#7c3aed] to-[#5b21b6]"><f.icon className="size-5" aria-hidden /></span>
                  <h3 className="mt-3 text-sm font-bold sm:text-base">{f.title}</h3>
                  <p className="mt-1 text-xs leading-5 text-white/65 sm:text-sm">{f.text}</p>
                </li>
              ))}
            </ul>
            <ol className="mt-6 grid gap-3 rounded-2xl border border-white/10 bg-white/[0.03] p-4 text-sm sm:grid-cols-3">
              {[
                ["Créez votre compte", "Avec votre e-mail ou votre numéro de téléphone."],
                ["Ajoutez vos produits", "Avec leurs prix en USD et/ou en CDF."],
                ["Vendez", "Invitez vos vendeurs : chacun sa caisse, sa boutique."],
              ].map(([t, d], i) => (
                <li key={t} className="flex items-start gap-3">
                  <span className="flex size-7 shrink-0 items-center justify-center rounded-full bg-[#ffd34d] text-xs font-extrabold text-[#1a1033]">{i + 1}</span>
                  <span><b className="block">{t}</b><span className="text-white/65">{d}</span></span>
                </li>
              ))}
            </ol>
          </div>
        </section>

        {/* 3 — TARIFS */}
        <section id="tarifs" className="scroll-mt-16 border-t border-white/10">
          <div className="mx-auto max-w-6xl px-4 py-12 sm:px-6">
            <div className="flex flex-col justify-between gap-2 md:flex-row md:items-end">
              <h2 className="text-2xl font-extrabold tracking-tight sm:text-3xl">Des prix simples. 15 jours gratuits.</h2>
              <p className="flex flex-wrap items-center gap-1.5 text-sm text-white/65"><Smartphone className="size-4" aria-hidden /> Payez par M-Pesa, Airtel Money, Orange Money ou carte</p>
            </div>
            <ul className="mt-7 grid gap-3 md:grid-cols-3">
              {PLANS.map((p) => (
                <li key={p.name} className={`relative rounded-2xl border p-5 ${"featured" in p ? "border-[#ffd34d]/60 bg-gradient-to-b from-[#2a1760] to-[#160f38]" : "border-white/10 bg-white/[0.04]"}`}>
                  {"featured" in p ? <span className="absolute -top-3 left-5 rounded-full bg-[#ffd34d] px-2.5 py-0.5 text-[0.7rem] font-extrabold text-[#1a1033]">Recommandé</span> : null}
                  <div className="flex items-baseline justify-between gap-2">
                    <h3 className="text-lg font-extrabold">{p.name}</h3>
                    <p><span className="text-3xl font-extrabold">{p.price} $</span><span className="text-sm text-white/60"> /mois</span></p>
                  </div>
                  <p className="mt-1 flex items-center gap-1.5 text-sm font-semibold text-[#ffd34d]"><BadgeCheck className="size-4" aria-hidden />{p.scope}</p>
                  <p className="mt-1 text-sm text-white/65">{p.note}</p>
                </li>
              ))}
            </ul>
            <div className="mt-5 flex flex-col items-start justify-between gap-3 sm:flex-row sm:items-center">
              <p className="text-xs text-white/60">Toutes les fonctionnalités dans chaque formule ; seul le nombre d’utilisateurs change. Sans engagement.</p>
              <Link href="/tarifs" className="inline-flex items-center gap-1 text-sm font-bold text-[#ffd34d] hover:underline">Détail des formules <ArrowRight className="size-4" aria-hidden /></Link>
            </div>
          </div>
        </section>

        {/* 4 — FAQ + appel final (questions repliées : pas de défilement inutile) */}
        <section id="faq" className="scroll-mt-16 border-t border-white/10 bg-[#120c2e]">
          <div className="mx-auto grid max-w-6xl gap-8 px-4 py-12 sm:px-6 lg:grid-cols-[1.4fr_1fr]">
            <div>
              <h2 className="text-2xl font-extrabold tracking-tight sm:text-3xl">Questions fréquentes</h2>
              <div className="mt-5 divide-y divide-white/10 rounded-2xl border border-white/10 bg-white/[0.03]">
                {FAQ.map((f) => (
                  <details key={f.q} className="group px-4">
                    <summary className="flex min-h-12 cursor-pointer list-none items-center justify-between gap-3 py-3 text-sm font-semibold sm:text-base [&::-webkit-details-marker]:hidden">
                      <h3>{f.q}</h3>
                      <ChevronDown className="size-4 shrink-0 text-white/60 transition-transform group-open:rotate-180" aria-hidden />
                    </summary>
                    <p className="pb-4 text-sm leading-6 text-white/70">{f.a}</p>
                  </details>
                ))}
              </div>
            </div>
            <aside className="flex flex-col justify-center rounded-3xl border border-[#a78bfa]/30 bg-gradient-to-br from-[#3b1d8f] via-[#1f1350] to-[#120c2e] p-6 sm:p-8">
              <BellRing className="size-8 text-[#ffd34d]" aria-hidden />
              <p className="mt-4 text-2xl font-extrabold leading-tight">Commencez aujourd’hui, payez seulement si ça vous plaît.</p>
              <p className="mt-2 text-sm text-white/70">15 jours d’essai complet. Une question ? Nous répondons sur WhatsApp.</p>
              <Link href="/auth" className={`${ctaPrimary} mt-6`}>Créer mon compte gratuit <ArrowRight className="size-4" aria-hidden /></Link>
              <a href={wa} target="_blank" rel="noopener noreferrer" className="mt-3 text-center text-sm font-semibold text-white/80 hover:text-white">WhatsApp {OFFICIAL_WHATSAPP}</a>
            </aside>
          </div>
        </section>
      </main>

      <footer className="border-t border-white/10">
        <div className="mx-auto flex max-w-6xl flex-col items-center justify-between gap-3 px-4 py-6 text-xs text-white/60 sm:flex-row sm:px-6">
          <Brand small />
          <p>© {YEAR} VannyManager Pro · Fait pour les commerçants de la RDC</p>
          <nav className="flex flex-wrap justify-center gap-4" aria-label="Liens légaux">
            <Link href="/tarifs" className="hover:text-white">Tarifs</Link>
            <a href={`mailto:${OFFICIAL_EMAIL}`} className="hover:text-white">{OFFICIAL_EMAIL}</a>
            <Link href="/conditions" className="hover:text-white">Conditions</Link>
            <Link href="/confidentialite" className="hover:text-white">Confidentialité</Link>
          </nav>
        </div>
      </footer>
    </div>
  );
}
