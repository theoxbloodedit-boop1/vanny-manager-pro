"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { CheckCircle2, KeyRound, TriangleAlert } from "lucide-react";
import { resetPassword } from "@/lib/auth-client";
import { ApiErrorText, Button, Field, Input, Logo } from "@/components/ui";

/**
 * B1 — choose a new password from a single-use link
 * (`/auth/nouveau-mot-de-passe?token=…`, sent by email or by the VANNY team
 * on WhatsApp). On success every other session of the account is revoked
 * (auth config), then the person signs in with the new password.
 */
export default function NewPasswordPage() {
  const [token, setToken] = useState<string | null>(null);
  const [linkError, setLinkError] = useState(false);
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [done, setDone] = useState(false);

  // One-shot read of the link (client-only, no API). Then the token is
  // removed from the address bar so it does not linger in history/screenshots.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const t = params.get("token");
    // eslint-disable-next-line react-hooks/set-state-in-effect -- one-shot mount hydration from the URL
    setToken(t);
    setLinkError(!t || params.get("error") === "INVALID_TOKEN");
    if (t) window.history.replaceState(null, "", window.location.pathname);
  }, []);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(undefined);
    if (password.length < 8) {
      setError("8 caractères minimum.");
      return;
    }
    if (!/[A-Za-z]/.test(password) || !/[0-9]/.test(password)) {
      setError("Mettez des lettres ET des chiffres.");
      return;
    }
    if (password !== confirm) {
      setError("Les deux mots de passe ne sont pas pareils.");
      return;
    }
    if (!token) return;
    setBusy(true);
    const r = await resetPassword({ token, newPassword: password });
    setBusy(false);
    if (!r.ok) {
      if (r.expired) setLinkError(true);
      else setError(r.error);
      return;
    }
    setDone(true);
  }

  return (
    <main className="mx-auto flex min-h-screen w-full max-w-md flex-col justify-center gap-6 p-6">
      <div className="flex justify-center">
        <Logo />
      </div>

      <div className="rounded-card border border-border bg-surface-raised p-5 shadow-card sm:p-6">
        {done ? (
          <div className="space-y-4">
            <CheckCircle2 className="size-10 text-success" aria-hidden />
            <h1 className="text-lg font-bold tracking-tight">Mot de passe changé</h1>
            <p className="text-sm leading-6 text-muted-foreground">
              Connectez-vous maintenant avec votre nouveau mot de passe. Pour votre sécurité,
              vos autres téléphones ont été déconnectés.
            </p>
            <Link
              href="/auth"
              className="flex min-h-12 w-full items-center justify-center rounded-control bg-primary px-4 text-base font-semibold text-white"
            >
              Se connecter
            </Link>
          </div>
        ) : linkError ? (
          <div className="space-y-4">
            <TriangleAlert className="size-10 text-warning" aria-hidden />
            <h1 className="text-lg font-bold tracking-tight">Ce lien ne marche plus</h1>
            <p className="text-sm leading-6 text-muted-foreground">
              Le lien a expiré (1 heure) ou il a déjà servi. Demandez-en un nouveau.
            </p>
            <Link
              href="/auth/mot-de-passe-oublie"
              className="flex min-h-12 w-full items-center justify-center rounded-control bg-primary px-4 text-base font-semibold text-white"
            >
              Demander un nouveau lien
            </Link>
          </div>
        ) : token === null ? null : (
          <>
            <KeyRound className="size-9 text-primary" aria-hidden />
            <h1 className="mt-3 text-lg font-bold tracking-tight">Nouveau mot de passe</h1>
            <p className="mt-1 text-sm text-muted-foreground">
              Choisissez un mot de passe facile à retenir pour vous, difficile à deviner.
            </p>
            <form onSubmit={submit} className="mt-5 space-y-4">
              <Field label="Nouveau mot de passe" hint="8 caractères minimum, lettres et chiffres.">
                <Input
                  type="password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  autoComplete="new-password"
                  minLength={8}
                  required
                />
              </Field>
              <Field label="Encore une fois">
                <Input
                  type="password"
                  value={confirm}
                  onChange={(e) => setConfirm(e.target.value)}
                  autoComplete="new-password"
                  minLength={8}
                  required
                />
              </Field>
              <ApiErrorText error={error} />
              <Button type="submit" loading={busy} className="w-full">
                Enregistrer
              </Button>
            </form>
          </>
        )}
      </div>
    </main>
  );
}
