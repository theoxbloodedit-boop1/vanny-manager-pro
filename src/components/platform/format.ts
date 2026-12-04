import type { EffectiveStatus, Health } from "@/server/platform-crm";

/** Formatting + labels for the SaaS CRM console (fr). */

export function money(minor: number, currency: string): string {
  // Franc congolais: displayed "FC" as everywhere in the DRC (ICU only knows "CDF").
  if (currency === "CDF") return `${new Intl.NumberFormat("fr-FR", { maximumFractionDigits: 0 }).format(minor)} FC`;
  const exp = 2;
  return new Intl.NumberFormat("fr-FR", {
    style: "currency",
    currency,
    currencyDisplay: "narrowSymbol",
    minimumFractionDigits: exp,
    maximumFractionDigits: exp,
  }).format(minor / 10 ** exp);
}

/** Compact USD for KPI cards: 1 250 $ → "1,3 k $". */
export function moneyCompact(minor: number, currency = "USD"): string {
  const exp = currency === "CDF" ? 0 : 2;
  return new Intl.NumberFormat("fr-FR", {
    style: "currency",
    currency,
    currencyDisplay: "narrowSymbol",
    notation: minor / 10 ** exp >= 10_000 ? "compact" : "standard",
    maximumFractionDigits: minor / 10 ** exp >= 10_000 ? 1 : exp,
  }).format(minor / 10 ** exp);
}

export function num(n: number): string {
  return new Intl.NumberFormat("fr-FR").format(n);
}

/** Replace normal spaces with non-breaking ones. */
const nb = (s: string) => s.replace(/ /g, "\u00a0");

export function date(iso: string | null | undefined): string {
  if (!iso) return "—";
  // Non-breaking spaces: a date never wraps over two lines in a table cell.
  return nb(new Intl.DateTimeFormat("fr-FR", { day: "2-digit", month: "short", year: "numeric" }).format(new Date(iso)));
}

export function dateTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  return new Intl.DateTimeFormat("fr-FR", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(iso));
}

/** "il y a 3 j", "aujourd’hui", "jamais". */
export function ago(iso: string | null | undefined): string {
  if (!iso) return "Jamais";
  const diff = Date.now() - new Date(iso).getTime();
  const min = Math.floor(diff / 60_000);
  if (min < 1) return "À l’instant";
  if (min < 60) return `Il y a ${min} min`;
  const h = Math.floor(min / 60);
  if (h < 24) return `Il y a ${h} h`;
  const d = Math.floor(h / 24);
  if (d < 30) return `Il y a ${d} j`;
  const m = Math.floor(d / 30);
  if (m < 12) return `Il y a ${m} mois`;
  return `Il y a ${Math.floor(m / 12)} an${m >= 24 ? "s" : ""}`;
}

export type Tone = "blue" | "green" | "amber" | "red" | "violet" | "slate";

export const STATUS_META: Record<EffectiveStatus, { label: string; tone: Tone }> = {
  trialing: { label: "Essai", tone: "blue" },
  trial_expired: { label: "Essai expiré", tone: "amber" },
  active: { label: "Actif", tone: "green" },
  renewal_due: { label: "Échéance dépassée", tone: "red" },
  past_due: { label: "Impayé", tone: "red" },
  canceled: { label: "Résilié", tone: "slate" },
  suspended: { label: "Suspendu", tone: "red" },
};

export const HEALTH_META: Record<Health, { label: string; tone: Tone }> = {
  active: { label: "Actif", tone: "green" },
  at_risk: { label: "À risque", tone: "amber" },
  inactive: { label: "Inactif", tone: "red" },
};

export const SECTOR_LABELS: Record<string, string> = {
  boutique: "Boutique",
  bar: "Bar",
  restaurant: "Restaurant",
  salon: "Salon",
  pharmacy: "Pharmacie",
};

export function sectorLabel(s: string): string {
  return SECTOR_LABELS[s] ?? s.charAt(0).toUpperCase() + s.slice(1).replace(/_/g, " ");
}

export const NOTE_META: Record<string, { label: string; emoji: string }> = {
  note: { label: "Note", emoji: "📝" },
  call: { label: "Appel", emoji: "📞" },
  whatsapp: { label: "WhatsApp", emoji: "💬" },
  visit: { label: "Visite", emoji: "🏪" },
  task: { label: "Tâche", emoji: "✅" },
  sanction: { label: "Accès", emoji: "🛡️" },
  adjustment: { label: "Ajustement", emoji: "🗓️" },
};

export const PAYMENT_METHOD_OPTIONS = [
  { value: "mpesa", label: "M-Pesa" },
  { value: "orange_money", label: "Orange Money" },
  { value: "airtel_money", label: "Airtel Money" },
  { value: "afrimoney", label: "Afrimoney" },
  { value: "cash", label: "Espèces" },
  { value: "bank", label: "Virement bancaire" },
  { value: "other", label: "Autre" },
];

export const BILLING_ACTION_LABELS: Record<string, string> = {
  created: "Création",
  plan_changed: "Changement de plan",
  status_changed: "Changement de statut",
  seats_changed: "Postes modifiés",
  amount_changed: "Montant modifié",
  period_renewed: "Période renouvelée",
};

/** wa.me link from an E.164 / local number (digits only). */
export function whatsappLink(phone: string | null | undefined): string | null {
  if (!phone) return null;
  const digits = phone.replace(/\D/g, "");
  return digits.length >= 8 ? `https://wa.me/${digits}` : null;
}

/** CSV download (";" + BOM so Excel FR opens it correctly). */
export function downloadCsv(filename: string, header: string[], rows: (string | number | null | undefined)[][]): void {
  const esc = (v: string | number | null | undefined) => {
    const s = v === null || v === undefined ? "" : String(v);
    return /[";\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const csv = "\uFEFF" + [header, ...rows].map((r) => r.map(esc).join(";")).join("\r\n");
  const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
