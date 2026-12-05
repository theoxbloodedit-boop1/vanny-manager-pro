/**
 * 0022 — SECTOR TEMPLATES for the multi-activity catalogue.
 *
 * One catalogue engine, specialised forms. A template is TYPED CODE (not
 * free JSON in the database): it lists the item types a trade may create, the
 * descriptive fields of its form (id, label, type, required, options, hint,
 * essential/advanced group, order), suggested units/packagings and default
 * categories.
 *
 * Only DESCRIPTIVE attributes (brand, dosage, volume…) are stored in
 * `products.attributes`. Critical data — lots, expiry dates, quantities,
 * conversions, variants, prices, costs, recipes — always live in typed columns
 * (ADR-0009: core + extensions, no fake readiness).
 *
 * Pure module: shared by the server (validation) and the client (forms).
 */

export type Sector = "clothing" | "bar_restaurant" | "pharmacy" | "salon" | "grocery" | "general";
export type CatalogItemType = "simple" | "variant" | "batch" | "service" | "recipe";

export const SECTORS: readonly Sector[] = [
  "clothing",
  "bar_restaurant",
  "pharmacy",
  "salon",
  "grocery",
  "general",
];

export type FieldType = "text" | "number" | "select" | "boolean";

export interface TemplateField {
  id: string;
  label: string;
  type: FieldType;
  /** Required for these item types (empty / absent = optional). */
  requiredFor?: readonly CatalogItemType[];
  /** Shown only for these item types (absent = all types of the template). */
  appliesTo?: readonly CatalogItemType[];
  options?: readonly string[];
  hint?: string;
  placeholder?: string;
  group: "essential" | "advanced";
  maxLength?: number;
  min?: number;
  max?: number;
}

export interface ItemTypeOption {
  type: CatalogItemType;
  label: string;
  hint: string;
}

/** A preset "how do you sell it?" → sale unit, base unit and factor. */
export interface UnitPreset {
  id: string;
  label: string;
  unit: string;
  baseUnit: string;
  unitFactor: number;
  /** Decimal quantities make sense (weight/volume). */
  decimal?: boolean;
}

/** Suggested packaging: "1 casier = 20 bouteilles" (contains × sale unit). */
export interface PackagingPreset {
  label: string;
  contains: number;
  hint?: string;
}

export interface VariantAxis {
  id: string;
  label: string;
  suggestions: readonly string[];
}

export interface SectorTemplate {
  sector: Sector;
  label: string;
  shortLabel: string;
  description: string;
  /** lucide-react icon name (resolved client-side). */
  icon: string;
  itemTypes: readonly ItemTypeOption[];
  defaultItemType: CatalogItemType;
  fields: readonly TemplateField[];
  unitPresets: readonly UnitPreset[];
  packagingPresets: readonly PackagingPreset[];
  variantAxes: readonly VariantAxis[];
  defaultCategories: readonly string[];
  /** Example product name shown as placeholder. */
  namePlaceholder: string;
}

const T_SIMPLE: ItemTypeOption = {
  type: "simple",
  label: "Article simple",
  hint: "Un seul article, un seul stock (ex. une bouteille de Primus).",
};
const T_VARIANT: ItemTypeOption = {
  type: "variant",
  label: "Avec tailles / couleurs",
  hint: "Chaque combinaison (ex. 42 · Noir) a son propre stock et son propre code-barres.",
};
const T_BATCH: ItemTypeOption = {
  type: "batch",
  label: "Avec lots et péremption",
  hint: "Stock suivi par lot : on vend d'abord le lot qui expire le plus tôt, les lots périmés sont bloqués.",
};
const T_RECIPE: ItemTypeOption = {
  type: "recipe",
  label: "Plat / recette",
  hint: "Le plat n'a pas de stock propre : sa vente peut consommer les ingrédients.",
};
const T_SERVICE: ItemTypeOption = {
  type: "service",
  label: "Service / prestation",
  hint: "Aucun stock : durée, prix, commission et personnel autorisé.",
};

const U_PIECE: UnitPreset = { id: "piece", label: "À la pièce", unit: "pièce", baseUnit: "pièce", unitFactor: 1 };

export const SECTOR_TEMPLATES: Record<Sector, SectorTemplate> = {
  clothing: {
    sector: "clothing",
    label: "Habillement & chaussures",
    shortLabel: "Habillement",
    description: "Vêtements, chaussures, accessoires — tailles, pointures et couleurs avec stock par variante.",
    icon: "Shirt",
    itemTypes: [T_VARIANT, T_SIMPLE],
    defaultItemType: "variant",
    fields: [
      { id: "marque", label: "Marque", type: "text", group: "essential", maxLength: 60, placeholder: "Nike, Zara…" },
      { id: "modele", label: "Modèle", type: "text", group: "essential", maxLength: 60, placeholder: "Air Max 90" },
      { id: "reference", label: "Référence fournisseur", type: "text", group: "advanced", maxLength: 60 },
      { id: "matiere", label: "Matière", type: "text", group: "advanced", maxLength: 60, placeholder: "Coton, cuir…" },
      { id: "genre", label: "Genre", type: "select", group: "advanced", options: ["Homme", "Femme", "Enfant", "Mixte"] },
      { id: "saison", label: "Saison / collection", type: "text", group: "advanced", maxLength: 40 },
    ],
    unitPresets: [U_PIECE, { id: "paire", label: "À la paire", unit: "paire", baseUnit: "paire", unitFactor: 1 }],
    packagingPresets: [{ label: "carton", contains: 12, hint: "Carton fournisseur (optionnel)" }],
    variantAxes: [
      { id: "taille", label: "Taille", suggestions: ["XS", "S", "M", "L", "XL", "XXL"] },
      { id: "pointure", label: "Pointure", suggestions: ["36", "37", "38", "39", "40", "41", "42", "43", "44", "45"] },
      { id: "couleur", label: "Couleur", suggestions: ["Noir", "Blanc", "Bleu", "Rouge", "Beige", "Marron"] },
    ],
    defaultCategories: ["Vêtements homme", "Vêtements femme", "Enfants", "Chaussures", "Accessoires"],
    namePlaceholder: "Basket Air Max 90",
  },
  bar_restaurant: {
    sector: "bar_restaurant",
    label: "Bar & restaurant",
    shortLabel: "Bar / Resto",
    description: "Boissons achetées en casiers/cartons et vendues à la bouteille, plats avec recettes.",
    icon: "Beer",
    itemTypes: [T_SIMPLE, T_RECIPE, T_SERVICE],
    defaultItemType: "simple",
    fields: [
      { id: "volume", label: "Format / volume", type: "text", group: "essential", appliesTo: ["simple"], maxLength: 20, placeholder: "65 cl", hint: "Contenance d'une unité vendue." },
      { id: "contenant", label: "Contenant", type: "select", group: "advanced", appliesTo: ["simple"], options: ["Bouteille", "Canette", "Fût", "Verre", "Sachet", "Autre"] },
      { id: "degre", label: "Degré d'alcool (%)", type: "number", group: "advanced", appliesTo: ["simple"], min: 0, max: 100 },
      { id: "preparation_min", label: "Temps de préparation (min)", type: "number", group: "advanced", appliesTo: ["recipe"], min: 0, max: 600 },
    ],
    unitPresets: [
      { id: "bouteille", label: "À la bouteille", unit: "bouteille", baseUnit: "bouteille", unitFactor: 1 },
      { id: "canette", label: "À la canette", unit: "canette", baseUnit: "canette", unitFactor: 1 },
      { id: "portion", label: "À la portion / au plat", unit: "portion", baseUnit: "portion", unitFactor: 1 },
      { id: "kg", label: "Au kg (stock en g) — ingrédient", unit: "kg", baseUnit: "g", unitFactor: 1000, decimal: true },
      { id: "litre", label: "Au litre (stock en ml) — ingrédient", unit: "L", baseUnit: "ml", unitFactor: 1000, decimal: true },
      U_PIECE,
    ],
    packagingPresets: [
      { label: "casier", contains: 20, hint: "1 casier = 20 bouteilles (ajustez : 12, 24…)" },
      { label: "carton", contains: 24 },
      { label: "pack", contains: 6 },
    ],
    variantAxes: [],
    defaultCategories: ["Bières", "Sucrés", "Eaux", "Spiritueux", "Plats", "Grillades", "Ingrédients"],
    namePlaceholder: "Primus 65 cl",
  },
  pharmacy: {
    sector: "pharmacy",
    label: "Pharmacie",
    shortLabel: "Pharmacie",
    description: "Médicaments suivis par lot avec date de péremption, FEFO et blocage des lots périmés.",
    icon: "Pill",
    itemTypes: [T_BATCH, T_SIMPLE],
    defaultItemType: "batch",
    fields: [
      { id: "dci", label: "DCI (nom générique)", type: "text", group: "essential", requiredFor: ["batch", "simple"], maxLength: 80, placeholder: "Paracétamol" },
      { id: "dosage", label: "Dosage", type: "text", group: "essential", requiredFor: ["batch"], maxLength: 40, placeholder: "500 mg" },
      { id: "forme", label: "Forme", type: "select", group: "essential", requiredFor: ["batch"], options: ["Comprimé", "Gélule", "Sirop", "Suspension", "Injectable", "Pommade", "Crème", "Gouttes", "Suppositoire", "Sachet", "Dispositif", "Autre"] },
      { id: "presentation", label: "Présentation", type: "text", group: "advanced", maxLength: 60, placeholder: "Boîte de 2 plaquettes de 10" },
      { id: "laboratoire", label: "Laboratoire", type: "text", group: "advanced", maxLength: 60 },
      { id: "classe", label: "Délivrance", type: "select", group: "advanced", options: ["Libre", "Sur ordonnance", "Contrôlé"], hint: "« Sur ordonnance » ou « Contrôlé » marque l'article comme réglementé." },
      { id: "conservation", label: "Conservation", type: "select", group: "advanced", options: ["Ambiante", "Au frais (2–8 °C)", "À l'abri de la lumière"] },
    ],
    unitPresets: [
      { id: "boite", label: "À la boîte", unit: "boîte", baseUnit: "boîte", unitFactor: 1 },
      { id: "plaquette", label: "À la plaquette", unit: "plaquette", baseUnit: "plaquette", unitFactor: 1 },
      { id: "flacon", label: "Au flacon", unit: "flacon", baseUnit: "flacon", unitFactor: 1 },
      { id: "comprime", label: "Au comprimé", unit: "comprimé", baseUnit: "comprimé", unitFactor: 1 },
      U_PIECE,
    ],
    packagingPresets: [
      { label: "carton", contains: 50, hint: "Carton grossiste (ex. 50 boîtes)" },
      { label: "boîte", contains: 10, hint: "Si vous vendez à la plaquette : 1 boîte = 10 plaquettes" },
    ],
    variantAxes: [],
    defaultCategories: ["Antalgiques", "Antibiotiques", "Antipaludéens", "Sirops", "Parapharmacie", "Matériel médical"],
    namePlaceholder: "Doliprane 500 mg",
  },
  salon: {
    sector: "salon",
    label: "Salon de coiffure & beauté",
    shortLabel: "Salon",
    description: "Prestations (durée, prix, commission, personnel) séparées des produits revendus.",
    icon: "Scissors",
    itemTypes: [T_SERVICE, T_SIMPLE],
    defaultItemType: "service",
    fields: [
      { id: "type_prestation", label: "Type de prestation", type: "select", group: "essential", appliesTo: ["service"], requiredFor: ["service"], options: ["Coiffure", "Tresses", "Barbier", "Soins visage", "Manucure / pédicure", "Maquillage", "Autre"] },
      { id: "marque", label: "Marque", type: "text", group: "essential", appliesTo: ["simple"], maxLength: 60 },
      { id: "contenance", label: "Contenance", type: "text", group: "essential", appliesTo: ["simple"], maxLength: 20, placeholder: "250 ml" },
    ],
    unitPresets: [
      { id: "prestation", label: "À la prestation", unit: "prestation", baseUnit: "prestation", unitFactor: 1 },
      U_PIECE,
      { id: "flacon", label: "Au flacon", unit: "flacon", baseUnit: "flacon", unitFactor: 1 },
    ],
    packagingPresets: [{ label: "carton", contains: 12 }],
    variantAxes: [],
    defaultCategories: ["Coiffure", "Tresses", "Barbier", "Soins", "Produits capillaires"],
    namePlaceholder: "Tresses africaines",
  },
  grocery: {
    sector: "grocery",
    label: "Alimentation & épicerie",
    shortLabel: "Épicerie",
    description: "Achat en sac/carton, vente au kg, au litre ou à la pièce ; périssables suivis par lot.",
    icon: "ShoppingBasket",
    itemTypes: [T_SIMPLE, T_BATCH],
    defaultItemType: "simple",
    fields: [
      { id: "marque", label: "Marque", type: "text", group: "essential", maxLength: 60 },
      { id: "origine", label: "Origine", type: "text", group: "advanced", maxLength: 60 },
      { id: "perissable", label: "Périssable", type: "boolean", group: "advanced", hint: "Cochez et choisissez « Avec lots » pour suivre les dates." },
      { id: "poids_variable", label: "Poids variable", type: "boolean", group: "advanced", hint: "Le vendeur saisit le poids pesé (ex. 1,235 kg)." },
    ],
    unitPresets: [
      U_PIECE,
      { id: "kg", label: "Au kg (stock en g)", unit: "kg", baseUnit: "g", unitFactor: 1000, decimal: true },
      { id: "litre", label: "Au litre (stock en ml)", unit: "L", baseUnit: "ml", unitFactor: 1000, decimal: true },
      { id: "paquet", label: "Au paquet", unit: "paquet", baseUnit: "paquet", unitFactor: 1 },
      { id: "bouteille", label: "À la bouteille", unit: "bouteille", baseUnit: "bouteille", unitFactor: 1 },
    ],
    packagingPresets: [
      { label: "sac", contains: 50, hint: "1 sac = 50 kg (si vendu au kg)" },
      { label: "carton", contains: 24 },
      { label: "paquet", contains: 10 },
    ],
    variantAxes: [],
    defaultCategories: ["Céréales & farines", "Huiles", "Conserves", "Boissons", "Produits frais", "Hygiène"],
    namePlaceholder: "Riz parfumé",
  },
  general: {
    sector: "general",
    label: "Commerce général",
    shortLabel: "Général",
    description: "Pour toute autre activité : articles simples, variantes, lots ou services.",
    icon: "Store",
    itemTypes: [T_SIMPLE, T_VARIANT, T_BATCH, T_SERVICE],
    defaultItemType: "simple",
    fields: [{ id: "marque", label: "Marque", type: "text", group: "essential", maxLength: 60 }],
    unitPresets: [
      U_PIECE,
      { id: "kg", label: "Au kg (stock en g)", unit: "kg", baseUnit: "g", unitFactor: 1000, decimal: true },
      { id: "litre", label: "Au litre (stock en ml)", unit: "L", baseUnit: "ml", unitFactor: 1000, decimal: true },
    ],
    packagingPresets: [{ label: "carton", contains: 12 }],
    variantAxes: [
      { id: "taille", label: "Taille", suggestions: ["S", "M", "L"] },
      { id: "couleur", label: "Couleur", suggestions: ["Noir", "Blanc"] },
    ],
    defaultCategories: [],
    namePlaceholder: "Nom de l'article",
  },
};

/** Fields of a template that apply to a given item type, ordered essential → advanced. */
export function fieldsFor(sector: Sector, itemType: CatalogItemType): TemplateField[] {
  const tpl = SECTOR_TEMPLATES[sector];
  return tpl.fields
    .filter((f) => !f.appliesTo || f.appliesTo.includes(itemType))
    .sort((a, b) => (a.group === b.group ? 0 : a.group === "essential" ? -1 : 1));
}

export function isItemTypeAllowed(sector: Sector, itemType: CatalogItemType): boolean {
  return SECTOR_TEMPLATES[sector].itemTypes.some((t) => t.type === itemType);
}

export type AttributeValue = string | number | boolean;

/**
 * Validate descriptive attributes against the template. Unknown keys are
 * REJECTED (no silent data loss); empty strings are dropped; numbers are
 * range-checked; selects must use a listed option.
 */
export function validateAttributes(
  sector: Sector,
  itemType: CatalogItemType,
  raw: Record<string, unknown> | undefined,
): { attributes: Record<string, AttributeValue>; errors: string[] } {
  const errors: string[] = [];
  const out: Record<string, AttributeValue> = {};
  const fields = fieldsFor(sector, itemType);
  const byId = new Map(fields.map((f) => [f.id, f]));
  const input = raw ?? {};

  for (const key of Object.keys(input)) {
    if (!byId.has(key)) errors.push(`Champ inconnu pour ce type d'article : « ${key} ».`);
  }

  for (const f of fields) {
    const v = input[f.id];
    const empty = v === undefined || v === null || (typeof v === "string" && v.trim() === "");
    if (empty) {
      if (f.requiredFor?.includes(itemType)) errors.push(`« ${f.label} » est obligatoire.`);
      continue;
    }
    switch (f.type) {
      case "text": {
        if (typeof v !== "string") { errors.push(`« ${f.label} » doit être un texte.`); break; }
        const s = v.trim();
        if (s.length > (f.maxLength ?? 120)) { errors.push(`« ${f.label} » est trop long.`); break; }
        out[f.id] = s;
        break;
      }
      case "number": {
        const n = typeof v === "number" ? v : typeof v === "string" ? Number(v.replace(",", ".")) : NaN;
        if (!Number.isFinite(n)) { errors.push(`« ${f.label} » doit être un nombre.`); break; }
        if ((f.min !== undefined && n < f.min) || (f.max !== undefined && n > f.max)) {
          errors.push(`« ${f.label} » doit être entre ${f.min ?? "-∞"} et ${f.max ?? "∞"}.`);
          break;
        }
        out[f.id] = n;
        break;
      }
      case "select": {
        if (typeof v !== "string" || !f.options?.includes(v)) {
          errors.push(`« ${f.label} » : valeur non proposée.`);
          break;
        }
        out[f.id] = v;
        break;
      }
      case "boolean": {
        if (typeof v !== "boolean") { errors.push(`« ${f.label} » doit être oui/non.`); break; }
        if (v) out[f.id] = true;
        break;
      }
    }
  }
  return { attributes: out, errors };
}

/** Variant display name from its attributes, in axis order: "42 · Noir". */
export function variantNameFromAttributes(attributes: Record<string, string>, axisOrder?: readonly string[]): string {
  const keys = axisOrder ? [...axisOrder, ...Object.keys(attributes).filter((k) => !axisOrder.includes(k))] : Object.keys(attributes);
  return keys
    .map((k) => attributes[k])
    .filter((v): v is string => typeof v === "string" && v.trim() !== "")
    .join(" · ");
}

/** Cartesian product of variant axes: {taille:[S,M], couleur:[Noir]} → 2 combos. */
export function variantMatrix(axes: Record<string, readonly string[]>): Array<Record<string, string>> {
  const entries = Object.entries(axes).filter(([, vals]) => vals.length > 0);
  let combos: Array<Record<string, string>> = [{}];
  for (const [axis, vals] of entries) {
    const next: Array<Record<string, string>> = [];
    for (const c of combos) for (const v of vals) next.push({ ...c, [axis]: v });
    combos = next;
  }
  return entries.length === 0 ? [] : combos;
}

/** Legacy `organizations.business_sector` → suggested activity sector. */
export function sectorFromBusinessSector(businessSector: string | null | undefined): Sector {
  switch (businessSector) {
    case "boutique":
      return "clothing";
    case "bar":
    case "restaurant":
      return "bar_restaurant";
    case "pharmacy":
      return "pharmacy";
    case "salon":
      return "salon";
    default:
      return "general";
  }
}
