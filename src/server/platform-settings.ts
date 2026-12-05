/**
 * Platform settings editable from the SaaS console (migration 0021):
 * plan prices and seats, trial length, grace period before the automatic
 * read-only, support contact shown to clients.
 *
 * Stored as ONE JSON document (`platform_settings.key = 'crm'`), validated on
 * read AND on write. Any missing/invalid field falls back to the code
 * defaults, so a bad row can never break billing (fail-safe), and the console
 * keeps working when migration 0021 is not applied yet (defaults returned).
 *
 * Read-only helpers only: no dependency on platform.ts (no import cycle).
 * The audited WRITE lives in platform-crm.ts (`updateCrmSettings`).
 */
import { eq } from "drizzle-orm";
import * as z from "zod";
import { getAuthDb, type AuthDb } from "../auth/db";
import { platformSettings } from "../db/schema/platform";
import { PLATFORM_PLANS, TRIAL_DAYS_DEFAULT, type PlanDef } from "./plans";
import { defaultSupportPhone } from "../lib/contact";

export const SETTINGS_KEY = "crm";
export const PLAN_CODES = ["free", "pro", "duo", "enterprise"] as const;
export type PlanCode = (typeof PLAN_CODES)[number];

const planSchema = z.object({
  /** Monthly price, minor units (USD cents). 0 = free. */
  amountMinor: z.number().int().min(0).max(100_000_00),
  seats: z.number().int().min(1).max(1000),
  /**
   * Monthly price in Congolese francs (whole FC), for online payment in FC.
   * 0 = FC not offered for this plan. Never derived from the USD price:
   * USD and CDF are never converted (exchange rates move every day).
   */
  amountCdfMinor: z.number().int().min(0).max(1_000_000_000).default(0),
});

export const crmSettingsSchema = z.object({
  /** Free-trial length for new clients (days). */
  trialDays: z.number().int().min(1).max(365),
  /** Plan granted during the trial. */
  trialPlan: z.enum(PLAN_CODES),
  /** Days after the due date (or trial end) before the automatic read-only. */
  graceDays: z.number().int().min(0).max(90),
  /** Days BEFORE the due date when the client starts seeing a reminder. */
  reminderDays: z.number().int().min(0).max(60),
  plans: z.object({ free: planSchema, pro: planSchema, duo: planSchema, enterprise: planSchema }),
  /** WhatsApp / phone number shown to clients to pay or get help. */
  supportPhone: z.string().trim().max(40).regex(/^[+0-9 ()-]*$/, "Numéro invalide."),
  /** Payment instructions shown to clients (e.g. "M-Pesa 0812… au nom de…"). */
  paymentInstructions: z.string().trim().max(500),
});
export type CrmSettings = z.infer<typeof crmSettingsSchema>;

function envTrialDays(): number {
  const n = Number.parseInt(process.env.PLATFORM_TRIAL_DAYS ?? "", 10);
  return Number.isInteger(n) && n >= 1 && n <= 365 ? n : TRIAL_DAYS_DEFAULT;
}

export function defaultCrmSettings(): CrmSettings {
  const p = (code: PlanCode) => ({
    amountMinor: PLATFORM_PLANS[code]!.amountMinor,
    seats: PLATFORM_PLANS[code]!.seats,
    amountCdfMinor: 0,
  });
  return {
    trialDays: envTrialDays(),
    // Everything unlocked during the trial (activity limits never apply to a
    // trialing subscription anyway, see plan-limits.ts).
    trialPlan: "enterprise",
    graceDays: 7,
    reminderDays: 7,
    plans: { free: p("free"), pro: p("pro"), duo: p("duo"), enterprise: p("enterprise") },
    supportPhone: defaultSupportPhone(),
    paymentInstructions: "",
  };
}

/** Merge a stored document over the defaults, field by field (fail-safe). */
export function mergeCrmSettings(stored: unknown): CrmSettings {
  const base = defaultCrmSettings();
  if (!stored || typeof stored !== "object") return base;
  const s = stored as Record<string, unknown>;
  const out: CrmSettings = { ...base, plans: { ...base.plans } };
  for (const k of ["trialDays", "trialPlan", "graceDays", "reminderDays", "supportPhone", "paymentInstructions"] as const) {
    const r = crmSettingsSchema.shape[k].safeParse(s[k]);
    if (r.success) (out as Record<string, unknown>)[k] = r.data;
  }
  const plans = (s.plans ?? {}) as Record<string, unknown>;
  for (const code of PLAN_CODES) {
    const r = planSchema.safeParse(plans[code]);
    if (r.success) out.plans[code] = r.data;
  }
  // An empty support number would leave clients with no way to reach VANNY.
  if (!out.supportPhone) out.supportPhone = defaultSupportPhone();
  return out;
}

export interface SettingsRead {
  settings: CrmSettings;
  /** false when migration 0021 is missing (defaults in use, not editable). */
  available: boolean;
  updatedAt: string | null;
}

/** Current settings; never throws for a missing table / grant (defaults). */
export async function readCrmSettings(db: AuthDb = getAuthDb()): Promise<SettingsRead> {
  try {
    const rows = await db
      .select({ value: platformSettings.value, updatedAt: platformSettings.updatedAt })
      .from(platformSettings)
      .where(eq(platformSettings.key, SETTINGS_KEY))
      .limit(1);
    return {
      settings: mergeCrmSettings(rows[0]?.value),
      available: true,
      updatedAt: rows[0]?.updatedAt.toISOString() ?? null,
    };
  } catch (e) {
    const code = sqlState(e);
    if (code === "42P01" || code === "42501") {
      return { settings: defaultCrmSettings(), available: false, updatedAt: null };
    }
    throw e;
  }
}

/** Plan catalog with the console prices applied. */
export function planCatalog(settings: CrmSettings): (PlanDef & { amountMinor: number; seats: number })[] {
  return PLAN_CODES.map((code) => ({
    ...PLATFORM_PLANS[code]!,
    amountMinor: settings.plans[code].amountMinor,
    seats: settings.plans[code].seats,
  }));
}

export function planFor(settings: CrmSettings, code: string): PlanDef | undefined {
  const base = PLATFORM_PLANS[code];
  if (!base) return undefined;
  const p = settings.plans[code as PlanCode];
  return { ...base, amountMinor: p.amountMinor, seats: p.seats };
}

/** Postgres SQLSTATE of an error (drizzle wraps the pg error in `cause`). */
export function sqlState(e: unknown): string | undefined {
  let cur: unknown = e;
  for (let i = 0; i < 4 && cur && typeof cur === "object"; i++) {
    const code = (cur as { code?: unknown }).code;
    if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) return code;
    cur = (cur as { cause?: unknown }).cause;
  }
  return undefined;
}
