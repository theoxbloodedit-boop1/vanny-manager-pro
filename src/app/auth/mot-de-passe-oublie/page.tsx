"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { ArrowLeft, Mail, MessageCircle, ShieldCheck } from "lucide-react";
import {
  fetchSupportInfo,
  requestPasswordReset,
  supportWhatsAppUrl,
} from "@/lib/auth-client";
import { ApiErrorText, Button, Field, Input, Logo } from "@/components/ui";

/**
 * B1 — « Mot de passe oublié ? » (launch audit).
 *
 * One field, like sign-in: email or WhatsApp number.
 *   - Email, and email delivery is configured → we send a single-use link.
 *   - WhatsApp number (no mailbox), or email delivery is off → the customer
 *     writes to VANNY on WhatsApp; the team checks it is really them and
 *     sends a single-use link (operator console, ADR-0014 §4.3).
 * The screen never says whether an account exists (no enumeration).
 */
export default function ForgotPasswordPage() {
  const [identifier, setIdentifier] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [step, setStep] = useState<"ask" | "emailSent" | "whatsapp">("ask");
  const [support, setSupport] = useState<{ supportPhone: string; emailReset: boolean }>();

  useEffect(() => {
    let alive = true;
    void fetchSupportInfo().then((s) => {
      if (alive) setSupport(s);
    });
    return () => {
      alive = false;
    };
  }, []);

  const isEmail = identifier.includes("@");

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(undefined);
    const info = support ?? (await fetchSupportInfo());
    if (!isEmail || !info.emailReset) {
      setStep("whatsapp");
      return;
    }
    setBusy(true);
    const r = await requestPasswordReset(identifier);
    setBusy(false);
    if (!r.ok) {
      setError(r.error);
      return;
    }
    setStep("emailSent");
  }

  const waUrl = support?.supportPhone
    ? supportWhatsAppUrl(
        support.supportPhone,
        `Bonjour VANNY, j’ai oublié mon mot de passe. Mon compte : ${identifier.trim()}`,
      )
    : null;

  return (
    <main className="mx-auto flex min-h-screen w-full max-w-md flex-col justify-center gap-6 p-6">
      <div className="flex justify-center">
        <Logo />
      </div>

      <div className="rounded-card border border-border bg-surface-raised p-5 shadow-card sm:p-6">
        {step === "ask" && (
          <>
            <h1 className="text-lg font-bold tracking-tight">Mot de passe oublié ?</h1>
            <p className="mt-1 text-sm text-muted-foreground">
              Pas de panique. Écrivez l’email ou le numéro WhatsApp de votre compte.
            </p>
            <form onSubmit={submit} className="mt-5 space-y-4">
              <Field label="Email ou WhatsApp" hint="Ex. vous@exemple.cd ou 0971234567">
                <Input
                  value={identifier}
                  onChange={(e) => setIdentifier(e.target.value)}
                  placeholder="vous@exemple.cd ou 0971234567"
                  autoComplete="username"
                  required
                  minLength={5}
                />
              </Field>
              <ApiErrorText error={error} />
              <Button type="submit" loading={busy} className="w-full">
                Continuer
              </Button>
            </form>
          </>
        )}

        {step === "emailSent" && (
          <div className="space-y-3">
            <Mail className="size-10 text-primary" aria-hidden />
            <h1 className="text-lg font-bold tracking-tight">Regardez vos emails</h1>
            <p className="text-sm leading-6 text-muted-foreground">
              Si un compte existe avec{" "}
              <span className="break-all font-semibold text-foreground">{identifier.trim()}</span>,
              un lien vient de partir. Il marche <b>une seule fois</b>, pendant <b>1 heure</b>.
              Regardez aussi dans les <b>spams</b>.
            </p>
            {waUrl ? (
              <p className="text-sm text-muted-foreground">
                Rien reçu après 10 minutes ?{" "}
                <a href={waUrl} target="_blank" rel="noopener noreferrer" className="font-semibold text-success underline">
                  Écrivez-nous sur WhatsApp
                </a>
                .
              </p>
            ) : null}
          </div>
        )}

        {step === "whatsapp" && (
          <div className="space-y-4">
            <MessageCircle className="size-10 text-success" aria-hidden />
            <h1 className="text-lg font-bold tracking-tight">On vous aide sur WhatsApp</h1>
            <ol className="list-decimal space-y-1.5 pl-5 text-sm leading-6 text-muted-foreground">
              <li>Écrivez à l’équipe VANNY avec le bouton ci-dessous.</li>
              <li>
                Nous vous <b>rappelons sur le numéro de votre compte</b> pour vérifier que
                c’est bien vous.
              </li>
              <li>Vous recevez un lien pour choisir un nouveau mot de passe.</li>
            </ol>
            {waUrl ? (
              <a
                href={waUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="flex min-h-12 w-full items-center justify-center gap-2 rounded-control bg-success px-4 text-base font-semibold text-white"
              >
                <MessageCircle className="size-5" aria-hidden />
                Écrire à VANNY sur WhatsApp
              </a>
            ) : (
              <p className="rounded-control bg-surface-inset p-3 text-sm">
                Contactez la personne de l’équipe VANNY qui a installé l’application chez vous.
              </p>
            )}
            <p className="flex items-start gap-1.5 text-xs leading-5 text-muted-foreground">
              <ShieldCheck className="mt-0.5 size-3.5 shrink-0 text-success" aria-hidden />
              VANNY ne vous demandera jamais votre mot de passe ni un code.
            </p>
          </div>
        )}
      </div>

      <Link
        href="/auth"
        className="flex min-h-11 items-center justify-center gap-1.5 text-sm font-semibold text-primary"
      >
        <ArrowLeft className="size-4" aria-hidden />
        Retour à la connexion
      </Link>
    </main>
  );
}
