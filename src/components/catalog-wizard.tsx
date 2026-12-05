"use client";

/**
 * 0022 — Multi-activity catalogue: the 6-step creation wizard (Owner/admin).
 *
 *   1. Activité   2. Catégorie   3. Type   4. Fiche métier   5. Prix & stock   6. Valider
 *
 * Simple for the merchant: only the fields of the chosen trade and item type
 * are shown; advanced fields sit in a collapsible block; required fields are
 * marked with *. Everything is created server-side in ONE transaction
 * (POST /api/catalog/items) — the browser never computes stock.
 */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  Check,
  ChevronDown,
  Layers,
  Plus,
  Sparkles,
  Trash2,
  Wand2,
} from "lucide-react";
import { ApiErrorText, Badge, Button, Card, Field, Input, Select, Spinner } from "@/components/ui";
import { getJson, postJson } from "@/lib/http-client";
import { toMinor, type Currency } from "@/lib/money";
import {
  SECTOR_TEMPLATES,
  SECTORS,
  fieldsFor,
  variantMatrix,
  variantNameFromAttributes,
  type CatalogItemType,
  type Sector,
  type TemplateField,
} from "@/lib/catalog-templates";
import { toMilli } from "@/lib/catalog-units";

export interface Activity {
  id: string;
  name: string;
  sector: Sector;
  isActive: boolean;
  productCount: number;
}
interface ActivitiesResponse {
  activities: Activity[];
  unclassifiedCount: number;
  suggestedSector: Sector;
}
interface Category {
  id: string;
  name: string;
  activityId: string | null;
}
interface Branch {
  id: string;
  name: string;
}
interface ProductLite {
  id: string;
  name: string;
  itemType: string;
  baseUnit: string;
  unit: string;
  unitFactor: number;
  kind: string;
}

type Attr = string | boolean;
interface PackagingDraft {
  label: string;
  contains: string;
  canSell: boolean;
  price: string;
  barcode: string;
}
interface RecipeDraft {
  productId: string;
  qty: string;
}

const STEPS = ["Activité", "Catégorie", "Type", "Fiche", "Prix & stock", "Valider"] as const;

function minorOrUndefined(value: string, currency: Currency): number | undefined {
  const v = value.trim().replace(",", ".");
  if (!v) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new Error(`Montant ${currency} invalide : « ${value} ».`);
  return toMinor(n, currency);
}

export function useActivities(enabled = true) {
  return useQuery({
    queryKey: ["catalog-activities"],
    queryFn: () => getJson<ActivitiesResponse>("/api/catalog/activities"),
    enabled,
  });
}

/** Activity manager (create from a trade template, rename, (de)activate). */
export function ActivitiesManager({ canEdit }: { canEdit: boolean }) {
  const qc = useQueryClient();
  const activities = useActivities();
  const [sector, setSector] = useState<Sector | "">("");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function create() {
    setBusy(true);
    setError("");
    try {
      const s = sector || activities.data?.suggestedSector || "general";
      await postJson("/api/catalog/activities", { sector: s, ...(name.trim() ? { name: name.trim() } : {}) });
      setName("");
      setSector("");
      await qc.invalidateQueries({ queryKey: ["catalog-activities"] });
      await qc.invalidateQueries({ queryKey: ["categories"] });
    } catch (e) {
      setError(e instanceof Error ? e.message : "Erreur");
    } finally {
      setBusy(false);
    }
  }

  async function toggle(a: Activity) {
    setError("");
    try {
      await postJson(`/api/catalog/activities/${a.id}`, { isActive: !a.isActive });
      await qc.invalidateQueries({ queryKey: ["catalog-activities"] });
    } catch (e) {
      setError(e instanceof Error ? e.message : "Erreur");
    }
  }

  const list = activities.data?.activities ?? [];
  return (
    <Card
      title="Activités de l'entreprise"
      subtitle="Ce que vous vendez : vêtements, boissons, médicaments, coiffure… Chaque activité a ses propres fiches."
      icon={Layers}
    >
      <ActivityVsBranchHint />
      {activities.isLoading ? (
        <div className="flex justify-center py-4"><Spinner /></div>
      ) : (
        <div className="space-y-4">
          {list.length === 0 ? (
            <p className="rounded-card bg-surface-inset p-3 text-sm text-muted-foreground">
              Aucune activité pour l’instant. Vos produits existants restent vendables tels quels
              {activities.data?.unclassifiedCount ? ` (${activities.data.unclassifiedCount} article(s) « sans activité »)` : ""}.
              Créez une activité pour profiter des fiches métier.
            </p>
          ) : (
            <ul className="grid gap-2 sm:grid-cols-2">
              {list.map((a) => (
                <li key={a.id} className="flex items-center justify-between gap-2 rounded-card border border-border p-3">
                  <div className="min-w-0">
                    <p className="truncate text-sm font-semibold">{a.name}</p>
                    <p className="text-xs text-muted-foreground">
                      {SECTOR_TEMPLATES[a.sector].shortLabel} · {a.productCount} article(s)
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    {!a.isActive && <Badge tone="warning">inactive</Badge>}
                    {canEdit && (
                      <Button variant="ghost" className="min-h-9 px-2 text-xs" onClick={() => toggle(a)}>
                        {a.isActive ? "Désactiver" : "Réactiver"}
                      </Button>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
          {canEdit && (
            <div className="grid gap-3 rounded-card border border-dashed border-border p-3 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
              <Field label="Métier">
                <Select value={sector} onChange={(e) => setSector(e.target.value as Sector | "")}>
                  <option value="">— {SECTOR_TEMPLATES[activities.data?.suggestedSector ?? "general"].label} (suggéré) —</option>
                  {SECTORS.map((s) => (
                    <option key={s} value={s}>{SECTOR_TEMPLATES[s].label}</option>
                  ))}
                </Select>
              </Field>
              <Field label="Nom (facultatif)">
                <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Ex. Boutique Mode Centre" />
              </Field>
              <Button onClick={create} loading={busy}>
                <Plus className="size-4" /> Ajouter
              </Button>
            </div>
          )}
          <ApiErrorText error={error || undefined} />
        </div>
      )}
    </Card>
  );
}

/** Plain-words difference between an ACTIVITY (what you sell) and a BRANCH (where you sell). */
function ActivityVsBranchHint() {
  return (
    <details className="group mb-3 rounded-card border border-info/30 bg-info-soft/60 p-3 text-sm">
      <summary className="flex cursor-pointer list-none items-center justify-between gap-2 font-semibold text-info">
        <span>Activité ou succursale : quelle différence ?</span>
        <ChevronDown className="size-4 transition-transform group-open:rotate-180" />
      </summary>
      <div className="mt-2 grid gap-2 sm:grid-cols-2">
        <p className="rounded-control bg-background p-2.5">
          <b>Activité = CE QUE vous vendez.</b><br />
          Ex. « VANNY VIP » (habillement), « Bar », « Pharmacie ». Elle décide des champs de la fiche
          (tailles et couleurs pour les habits, lots et péremption pour les médicaments…).
        </p>
        <p className="rounded-control bg-background p-2.5">
          <b>Succursale = OÙ vous vendez.</b><br />
          Ex. « GRADI FASHION » (votre boutique). Chaque succursale a son stock, sa caisse et ses vendeurs.
          Elle se gère dans <b>Succursales</b>.
        </p>
      </div>
      <p className="mt-2 text-xs text-muted-foreground">
        Une même activité peut être vendue dans plusieurs succursales, et une succursale peut vendre plusieurs activités.
      </p>
    </details>
  );
}

function AttributeInput({
  field,
  value,
  onChange,
  required,
}: {
  field: TemplateField;
  value: Attr | undefined;
  onChange: (v: Attr) => void;
  required: boolean;
}) {
  const label = `${field.label}${required ? " *" : ""}`;
  if (field.type === "boolean") {
    return (
      <label className="flex min-h-11 items-center gap-2 text-sm">
        <input type="checkbox" checked={value === true} onChange={(e) => onChange(e.target.checked)} className="size-4" />
        <span className="font-semibold">{field.label}</span>
        {field.hint && <span className="text-xs text-muted-foreground">— {field.hint}</span>}
      </label>
    );
  }
  if (field.type === "select") {
    return (
      <Field label={label} hint={field.hint}>
        <Select value={typeof value === "string" ? value : ""} onChange={(e) => onChange(e.target.value)}>
          <option value="">— choisir —</option>
          {field.options?.map((o) => (
            <option key={o} value={o}>{o}</option>
          ))}
        </Select>
      </Field>
    );
  }
  return (
    <Field label={label} hint={field.hint}>
      <Input
        inputMode={field.type === "number" ? "decimal" : undefined}
        value={typeof value === "string" ? value : ""}
        onChange={(e) => onChange(e.target.value)}
        placeholder={field.placeholder}
        maxLength={field.maxLength}
      />
    </Field>
  );
}

export function CatalogWizard({ onCreated }: { onCreated?: () => void }) {
  const qc = useQueryClient();
  const activities = useActivities();
  const categories = useQuery({ queryKey: ["categories"], queryFn: () => getJson<Category[]>("/api/categories") });
  const branches = useQuery({ queryKey: ["branches"], queryFn: () => getJson<Branch[]>("/api/branches") });

  const [step, setStep] = useState(0);
  // Keep the wizard in view when a step changes height (long pages on phones).
  const topRef = useRef<HTMLDivElement>(null);
  const firstRender = useRef(true);
  useEffect(() => {
    if (firstRender.current) {
      firstRender.current = false;
      return;
    }
    const el = topRef.current;
    if (el && el.getBoundingClientRect().top < 0) el.scrollIntoView({ behavior: "smooth", block: "start" });
  }, [step]);
  const [activityId, setActivityId] = useState("");
  const [categoryId, setCategoryId] = useState("");
  const [itemType, setItemType] = useState<CatalogItemType | "">("");
  const [name, setName] = useState("");
  const [attrs, setAttrs] = useState<Record<string, Attr>>({});
  const [showAdvanced, setShowAdvanced] = useState(false);
  // Variants
  const [axes, setAxes] = useState<Record<string, string[]>>({});
  const [axisInput, setAxisInput] = useState<Record<string, string>>({});
  const [variantQty, setVariantQty] = useState<Record<string, string>>({});
  // Service
  const [duration, setDuration] = useState("");
  const [commission, setCommission] = useState("");
  // Recipe
  const [recipe, setRecipe] = useState<RecipeDraft[]>([]);
  const [consume, setConsume] = useState(true);
  // Prices & stock
  const [unitPresetId, setUnitPresetId] = useState("");
  const [priceUsd, setPriceUsd] = useState("");
  const [priceCdf, setPriceCdf] = useState("");
  const [costCurrency, setCostCurrency] = useState<Currency>("CDF");
  const [cost, setCost] = useState("");
  const [barcode, setBarcode] = useState("");
  const [threshold, setThreshold] = useState("");
  const [packagings, setPackagings] = useState<PackagingDraft[]>([]);
  /** "" = automatic (the only branch if there is just one), "none" = stock later. */
  const [stockBranch, setStockBranch] = useState("");
  const onlyBranchId = branches.data?.length === 1 ? branches.data[0]!.id : "";
  const effectiveStockBranch = stockBranch === "none" ? "" : stockBranch || onlyBranchId;
  const [stockQty, setStockQty] = useState("");
  const [stockInPackaging, setStockInPackaging] = useState("");
  const [lotNumber, setLotNumber] = useState("");
  const [expiresOn, setExpiresOn] = useState("");

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState<string | null>(null);

  const activeActivities = (activities.data?.activities ?? []).filter((a) => a.isActive);
  const activity = activeActivities.find((a) => a.id === activityId);
  const tpl = activity ? SECTOR_TEMPLATES[activity.sector] : null;
  const fields = tpl && itemType ? fieldsFor(tpl.sector, itemType) : [];
  const essential = fields.filter((f) => f.group === "essential");
  const advanced = fields.filter((f) => f.group === "advanced");
  const unitPreset = tpl?.unitPresets.find((u) => u.id === unitPresetId) ?? tpl?.unitPresets[0];
  const isStocked = itemType === "simple" || itemType === "variant" || itemType === "batch";
  const activityCategories = (categories.data ?? []).filter((c) => c.activityId === activityId);

  const products = useQuery({
    queryKey: ["products-for-recipe", activityId],
    queryFn: () => getJson<ProductLite[]>(`/api/products?activityId=${activityId}`),
    enabled: itemType === "recipe" && !!activityId,
  });
  const ingredients = (products.data ?? []).filter((p) => p.kind === "product" && p.itemType === "simple");

  const combos = useMemo(() => variantMatrix(axes), [axes]);
  const comboKey = (c: Record<string, string>) => JSON.stringify(c);

  function reset() {
    setStep(0);
    setCategoryId("");
    setItemType("");
    setName("");
    setAttrs({});
    setAxes({});
    setAxisInput({});
    setVariantQty({});
    setDuration("");
    setCommission("");
    setRecipe([]);
    setConsume(true);
    setUnitPresetId("");
    setPriceUsd("");
    setPriceCdf("");
    setCost("");
    setBarcode("");
    setThreshold("");
    setPackagings([]);
    setStockQty("");
    setStockInPackaging("");
    setLotNumber("");
    setExpiresOn("");
    setError("");
  }

  /** Typed values: "jaune" or several at once "39, 40 ; 41". */
  function splitValues(raw: string): string[] {
    return raw.split(/[,;]+/).map((x) => x.trim()).filter((x) => x.length > 0).map((x) => x.slice(0, 40));
  }
  function mergeAxes(base: Record<string, string[]>, axisId: string, values: string[]): Record<string, string[]> {
    const cur = base[axisId] ?? [];
    const add = values.filter((v) => !cur.some((c) => c.toLowerCase() === v.toLowerCase()));
    return add.length ? { ...base, [axisId]: [...cur, ...add] } : base;
  }
  function addAxisValue(axisId: string, raw?: string) {
    const values = splitValues(raw ?? axisInput[axisId] ?? "");
    if (values.length === 0) return;
    setAxes((prev) => mergeAxes(prev, axisId, values));
    if (raw === undefined) setAxisInput((prev) => ({ ...prev, [axisId]: "" }));
  }
  /** A value typed but not yet added (no Enter on the phone) is never lost: it is added on "Suivant". */
  function flushPendingAxes(): Record<string, string[]> {
    let merged = axes;
    for (const [axisId, raw] of Object.entries(axisInput)) merged = mergeAxes(merged, axisId, splitValues(raw));
    if (merged !== axes) setAxes(merged);
    if (Object.values(axisInput).some((v) => v.trim())) setAxisInput({});
    return merged;
  }
  function removeAxisValue(axisId: string, v: string) {
    setAxes((prev) => ({ ...prev, [axisId]: (prev[axisId] ?? []).filter((x) => x !== v) }));
  }

  /** Client-side guard per step (the server re-validates everything). */
  function stepError(s: number, comboCount = combos.length): string {
    if (s === 0 && !activity) return "Choisissez une activité.";
    if (s === 2 && !itemType) return "Choisissez le type d'article.";
    if (s === 3) {
      if (!name.trim()) return "Le nom est obligatoire.";
      const missing = fields.find((f) => f.requiredFor?.includes(itemType as CatalogItemType) && (attrs[f.id] === undefined || attrs[f.id] === ""));
      if (missing) return `« ${missing.label} » est obligatoire.`;
      if (itemType === "variant" && comboCount === 0) return "Ajoutez au moins une taille, pointure ou couleur.";
      if (itemType === "recipe" && recipe.some((r) => !r.productId || !(Number(r.qty) > 0))) return "Complétez chaque ingrédient (article + quantité).";
    }
    if (s === 4) {
      if (!priceUsd.trim() && !priceCdf.trim()) return "Indiquez au moins un prix de vente (USD ou CDF).";
      if (itemType === "batch" && stockQty.trim() && (!lotNumber.trim() || !expiresOn)) return "Lot et date de péremption obligatoires pour le stock initial.";
      if (stockQty.trim() && !effectiveStockBranch) return "Choisissez la succursale (boutique) où ranger ce stock initial.";
      if (itemType === "variant") {
        const qs = Object.entries(variantQty).filter(([k, q]) => q.trim() && combos.some((c) => comboKey(c) === k)).map(([, q]) => q.trim());
        if (qs.some((q) => !/^\d+$/.test(q))) return "Quantité invalide : écrivez un nombre entier (ex. 6).";
        if (qs.some((q) => Number(q) > 0) && !effectiveStockBranch) return "Choisissez la succursale (boutique) où ranger ces quantités, sinon elles seraient perdues.";
      }
      if (stockQty.trim() && toMilli(stockQty) === null) return "Quantité initiale invalide (3 décimales max).";
    }
    return "";
  }

  function next() {
    const pendingAxes = step === 3 && itemType === "variant" ? flushPendingAxes() : axes;
    const err = stepError(step, variantMatrix(pendingAxes).length);
    if (err) {
      setError(err);
      return;
    }
    setError("");
    setStep((s) => Math.min(s + 1, STEPS.length - 1));
  }

  function buildPayload() {
    if (!activity || !itemType || !tpl) throw new Error("Assistant incomplet.");
    const attributes: Record<string, string | number | boolean> = {};
    for (const f of fields) {
      const v = attrs[f.id];
      if (v === undefined || v === "" || v === false) continue;
      attributes[f.id] = f.type === "number" && typeof v === "string" ? Number(v.replace(",", ".")) : v;
    }
    const prices: { USD?: number; CDF?: number } = {};
    const usd = minorOrUndefined(priceUsd, "USD");
    const cdf = minorOrUndefined(priceCdf, "CDF");
    if (usd !== undefined) prices.USD = usd;
    if (cdf !== undefined) prices.CDF = cdf;
    const costMinor = minorOrUndefined(cost, costCurrency);
    const payload: Record<string, unknown> = {
      activityId: activity.id,
      itemType,
      name: name.trim(),
      prices,
      ...(categoryId ? { categoryId } : {}),
      ...(Object.keys(attributes).length ? { attributes } : {}),
      ...(barcode.trim() ? { barcode: barcode.trim() } : {}),
      ...(threshold.trim() ? { lowStockThreshold: Number(threshold) } : {}),
      ...(costMinor !== undefined ? (costCurrency === "USD" ? { costUsdMinor: costMinor } : { costCdfMinor: costMinor }) : {}),
    };
    if (unitPreset && itemType !== "service") {
      payload.unit = unitPreset.unit;
      payload.baseUnit = unitPreset.baseUnit;
      payload.unitFactor = unitPreset.unitFactor;
    }
    if (itemType === "service") {
      payload.service = {
        ...(duration.trim() ? { durationMinutes: Number(duration) } : {}),
        ...(commission.trim() ? { commissionBps: Math.round(Number(commission.replace(",", ".")) * 100) } : {}),
      };
    }
    if (itemType === "recipe") {
      payload.recipe = {
        consume,
        components: recipe.map((r) => {
          const p = ingredients.find((i) => i.id === r.productId);
          const milli = toMilli(r.qty);
          if (!p || milli === null) throw new Error("Ingrédient invalide.");
          // Quantity typed in the ingredient's SALE unit (kg) → base unit (g).
          const qtyBase = Math.round((milli * (p.unitFactor || 1)) / 1000);
          if (qtyBase < 1) throw new Error(`Quantité trop petite pour « ${p.name} ».`);
          return { productId: p.id, qtyBase };
        }),
      };
    }
    if (packagings.length && isStocked) {
      payload.packagings = packagings.map((k) => {
        const price = k.canSell ? minorOrUndefined(k.price, priceCdf.trim() ? "CDF" : "USD") : undefined;
        return {
          label: k.label.trim(),
          contains: k.contains.trim(),
          canSell: k.canSell,
          ...(k.barcode.trim() ? { barcode: k.barcode.trim() } : {}),
          ...(price !== undefined ? (priceCdf.trim() ? { priceCdfMinor: price } : { priceUsdMinor: price }) : {}),
        };
      });
    }
    if (itemType === "variant") {
      payload.variants = combos.map((c) => {
        const q = variantQty[comboKey(c)]?.trim();
        return { attributes: c, ...(q ? { initialQty: Number(q) } : {}) };
      });
      if (effectiveStockBranch) payload.initialStock = { branchId: effectiveStockBranch };
    } else if (isStocked && stockQty.trim() && effectiveStockBranch) {
      const idx = stockInPackaging === "" ? undefined : Number(stockInPackaging);
      payload.initialStock = {
        branchId: effectiveStockBranch,
        qty: stockQty.trim(),
        ...(idx !== undefined ? { packagingIndex: idx } : {}),
        ...(itemType === "batch" ? { lot: { lotNumber: lotNumber.trim(), expiresOn } } : {}),
      };
    }
    return payload;
  }

  async function submit() {
    setBusy(true);
    setError("");
    try {
      const payload = buildPayload();
      const res = await postJson<{ id: string }>("/api/catalog/items", payload);
      setDone(res.id);
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["products"] }),
        qc.invalidateQueries({ queryKey: ["catalog-activities"] }),
        qc.invalidateQueries({ queryKey: ["stock-positions"] }),
        qc.invalidateQueries({ queryKey: ["products-stock"] }),
      ]);
      onCreated?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Erreur");
    } finally {
      setBusy(false);
    }
  }

  if (activities.isLoading) {
    return <Card title="Nouvel article" icon={Wand2}><div className="flex justify-center py-6"><Spinner /></div></Card>;
  }

  if (done) {
    return (
      <Card title="Nouvel article" icon={Wand2}>
        <div className="space-y-3 text-center">
          <span className="mx-auto flex size-12 items-center justify-center rounded-full bg-success-soft text-success">
            <Check className="size-6" />
          </span>
          <p className="text-sm font-semibold">« {name} » est créé{isStocked && (stockQty || itemType === "variant") ? " et son stock initial est enregistré" : ""}.</p>
          <Button onClick={() => { setDone(null); reset(); }}>
            <Plus className="size-4" /> Créer un autre article
          </Button>
        </div>
      </Card>
    );
  }

  return (
    <div ref={topRef} className="scroll-mt-4">
    <Card
      title="Nouvel article (assistant)"
      subtitle="Six étapes courtes : seuls les champs utiles à votre métier sont affichés."
      icon={Wand2}
    >
      {/* Stepper */}
      <ol className="mb-4 flex flex-wrap gap-1.5" aria-label="Étapes">
        {STEPS.map((label, i) => (
          <li key={label}>
            <button
              type="button"
              disabled={i > step}
              onClick={() => i < step && setStep(i)}
              className={`flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-semibold ${
                i === step ? "bg-primary text-white" : i < step ? "bg-primary-soft text-primary" : "bg-surface-inset text-muted-foreground"
              }`}
            >
              <span className="tabular-nums">{i + 1}</span> {label}
            </button>
          </li>
        ))}
      </ol>

      <div className="space-y-4">
        {/* STEP 1 — Activity */}
        {step === 0 && (
          activeActivities.length === 0 ? (
            <p className="rounded-card bg-warning-soft p-3 text-sm text-warning">
              Créez d’abord une activité (bloc « Activités de l’entreprise » ci-dessus).
            </p>
          ) : (
            <div className="grid gap-2 sm:grid-cols-2">
              {activeActivities.map((a) => {
                const t = SECTOR_TEMPLATES[a.sector];
                const selected = a.id === activityId;
                return (
                  <button
                    key={a.id}
                    type="button"
                    onClick={() => { setActivityId(a.id); setCategoryId(""); setItemType(t.defaultItemType); setAttrs({}); setUnitPresetId(""); }}
                    className={`rounded-card border p-3 text-left transition-colors ${selected ? "border-primary bg-primary-faint" : "border-border hover:bg-surface"}`}
                  >
                    <p className="text-sm font-bold">{a.name}</p>
                    <p className="text-xs text-muted-foreground">{t.description}</p>
                  </button>
                );
              })}
            </div>
          )
        )}

        {/* STEP 2 — Category (filtered by activity) */}
        {step === 1 && (
          <Field label="Catégorie" hint="Seules les catégories de cette activité sont proposées. Facultatif.">
            <Select value={categoryId} onChange={(e) => setCategoryId(e.target.value)}>
              <option value="">— sans catégorie —</option>
              {activityCategories.map((c) => (
                <option key={c.id} value={c.id}>{c.name}</option>
              ))}
            </Select>
          </Field>
        )}

        {/* STEP 3 — Item type */}
        {step === 2 && tpl && (
          <div className="grid gap-2">
            {tpl.itemTypes.map((t) => (
              <button
                key={t.type}
                type="button"
                onClick={() => { setItemType(t.type); setAttrs({}); }}
                className={`rounded-card border p-3 text-left ${itemType === t.type ? "border-primary bg-primary-faint" : "border-border hover:bg-surface"}`}
              >
                <p className="text-sm font-bold">{t.label}</p>
                <p className="text-xs text-muted-foreground">{t.hint}</p>
              </button>
            ))}
          </div>
        )}

        {/* STEP 4 — Trade form */}
        {step === 3 && tpl && itemType && (
          <div className="space-y-3">
            <Field label="Nom de l'article *">
              <Input value={name} onChange={(e) => setName(e.target.value)} placeholder={tpl.namePlaceholder} maxLength={120} />
            </Field>
            <div className="grid gap-3 sm:grid-cols-2">
              {essential.map((f) => (
                <AttributeInput
                  key={f.id}
                  field={f}
                  value={attrs[f.id]}
                  required={!!f.requiredFor?.includes(itemType)}
                  onChange={(v) => setAttrs((p) => ({ ...p, [f.id]: v }))}
                />
              ))}
            </div>
            {advanced.length > 0 && (
              <div className="rounded-card border border-border">
                <button type="button" onClick={() => setShowAdvanced((v) => !v)} className="flex w-full items-center justify-between p-3 text-sm font-semibold">
                  Champs avancés ({advanced.length})
                  <ChevronDown className={`size-4 transition-transform ${showAdvanced ? "rotate-180" : ""}`} />
                </button>
                {showAdvanced && (
                  <div className="grid gap-3 border-t border-border p-3 sm:grid-cols-2">
                    {advanced.map((f) => (
                      <AttributeInput
                        key={f.id}
                        field={f}
                        value={attrs[f.id]}
                        required={!!f.requiredFor?.includes(itemType)}
                        onChange={(v) => setAttrs((p) => ({ ...p, [f.id]: v }))}
                      />
                    ))}
                  </div>
                )}
              </div>
            )}

            {itemType === "variant" && (
              <div className="space-y-3 rounded-card border border-border p-3">
                <p className="text-sm font-bold">Tailles, pointures, couleurs</p>
                <p className="text-xs text-muted-foreground">
                  Touchez une valeur pour la choisir (elle devient bleue ✓). Une valeur absente ? Écrivez-la puis touchez <b>+</b>.
                </p>
                {tpl.variantAxes.map((axis) => {
                  const chosen = axes[axis.id] ?? [];
                  const custom = chosen.filter((v) => !axis.suggestions.includes(v));
                  const pending = (axisInput[axis.id] ?? "").trim();
                  return (
                    <div key={axis.id} className="space-y-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <p className="text-xs font-semibold text-muted-foreground">
                          {axis.label} {chosen.length > 0 && <span className="text-primary">· {chosen.length} choisie(s)</span>}
                        </p>
                        {chosen.length > 0 && (
                          <button type="button" onClick={() => setAxes((p) => ({ ...p, [axis.id]: [] }))} className="text-xs font-semibold text-muted-foreground underline-offset-2 hover:underline">
                            Tout retirer
                          </button>
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        {[...axis.suggestions, ...custom].map((s) => {
                          const on = chosen.includes(s);
                          return (
                            <button
                              key={s}
                              type="button"
                              aria-pressed={on}
                              onClick={() => (on ? removeAxisValue(axis.id, s) : addAxisValue(axis.id, s))}
                              className={`inline-flex min-h-9 items-center gap-1 rounded-full border px-3 py-1.5 text-sm font-semibold transition active:scale-95 ${on ? "border-primary bg-primary text-white shadow-sm" : "border-border bg-background hover:border-primary/50"}`}
                            >
                              {on && <Check className="size-3.5" />}
                              {s}
                            </button>
                          );
                        })}
                        <span className="inline-flex items-center gap-1 rounded-full border border-dashed border-primary/50 bg-background py-0.5 pl-3 pr-0.5 focus-within:border-solid focus-within:border-primary focus-within:ring-2 focus-within:ring-primary/25">
                          <input
                            value={axisInput[axis.id] ?? ""}
                            onChange={(e) => setAxisInput((p) => ({ ...p, [axis.id]: e.target.value }))}
                            onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); addAxisValue(axis.id); } }}
                            onBlur={() => addAxisValue(axis.id)}
                            enterKeyHint="done"
                            placeholder={`Autre ${axis.label.toLowerCase()}…`}
                            aria-label={`Ajouter une autre valeur : ${axis.label}`}
                            className="w-28 bg-transparent py-1 text-sm outline-none focus-visible:outline-none"
                            maxLength={80}
                          />
                          <button
                            type="button"
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={() => addAxisValue(axis.id)}
                            disabled={!pending}
                            aria-label={`Ajouter ${pending || "la valeur"}`}
                            className="inline-flex size-8 items-center justify-center rounded-full bg-primary text-white transition active:scale-90 disabled:opacity-35"
                          >
                            <Plus className="size-4" />
                          </button>
                        </span>
                      </div>
                    </div>
                  );
                })}
                {combos.length > 0 && (
                  <p className="text-xs text-muted-foreground">
                    <Sparkles className="mr-1 inline size-3" />
                    {combos.length} combinaison(s) — chacune aura son propre stock. Quantités à l’étape suivante.
                  </p>
                )}
              </div>
            )}

            {itemType === "service" && (
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label="Durée (minutes)" hint="Aucun stock n'est jamais créé pour un service.">
                  <Input inputMode="numeric" value={duration} onChange={(e) => setDuration(e.target.value)} placeholder="45" />
                </Field>
                <Field label="Commission du coiffeur / praticien (%)">
                  <Input inputMode="decimal" value={commission} onChange={(e) => setCommission(e.target.value)} placeholder="15" />
                </Field>
              </div>
            )}

            {itemType === "recipe" && (
              <div className="space-y-2 rounded-card border border-border p-3">
                <p className="text-sm font-bold">Ingrédients (par portion)</p>
                {ingredients.length === 0 && (
                  <p className="text-xs text-muted-foreground">Créez d’abord les ingrédients (articles simples de cette activité, ex. Viande au kg).</p>
                )}
                {recipe.map((r, i) => {
                  const p = ingredients.find((x) => x.id === r.productId);
                  return (
                    <div key={i} className="grid grid-cols-[1fr_7rem_auto] items-end gap-2">
                      <Select value={r.productId} onChange={(e) => setRecipe((rs) => rs.map((x, j) => (j === i ? { ...x, productId: e.target.value } : x)))}>
                        <option value="">— ingrédient —</option>
                        {ingredients.map((x) => (
                          <option key={x.id} value={x.id}>{x.name}</option>
                        ))}
                      </Select>
                      <Input inputMode="decimal" value={r.qty} onChange={(e) => setRecipe((rs) => rs.map((x, j) => (j === i ? { ...x, qty: e.target.value } : x)))} placeholder={p ? `en ${p.unit}` : "qté"} />
                      <Button variant="ghost" className="px-2" onClick={() => setRecipe((rs) => rs.filter((_, j) => j !== i))} aria-label="Retirer">
                        <Trash2 className="size-4" />
                      </Button>
                    </div>
                  );
                })}
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Button variant="soft" className="min-h-9" onClick={() => setRecipe((rs) => [...rs, { productId: "", qty: "" }])} disabled={ingredients.length === 0}>
                    <Plus className="size-4" /> Ingrédient
                  </Button>
                  <label className="flex items-center gap-2 text-xs">
                    <input type="checkbox" checked={consume} onChange={(e) => setConsume(e.target.checked)} className="size-4" />
                    Déduire les ingrédients du stock à chaque vente
                  </label>
                </div>
                <p className="text-xs text-muted-foreground">Quantités dans l’unité de vente de l’ingrédient (ex. 0,2 kg de viande, 1 pain).</p>
              </div>
            )}
          </div>
        )}

        {/* STEP 5 — Prices & stock */}
        {step === 4 && tpl && itemType && (
          <div className="space-y-3">
            {itemType !== "service" && tpl.unitPresets.length > 1 && (
              <Field label="Vendu…" hint={unitPreset && unitPreset.unitFactor > 1 ? `Stock tenu en ${unitPreset.baseUnit} : conversion exacte, ventes décimales acceptées (ex. 1,5 ${unitPreset.unit}).` : undefined}>
                <Select value={unitPreset?.id ?? ""} onChange={(e) => setUnitPresetId(e.target.value)}>
                  {tpl.unitPresets.map((u) => (
                    <option key={u.id} value={u.id}>{u.label}</option>
                  ))}
                </Select>
              </Field>
            )}
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label={`Prix de vente CDF${unitPreset && itemType !== "service" ? ` / ${unitPreset.unit}` : ""}`} hint="Au moins un des deux prix. USD et CDF restent séparés.">
                <Input inputMode="decimal" value={priceCdf} onChange={(e) => setPriceCdf(e.target.value)} placeholder="2500" />
              </Field>
              <Field label={`Prix de vente USD${unitPreset && itemType !== "service" ? ` / ${unitPreset.unit}` : ""}`}>
                <Input inputMode="decimal" value={priceUsd} onChange={(e) => setPriceUsd(e.target.value)} placeholder="1.50" />
              </Field>
              {itemType !== "service" && itemType !== "recipe" && (
                <>
                  <Field label="Prix d'achat (coût unitaire)">
                    <div className="grid grid-cols-[1fr_6rem] gap-2">
                      <Input inputMode="decimal" value={cost} onChange={(e) => setCost(e.target.value)} placeholder="1600" />
                      <Select value={costCurrency} onChange={(e) => setCostCurrency(e.target.value as Currency)}>
                        <option value="CDF">CDF</option>
                        <option value="USD">USD</option>
                      </Select>
                    </div>
                  </Field>
                  {itemType !== "variant" && (
                    <Field label="Code-barres" hint="Unique dans l'entreprise (vérifié par le serveur).">
                      <Input value={barcode} onChange={(e) => setBarcode(e.target.value)} placeholder="Scanner ou saisir" />
                    </Field>
                  )}
                  <Field label="Seuil de stock bas">
                    <Input inputMode="numeric" value={threshold} onChange={(e) => setThreshold(e.target.value)} placeholder="10" />
                  </Field>
                </>
              )}
            </div>

            {isStocked && (
              <div className="space-y-2 rounded-card border border-border p-3">
                <p className="text-sm font-bold">Conditionnements d’achat (casier, carton, sac…)</p>
                {packagings.map((k, i) => (
                  <div key={i} className="grid gap-2 sm:grid-cols-[1fr_6rem_auto_7rem_auto] sm:items-center">
                    <Input value={k.label} onChange={(e) => setPackagings((ps) => ps.map((x, j) => (j === i ? { ...x, label: e.target.value } : x)))} placeholder="casier" />
                    <Input inputMode="decimal" value={k.contains} onChange={(e) => setPackagings((ps) => ps.map((x, j) => (j === i ? { ...x, contains: e.target.value } : x)))} placeholder={`= ? ${unitPreset?.unit ?? ""}`} />
                    <label className="flex items-center gap-1.5 text-xs">
                      <input type="checkbox" checked={k.canSell} onChange={(e) => setPackagings((ps) => ps.map((x, j) => (j === i ? { ...x, canSell: e.target.checked } : x)))} className="size-4" />
                      vendable
                    </label>
                    <Input inputMode="decimal" disabled={!k.canSell} value={k.price} onChange={(e) => setPackagings((ps) => ps.map((x, j) => (j === i ? { ...x, price: e.target.value } : x)))} placeholder="prix" />
                    <Button variant="ghost" className="px-2" onClick={() => setPackagings((ps) => ps.filter((_, j) => j !== i))} aria-label="Retirer">
                      <Trash2 className="size-4" />
                    </Button>
                  </div>
                ))}
                <div className="flex flex-wrap gap-1.5">
                  {tpl.packagingPresets.map((p) => (
                    <button
                      key={p.label}
                      type="button"
                      onClick={() => setPackagings((ps) => [...ps, { label: p.label, contains: String(p.contains), canSell: false, price: "", barcode: "" }])}
                      className="rounded-full border border-border px-2.5 py-1 text-xs font-semibold hover:bg-surface"
                      title={p.hint}
                    >
                      + {p.label} ({p.contains} {unitPreset?.unit})
                    </button>
                  ))}
                  <button type="button" onClick={() => setPackagings((ps) => [...ps, { label: "", contains: "", canSell: false, price: "", barcode: "" }])} className="rounded-full border border-dashed border-border px-2.5 py-1 text-xs">
                    + autre
                  </button>
                </div>
              </div>
            )}

            {isStocked && (
              <div className="space-y-3 rounded-card border border-border p-3">
                <p className="text-sm font-bold">Stock initial (facultatif)</p>
                <Field label="Succursale">
                  <Select value={effectiveStockBranch || "none"} onChange={(e) => setStockBranch(e.target.value)}>
                    <option value="none">— aucune (stock plus tard) —</option>
                    {(branches.data ?? []).map((b) => (
                      <option key={b.id} value={b.id}>{b.name}</option>
                    ))}
                  </Select>
                </Field>
                {itemType === "variant" ? (
                  <div className="grid gap-2 sm:grid-cols-2">
                    {combos.map((c) => (
                      <label key={comboKey(c)} className="flex items-center justify-between gap-2 rounded-control border border-border px-3 py-1.5 text-sm">
                        <span className="font-semibold">{variantNameFromAttributes(c, tpl.variantAxes.map((a) => a.id))}</span>
                        <input
                          inputMode="numeric"
                          value={variantQty[comboKey(c)] ?? ""}
                          onChange={(e) => setVariantQty((p) => ({ ...p, [comboKey(c)]: e.target.value }))}
                          placeholder="0"
                          className="w-16 rounded-control border border-border bg-surface-raised px-2 py-1 text-right"
                        />
                      </label>
                    ))}
                  </div>
                ) : (
                  <div className="grid gap-3 sm:grid-cols-2">
                    <Field label="Quantité">
                      <div className="grid grid-cols-[1fr_8rem] gap-2">
                        <Input inputMode="decimal" value={stockQty} onChange={(e) => setStockQty(e.target.value)} placeholder="10" />
                        <Select value={stockInPackaging} onChange={(e) => setStockInPackaging(e.target.value)}>
                          <option value="">{unitPreset?.unit ?? "unité"}</option>
                          {packagings.map((k, i) => k.label.trim() && (
                            <option key={i} value={String(i)}>{k.label}</option>
                          ))}
                        </Select>
                      </div>
                    </Field>
                    {itemType === "batch" && (
                      <>
                        <Field label="N° de lot *">
                          <Input value={lotNumber} onChange={(e) => setLotNumber(e.target.value)} placeholder="L2026-11" />
                        </Field>
                        <Field label="Date de péremption *">
                          <Input type="date" value={expiresOn} onChange={(e) => setExpiresOn(e.target.value)} />
                        </Field>
                      </>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* STEP 6 — Review */}
        {step === 5 && tpl && itemType && (
          <dl className="grid gap-2 rounded-card bg-surface-inset p-3 text-sm sm:grid-cols-2">
            <div><dt className="text-xs text-muted-foreground">Activité</dt><dd className="font-semibold">{activity?.name}</dd></div>
            <div><dt className="text-xs text-muted-foreground">Catégorie</dt><dd className="font-semibold">{activityCategories.find((c) => c.id === categoryId)?.name ?? "—"}</dd></div>
            <div><dt className="text-xs text-muted-foreground">Type</dt><dd className="font-semibold">{tpl.itemTypes.find((t) => t.type === itemType)?.label}</dd></div>
            <div><dt className="text-xs text-muted-foreground">Nom</dt><dd className="font-semibold">{name}</dd></div>
            <div><dt className="text-xs text-muted-foreground">Prix</dt><dd className="font-semibold">{[priceCdf && `${priceCdf} CDF`, priceUsd && `${priceUsd} USD`].filter(Boolean).join(" · ")}{itemType !== "service" && unitPreset ? ` / ${unitPreset.unit}` : ""}</dd></div>
            {itemType === "variant" && <div><dt className="text-xs text-muted-foreground">Variantes</dt><dd className="font-semibold">{combos.length}</dd></div>}
            {packagings.length > 0 && <div><dt className="text-xs text-muted-foreground">Conditionnements</dt><dd className="font-semibold">{packagings.map((k) => `1 ${k.label} = ${k.contains} ${unitPreset?.unit ?? ""}`).join(" · ")}</dd></div>}
            {isStocked && effectiveStockBranch && <div><dt className="text-xs text-muted-foreground">Stock initial</dt><dd className="font-semibold">{(branches.data ?? []).find((b) => b.id === effectiveStockBranch)?.name}{stockQty ? ` · ${stockQty} ${stockInPackaging !== "" ? packagings[Number(stockInPackaging)]?.label : unitPreset?.unit ?? ""}` : ""}{lotNumber ? ` · lot ${lotNumber}` : ""}</dd></div>}
            {itemType === "recipe" && <div><dt className="text-xs text-muted-foreground">Recette</dt><dd className="font-semibold">{recipe.length} ingrédient(s) · {consume ? "déduits à la vente" : "non déduits"}</dd></div>}
          </dl>
        )}

        <ApiErrorText error={error || undefined} />

        <div className="flex items-center justify-between gap-2">
          <Button variant="outline" onClick={() => { setError(""); setStep((s) => Math.max(0, s - 1)); }} disabled={step === 0 || busy}>
            <ArrowLeft className="size-4" /> Retour
          </Button>
          {step < STEPS.length - 1 ? (
            <Button onClick={next} disabled={activeActivities.length === 0}>
              Suivant <ArrowRight className="size-4" />
            </Button>
          ) : (
            <Button onClick={submit} loading={busy}>
              <Check className="size-4" /> Créer l’article
            </Button>
          )}
        </div>
      </div>
    </Card>
    </div>
  );
}
