import Link from "next/link";
import { Ban, Eye, Info, LogOut, MessageCircle, Phone, ShieldAlert, Smartphone } from "lucide-react";
import type { AccessInfo } from "@/server/access";

/** Minimal shape read from /api/me (`me.access`). */
export type ClientAccess = Pick<AccessInfo, "level" | "source" | "banner" | "note" | "supportPhone" | "paymentInstructions"> &
  Partial<Pick<AccessInfo, "canPayOnline" | "trialing" | "daysLeft" | "planLabel" | "periodEnd">>;

function waLink(phone: string): string | null {
  const digits = phone.replace(/\D/g, "");
  return digits.length >= 8 ? `https://wa.me/${digits}` : null;
}

function SupportLinks({ access }: { access: ClientAccess }) {
  const phone = access.supportPhone?.trim();
  if (!phone) return null;
  const wa = waLink(phone);
  return (
    <div className="flex flex-wrap gap-2 pt-1">
      {wa && (
        <a
          href={wa}
          target="_blank"
          rel="noreferrer"
          className="inline-flex items-center gap-1.5 rounded-control bg-success px-3 py-1.5 text-xs font-bold text-white"
        >
          <MessageCircle className="size-3.5" aria-hidden /> WhatsApp VANNY
        </a>
      )}
      <a
        href={`tel:${phone.replace(/[^+0-9]/g, "")}`}
        className="inline-flex items-center gap-1.5 rounded-control border border-border bg-background px-3 py-1.5 text-xs font-bold text-foreground"
      >
        <Phone className="size-3.5" aria-hidden /> {phone}
      </a>
    </div>
  );
}

/**
 * F5 — subscription reminder / grace warning / read-only explanation, shown
 * at the top of the client app. Renders nothing when everything is fine.
 */
export function OrgAccessBanner({ access }: { access: ClientAccess | null | undefined }) {
  const b = access?.banner;
  if (!access || !b) return null;
  const tone =
    b.tone === "danger"
      ? "border-red-300 bg-red-50 text-red-950"
      : b.tone === "warning"
        ? "border-warning/30 bg-warning-soft text-foreground"
        : "border-info/30 bg-info-soft text-foreground";
  const Icon = access.level === "read_only" ? Eye : b.tone === "info" ? Info : ShieldAlert;
  const iconTone = b.tone === "danger" ? "text-red-600" : b.tone === "warning" ? "text-warning" : "text-info";
  return (
    <section role={b.tone === "info" ? "status" : "alert"} className={`flex items-start gap-3 rounded-card border p-4 ${tone}`}>
      <Icon className={`mt-0.5 size-5 shrink-0 ${iconTone}`} aria-hidden />
      <div className="min-w-0 space-y-1">
        <h2 className="text-sm font-extrabold">{b.title}</h2>
        <p className="text-sm leading-6">{b.message}</p>
        {access.canPayOnline && access.source !== "manual" && (
          <Link
            href="/abonnement"
            className="mt-1 inline-flex min-h-11 items-center gap-2 rounded-control bg-primary px-4 py-2 text-sm font-extrabold text-white shadow-sm"
          >
            <Smartphone className="size-4" aria-hidden /> Payer maintenant (M-Pesa, Airtel, Orange)
          </Link>
        )}
        {access.paymentInstructions && access.source !== "manual" && (
          <p className="text-sm leading-6 whitespace-pre-line">{access.paymentInstructions}</p>
        )}
        <SupportLinks access={access} />
      </div>
    </section>
  );
}

/** Full-screen notice when the platform suspended the organisation. */
export function OrgSuspendedScreen({
  access,
  orgName,
  onSignOut,
}: {
  access: ClientAccess;
  orgName?: string | undefined;
  onSignOut?: (() => void) | undefined;
}) {
  return (
    <main className="flex min-h-screen items-center justify-center bg-surface p-4">
      <section role="alert" className="w-full max-w-md space-y-4 rounded-card border border-red-200 bg-background p-6 text-center shadow-sm">
        <span className="mx-auto flex size-14 items-center justify-center rounded-full bg-red-50">
          <Ban className="size-7 text-red-600" aria-hidden />
        </span>
        <div className="space-y-2">
          <h1 className="text-lg font-extrabold">Compte suspendu</h1>
          <p className="text-sm leading-6 text-muted-foreground">
            L’accès à {orgName ? <b className="text-foreground">{orgName}</b> : "cette activité"} a été suspendu par l’équipe VANNY. Vos données
            sont conservées et ne sont pas supprimées.
          </p>
          {access.note && <p className="rounded-control bg-surface-inset px-3 py-2 text-sm leading-6">{access.note}</p>}
          <p className="text-sm leading-6 text-muted-foreground">Contactez-nous pour rétablir l’accès.</p>
        </div>
        <div className="flex justify-center">
          <SupportLinks access={access} />
        </div>
        {onSignOut && (
          <button
            type="button"
            onClick={onSignOut}
            className="inline-flex items-center gap-1.5 text-xs font-bold text-muted-foreground hover:text-foreground"
          >
            <LogOut className="size-3.5" aria-hidden /> Se déconnecter
          </button>
        )}
      </section>
    </main>
  );
}
