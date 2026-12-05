import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { Logo } from "@/components/ui";
import { LEGAL } from "@/lib/legal";

/** Shared, readable layout for the legal pages (server component). */
export function LegalPage({
  title,
  intro,
  children,
}: {
  title: string;
  intro: string;
  children: React.ReactNode;
}) {
  return (
    <main className="mx-auto w-full max-w-2xl px-5 py-8 sm:py-12">
      <div className="mb-6 flex items-center justify-between gap-3">
        <Logo compact />
        <Link href="/" className="inline-flex min-h-10 items-center gap-1.5 text-sm font-semibold text-primary">
          <ArrowLeft className="size-4" aria-hidden />
          Accueil
        </Link>
      </div>
      <h1 className="text-2xl font-bold tracking-tight">{title}</h1>
      <p className="mt-1 text-sm text-muted-foreground">
        Mise à jour : {LEGAL.updatedLabel} · {LEGAL.entityName}
        {LEGAL.entityDetails ? ` · ${LEGAL.entityDetails}` : ""}
      </p>
      <p className="mt-4 rounded-control bg-primary-soft p-4 text-sm leading-6">{intro}</p>
      <div className="legal-body mt-6 space-y-6 text-[0.95rem] leading-7">{children}</div>
      <nav className="mt-10 flex flex-wrap gap-4 border-t border-border pt-5 text-sm">
        <Link href="/conditions" className="font-semibold text-primary underline">Conditions d’utilisation</Link>
        <Link href="/confidentialite" className="font-semibold text-primary underline">Confidentialité</Link>
        <Link href="/auth" className="font-semibold text-primary underline">Se connecter</Link>
      </nav>
    </main>
  );
}

export function Section({ n, title, children }: { n: number; title: string; children: React.ReactNode }) {
  return (
    <section>
      <h2 className="mb-2 text-lg font-bold tracking-tight">
        {n}. {title}
      </h2>
      <div className="space-y-2 text-foreground/90">{children}</div>
    </section>
  );
}
