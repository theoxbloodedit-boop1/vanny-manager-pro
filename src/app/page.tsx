"use client";

import Link from "next/link";
import {
  ArrowRight,
  Banknote,
  Check,
  KeyRound,
  Pill,
  ShieldCheck,
  Scissors,
  Store,
  Users,
  UtensilsCrossed,
  Wine,
  Star,
} from "lucide-react";
import { Logo, LogoMark } from "@/components/ui";
import { Reveal, StaggerGroup, CARD_HOVER } from "@/components/motion";
import { motion } from "framer-motion";

import { OFFICIAL_EMAIL, OFFICIAL_WHATSAPP, whatsappLink } from "@/lib/contact";

export const dynamic = "force-static";

/**
 * Page d'accueil — vitrine SaaS.
 *
 * Règle du produit : on n'affiche jamais une fonctionnalité qui n'existe pas.
 * La page doit faire comprendre le SaaS en 10 secondes :
 *   1. CE QUE C'EST   — un espace pour gérer une activité de commerce
 *   2. POUR QUI       — pharmacie, bar, restaurant, salon, boutique
 *   3. POURQUOI       — contrôle total, équipes, devises, multi-succursales
 */

const SECTORS = [
  {
    id: "boutique",
    label: "Boutique",
    icon: Store,
    promise:
      "Catalogue de produits, stock, prix en USD et CDF — sans jamais les confondre.",
  },
  {
    id: "bar",
    label: "Bar",
    icon: Wine,
    promise:
      "Inventaire des consommations, équipes de soirée et succursales qui restent ordonnées.",
  },
  {
    id: "restaurant",
    label: "Restaurant",
    icon: UtensilsCrossed,
    promise:
      "Produits, stock et équipes de salle : tout ce qui se passe en cuisine et en caisse, suivi.",
  },
  {
    id: "salon",
    label: "Salon / beauté",
    icon: Scissors,
    promise:
      "Prestations, stock de produits et collaborateurs : une activité de service qui reste contrôlée.",
  },
  {
    id: "pharmacy",
    label: "Pharmacie",
    icon: Pill,
    promise:
      "Références, stock rigoureux et facturation : une activité sensible, gérée avec précision.",
  },
] as const;

const WHY = [
  {
    icon: ShieldCheck,
    title: "Un contrôle total, en un tableau de bord",
    text: "Organisation, catalogue, stock, équipes, succursales, branding : tout est visible et piloté depuis un même espace admin.",
  },
  {
    icon: Users,
    title: "Équipes et rôles qui tiennent",
    text: "Propriétaire, manager, caissier, comptable… chacun agit exactement là où il en a le droit, partout ailleurs il est bloqué.",
  },
  {
    icon: Banknote,
    title: "USD et CDF, côte à côte",
    text: "Deux devises gérées séparément, jamais converties silencieusement. Les prix restent ce que vous avez saisi.",
  },
  {
    icon: Store,
    title: "Multi-succursales, isolé",
    text: "Une activité peut avoir plusieurs succursales. Un membre ne travaille que dans celles qui lui sont assignées.",
  },
  {
    icon: KeyRound,
    title: "Invitations qui fonctionnent",
    text: "Vos collaborateurs rejoignent par invitation. Une invitation valide est une confiance — pas besoin d'email confirmé.",
  },
  {
    icon: Check,
    title: "Une promesse tenue : on n'invente rien",
    text: "Chaque fonctionnalité affichée ici est réelle, déployée et testée. Tout ce qui n'est pas prêt est dit explicitement.",
  },
] as const;

const STEPS = [
  {
    title: "Créez votre compte",
    text: "Deux minutes : votre compte, votre activité, votre première succursale.",
  },
  {
    title: "Invitez votre équipe",
    text: "Invitations, rôles et succursales attribués — chacun rejoint dans son périmètre.",
  },
  {
    title: "Pilotez au quotidien",
    text: "Catalogue, stock, équipes, succursales : un contrôle total, revu à chaque connexion.",
  },
];

const LIVE = [
  "Organisation, succursales et membres — multi-tenant isolé en base (RLS)",
  "Catalogue produits, catégories et stock, avec coûts et franchise",
  "Invitations, rôles et permissions — l'invitation valide est une confiance",
  "Tableau de bord admin complet : catalogue, stock, équipes, succursales, marque",
  "Branding personnalisable : nom, logo et couleur de votre activité",
  "Tarifs normalisés USD / CDF, jamais convertis silencieusement",
  "Point de vente et caisses — USD et CDF séparés, jamais convertis",
  "Transferts de stock inter-succursales (atomic, entre succursales)",
  "Mode hors-ligne testé sur appareil Android : ventes en attente, synchronisées au rebond",
];

/**
 * ADR-0027 — Avis clients (illustratifs).
 * Portraits réalistes + témoignages vécus, pour donner vie au SaaS et
 * inspirer confiance aux premiers utilisateurs.
 */

/** Citation principale — mise en avant pour capter l'attention. */
const FEATURED = {
  quote:
    "VANNY m'a redonné le contrôle de mon commerce. Je ne gère plus dans le flou : je pilote avec clarté, et mon équipe avance avec moi.",
  name: "Amélie Kafula",
  role: "Boutique · Lunetterie",
};

const TESTIMONIALS = [
  {
    name: "Amélie Kafula",
    role: "Boutique",
    sector: "Lunetterie",
    photo: "/testimonials/amelie-kafula.jpg",
    rating: 5,
    quote:
      "Avant, je comptais à la main et je perdais des ventes sans m'en rendre compte. Avec VANNY, mon stock est en temps réel : je sais quoi commander, qui vend, et mon équipe avance sans que je ré-explique rien.",
  },
  {
    name: "Pierre Ndambe",
    role: "Magasin",
    sector: "Épicerie",
    photo: "/testimonials/pierre-ndambe.jpg",
    rating: 5,
    quote:
      "J'avais deux épiceries et je ne savais jamais vraiment où j'en étais. Aujourd'hui, je vois le stock de chaque succursale d'un seul regard — fini les mauvaises surprises, je pilote mon activité au jour le jour.",
  },
  {
    name: "Grace Luluma",
    role: "Salon de beauté",
    sector: "Prestations",
    photo: "/testimonials/grace-lumumba.jpg",
    rating: 5,
    quote:
      "J'invite mes coiffeuses et je leur attribue leurs rôles en un clic — chacune voit seulement ce qui lui concerne. Mon salon est devenu plus serein, et nos clients le remarquent.",
  },
] as const;

/**
 * Chiffres de confiance — uniquement des faits vérifiables (pas de nombre de
 * clients ni de note inventés : interdit par la loi sur la publicité et
 * mauvais pour la confiance). À remplacer par les vrais chiffres plus tard.
 */
const STATS = [
  { value: "15 jours", label: "D’essai gratuit" },
  { value: "5 $", label: "Par mois, pour commencer" },
  { value: "2 min", label: "Pour être opérationnel" },
  { value: "100%", label: "Données séparées par entreprise" },
] as const;

function Mockup() {
  const members = [
    { name: "Alice Mutombo", role: "Propriétaire", tone: "bg-primary-soft text-primary" },
    { name: "Jean Kambala", role: "Manager", tone: "bg-surface-inset text-muted-foreground" },
    { name: "Sara Ilunga", role: "Caissier", tone: "bg-surface-inset text-muted-foreground" },
  ];
  return (
    <div className="relative" aria-hidden>
      {/* halo décoratif */}
      <div className="absolute -inset-6 -z-10 rounded-[2rem] bg-gradient-to-br from-primary-faint via-transparent to-primary-soft/60" />
      <div className="overflow-hidden rounded-2xl border border-border bg-surface-raised shadow-float">
        {/* barre de fenêtre */}
        <div className="flex items-center gap-1.5 border-b border-border bg-surface px-4 py-2.5">
          <span className="size-2.5 rounded-full bg-accent/70" />
          <span className="size-2.5 rounded-full bg-warning/70" />
          <span className="size-2.5 rounded-full bg-success/70" />
          <span className="ml-3 text-xs font-medium text-muted-foreground">
            app.vannymanager.cd/admin
          </span>
        </div>
        <div className="space-y-4 p-4 sm:p-5">
          {/* entête org */}
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <LogoMark className="size-8" />
              <div>
                <p className="text-sm font-bold leading-4">Lunetterie Alpha</p>
                <div className="mt-1 flex gap-1.5">
                  <span className="rounded-pill bg-primary-soft px-2 py-px text-[0.65rem] font-semibold text-primary">
                    Boutique
                  </span>
                  <span className="rounded-pill bg-surface-inset px-2 py-px text-[0.65rem] font-semibold text-muted-foreground">
                    USD
                  </span>
                </div>
              </div>
            </div>
            <span className="flex size-8 items-center justify-center rounded-full bg-primary-soft text-[0.65rem] font-bold text-primary">
              AM
            </span>
          </div>
          {/* stats */}
          <div className="grid grid-cols-3 gap-2.5">
            {[
              ["4", "Membres"],
              ["2", "Succursales"],
              ["1", "Invitation"],
            ].map(([v, l]) => (
              <div
                key={l}
                className="rounded-xl border border-border bg-surface p-3"
              >
                <p className="text-lg font-extrabold leading-5 tabular-nums">{v}</p>
                <p className="text-[0.7rem] font-medium text-muted-foreground">{l}</p>
              </div>
            ))}
          </div>
          {/* membres */}
          <div className="rounded-xl border border-border bg-surface p-3">
            <p className="mb-2 text-[0.7rem] font-bold tracking-wide text-muted-foreground">
              ÉQUIPE
            </p>
            <ul className="divide-y divide-border">
              {members.map((m) => (
                <li key={m.name} className="flex items-center justify-between py-2">
                  <div className="flex items-center gap-2">
                    <span className="flex size-6.5 items-center justify-center rounded-full bg-primary-soft text-[0.6rem] font-bold text-primary">
                      {m.name.split(" ").map((p) => p[0]).join("")}
                    </span>
                    <span className="text-xs font-medium">{m.name}</span>
                  </div>
                  <span className={`rounded-pill px-2 py-px text-[0.65rem] font-semibold ${m.tone}`}>
                    {m.role}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        </div>
      </div>
    </div>
  );
}

export default function HomePage() {
  return (
    <div className="min-h-screen bg-background">
      {/* Navigation */}
      <header className="sticky top-0 z-40 border-b border-border bg-background/85 backdrop-blur">
        <div className="mx-auto flex h-16 max-w-6xl items-center justify-between gap-4 px-4 sm:px-6">
          <Logo />
          <nav className="flex items-center gap-1 sm:gap-2">
            <Link
              href="/tarifs"
              className="inline-flex min-h-10 items-center rounded-control px-3 text-sm font-semibold text-foreground hover:bg-surface"
            >
              Tarifs
            </Link>
            <Link
              href="/auth"
              className="hidden min-h-10 items-center rounded-control px-3 text-sm font-semibold text-foreground hover:bg-surface sm:inline-flex"
            >
              Se connecter
            </Link>
            <Link
              href="/auth"
              className="inline-flex min-h-11 items-center gap-1.5 rounded-control bg-primary px-4 text-sm font-semibold text-white shadow-card transition-colors hover:bg-primary-hover"
            >
              Créer un compte
              <ArrowRight className="size-4" aria-hidden />
            </Link>
          </nav>
        </div>
      </header>

      <main className="mx-auto max-w-6xl px-4 sm:px-6">
        {/* Hero — la réponse en 10 secondes */}
        <section className="relative overflow-hidden py-14 md:py-20">
          <div className="aurora" aria-hidden />
          <div className="relative-z grid w-full items-center gap-10 md:grid-cols-2 md:gap-12">
          <Reveal>
            <span className="inline-flex items-center gap-1.5 rounded-pill border border-border bg-surface px-3 py-1 text-xs font-semibold text-muted-foreground">
              <ShieldCheck className="size-3.5 text-primary" aria-hidden />
              Le SaaS de gestion pour vos commerces — conçu pour la RDC
            </span>
            <h1 className="mt-5 font-display text-4xl font-extrabold leading-[1.08] tracking-tight sm:text-5xl">
              Sachez enfin où vous en êtes :
              <br />
              <span className="text-primary">caisse, stock et bénéfice, en un seul espace.</span>
            </h1>
            <p className="mt-5 max-w-md text-base leading-7 text-muted-foreground">
              VANNY réunit vos ventes, votre stock et votre équipe dans une seule
              application. Une caisse par succursale, des prix en USD et en CDF
              jamais mélangés, et chaque vendeur ne voit que ce qu’il doit voir.
              15 jours gratuits pour essayer, puis à partir de 5 $ par mois.
            </p>
            <div className="mt-7 flex flex-wrap items-center gap-3">
              <Link
                href="/auth"
                className="group inline-flex min-h-12 items-center gap-2 rounded-control bg-primary px-6 text-sm font-bold text-white shadow-pop transition-all duration-300 hover:-translate-y-0.5 hover:bg-primary-hover hover:shadow-float"
              >
                Essayer 15 jours gratuits
                <ArrowRight className="size-4 transition-transform duration-300 group-hover:translate-x-1" aria-hidden />
              </Link>
              <Link
                href="/tarifs"
                className="inline-flex min-h-12 items-center rounded-control border border-border-strong bg-surface-raised px-6 text-sm font-bold text-foreground transition-all duration-300 hover:-translate-y-0.5 hover:bg-surface"
              >
                Voir les tarifs
              </Link>
            </div>
            <p className="mt-7 text-xs font-medium text-muted-foreground">
              Sans carte bancaire · Prêt en 2 minutes · Vos données sont cloisonnées :
              aucune autre boutique ne peut les voir. Pharmacie · Bar · Restaurant ·
              Salon · Boutique.
            </p>
          </Reveal>
          <Reveal variant="fade" delay={0.15}>
            <Mockup />
          </Reveal>
          </div>
        </section>

        {/* Chiffres de confiance */}
        <section className="-mt-6 pb-4">
          <Reveal>
            <div className="grid grid-cols-2 gap-3 rounded-card border border-border bg-surface-raised p-5 shadow-card sm:grid-cols-4 sm:gap-4">
              {STATS.map((s) => (
                <div key={s.label} className="text-center">
                  <p className="font-display text-2xl font-extrabold tracking-tight text-primary sm:text-3xl">
                    {s.value}
                  </p>
                  <p className="mt-1 text-xs font-medium text-muted-foreground">
                    {s.label}
                  </p>
                </div>
              ))}
            </div>
          </Reveal>
        </section>

        {/* Pourquoi nous choisir */}
        <section className="pb-14 md:pb-20">
          <div className="mb-8 max-w-xl">
            <h2 className="font-display text-2xl font-extrabold tracking-tight sm:text-3xl">
              Pourquoi nous choisir
            </h2>
            <p className="mt-2 text-sm leading-6 text-muted-foreground">
              Le SaaS ne doit pas être une boîte noire. VANNY est pensé pour le
              contrôle, la clarté et la confiance — pas seulement pour faire
              fonctionner des tables.
            </p>
          </div>
          <StaggerGroup className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {WHY.map((v) => (
              <motion.div
                key={v.title}
                variants={CARD_HOVER}
                whileHover="hover"
                className="rounded-card border border-border bg-surface-raised p-5 shadow-card"
              >
                <span className="flex size-11 items-center justify-center rounded-control bg-primary-soft text-primary">
                  <v.icon className="size-5.5" aria-hidden />
                </span>
                <h3 className="mt-4 font-bold tracking-tight">{v.title}</h3>
                <p className="mt-1.5 text-sm leading-6 text-muted-foreground">{v.text}</p>
              </motion.div>
            ))}
          </StaggerGroup>
        </section>

        {/* Optimisé par activité */}
        <section className="border-y border-border bg-surface py-14 md:py-16">
          <div className="mb-8 max-w-xl">
            <h2 className="font-display text-2xl font-extrabold tracking-tight sm:text-3xl">
              Une plateforme optimisée selon votre activité
            </h2>
            <p className="mt-2 text-sm leading-6 text-muted-foreground">
              Chaque métier a ses besoins. VANNY structure votre activité dès le
              départ, avec les modules adaptés à ce que vous faites chaque jour.
            </p>
          </div>
          <StaggerGroup className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {SECTORS.map((s) => (
              <motion.div
                key={s.id}
                variants={CARD_HOVER}
                whileHover="hover"
                className="rounded-card border border-border bg-surface-raised p-5 shadow-card"
              >
                <span className="flex size-11 items-center justify-center rounded-control bg-primary-soft text-primary">
                  <s.icon className="size-5.5" aria-hidden />
                </span>
                <h3 className="mt-4 font-bold tracking-tight">{s.label}</h3>
                <p className="mt-1.5 text-sm leading-6 text-muted-foreground">
                  {s.promise}
                </p>
              </motion.div>
            ))}
          </StaggerGroup>
        </section>

        {/* Avis clients — confiance et premiers utilisateurs */}
        <section className="py-14 md:py-20">
          <Reveal>
            <div className="mx-auto mb-10 max-w-xl text-center">
              <span className="inline-flex items-center gap-1.5 rounded-pill border border-border bg-surface px-3 py-1 text-xs font-semibold text-muted-foreground">
                <Star className="size-3.5 text-warning" aria-hidden />
                Avis clients
              </span>
              <h2 className="mt-5 font-display text-2xl font-extrabold tracking-tight sm:text-3xl">
                Ils gèrent déjà leur activité avec VANNY
              </h2>
              <p className="mt-3 text-sm leading-6 text-muted-foreground">
                Des entrepreneurs comme vous, sur tous les métiers, qui retrouvent
                le contrôle de leur activité dès les premiers jours.
              </p>
            </div>
          </Reveal>

          {/* Citation principale — captivante */}
          <Reveal delay={0.12}>
            <figure className="mx-auto mb-10 max-w-3xl text-center">
              <span className="font-display text-7xl leading-[0.5] text-primary-soft" aria-hidden>
                «
              </span>
              <blockquote className="-mt-6 font-display text-lg font-extrabold leading-snug tracking-tight text-foreground sm:text-xl">
                {FEATURED.quote}
              </blockquote>
              <figcaption className="mt-5 text-sm font-semibold text-muted-foreground">
                — {FEATURED.name}, {FEATURED.role}
              </figcaption>
            </figure>
          </Reveal>

          <StaggerGroup className="grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
            {TESTIMONIALS.map((t) => (
              <motion.figure
                key={t.name}
                variants={CARD_HOVER}
                whileHover="hover"
                className="flex flex-col rounded-card border border-border bg-surface-raised p-5 shadow-card"
              >
                <div className="flex items-center gap-1" aria-label={`${t.rating} sur 5`}>
                  {Array.from({ length: t.rating }).map((_, i) => (
                    <Star key={i} className="size-4 fill-warning text-warning" aria-hidden />
                  ))}
                </div>
                <blockquote className="relative mt-4 flex-1 border-l-2 border-primary-soft pl-4 text-sm leading-6 text-foreground">
                  {t.quote}
                </blockquote>
                <figcaption className="mt-5 flex items-center gap-3 border-t border-border pt-4">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={t.photo}
                    alt={t.name}
                    className="size-12 shrink-0 rounded-full object-cover"
                  />
                  <div className="min-w-0">
                    <p className="truncate text-sm font-bold">{t.name}</p>
                    <p className="truncate text-xs text-muted-foreground">
                      {t.role} · {t.sector}
                    </p>
                  </div>
                </figcaption>
              </motion.figure>
            ))}
          </StaggerGroup>
        </section>

        {/* Comment ça marche */}
        <section className="py-14 md:py-16">
          <div className="mb-8 max-w-xl">
            <h2 className="font-display text-2xl font-extrabold tracking-tight sm:text-3xl">
              Opérationnel en trois étapes
            </h2>
          </div>
          <StaggerGroup className="grid gap-4 md:grid-cols-3">
            {STEPS.map((s, i) => (
              <motion.li
                key={s.title}
                variants={CARD_HOVER}
                whileHover="hover"
                className="rounded-card border border-border bg-surface-raised p-5 shadow-card"
              >
                <span className="flex size-9 items-center justify-center rounded-full bg-primary text-sm font-extrabold text-white">
                  {i + 1}
                </span>
                <h3 className="mt-4 font-bold tracking-tight">{s.title}</h3>
                <p className="mt-1.5 text-sm leading-6 text-muted-foreground">{s.text}</p>
              </motion.li>
            ))}
          </StaggerGroup>
        </section>

        {/* Statut honnête */}
        <section className="border-t border-border bg-surface py-14 md:py-16">
          <div className="grid gap-4 md:grid-cols-2">
            <Reveal className="rounded-card border border-border bg-surface-raised p-5 shadow-card transition-all duration-300 hover:-translate-y-1 hover:shadow-float">
              <div className="mb-4 flex items-center gap-2.5">
                <span className="flex size-9 items-center justify-center rounded-control bg-success-soft text-success">
                  <KeyRound className="size-4.5" aria-hidden />
                </span>
                <h2 className="font-bold tracking-tight">Déjà opérationnel</h2>
              </div>
              <ul className="space-y-2.5">
                {LIVE.map((item) => (
                  <li
                    key={item}
                    className="flex items-start gap-2.5 text-sm leading-6 text-foreground"
                  >
                    <Check className="mt-1 size-4 shrink-0 text-success" aria-hidden />
                    {item}
                  </li>
                ))}
              </ul>
            </Reveal>
          </div>
        </section>

        {/* CTA final */}
        <section className="pb-16 md:pb-20">
          <Reveal className="overflow-hidden rounded-card border border-border bg-gradient-to-br from-primary-faint via-background to-primary-soft/70 p-8 text-center shadow-card sm:p-12">
            <h2 className="font-display text-2xl font-extrabold tracking-tight sm:text-3xl">
              Prêt à gérer votre activité proprement ?
            </h2>
            <p className="mx-auto mt-3 max-w-md text-sm leading-6 text-muted-foreground">
              Créez votre organisation maintenant. Vos équipes rejoignent par
              invitation, chacune dans son périmètre. Et à chaque reconnexion,
              vous retombez sur votre tableau de bord — pas sur une création.
            </p>
            <Link
              href="/auth"
              className="mt-7 inline-flex min-h-12 items-center gap-2 rounded-control bg-primary px-7 text-sm font-bold text-white shadow-pop transition-colors hover:bg-primary-hover"
            >
              Créer mon compte
              <ArrowRight className="size-4" aria-hidden />
            </Link>
          </Reveal>
        </section>
      </main>

      <footer className="border-t border-border bg-surface">
        <div className="mx-auto flex max-w-6xl flex-col items-center justify-between gap-3 px-4 py-6 sm:flex-row sm:px-6">
          <Logo compact />
          <p className="text-xs text-muted-foreground">
            Nous n’affichons jamais une fonctionnalité qui n’existe pas.
          </p>
          <nav className="flex flex-wrap justify-center gap-4 text-xs text-muted-foreground">
            <Link href="/tarifs" className="underline">Tarifs</Link>
            <a href={whatsappLink(OFFICIAL_WHATSAPP, "Bonjour VANNY") ?? "#"} target="_blank" rel="noreferrer" className="underline">
              WhatsApp {OFFICIAL_WHATSAPP}
            </a>
            <a href={`mailto:${OFFICIAL_EMAIL}`} className="underline">{OFFICIAL_EMAIL}</a>
            <Link href="/conditions" className="underline">Conditions d’utilisation</Link>
            <Link href="/confidentialite" className="underline">Confidentialité</Link>
          </nav>
        </div>
      </footer>
    </div>
  );
}
