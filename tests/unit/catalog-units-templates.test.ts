import { describe, expect, it } from "vitest";
import {
  baseToSaleUnits,
  daysUntil,
  formatQty,
  lineTotalMinor,
  milliToBase,
  packagingBreakdown,
  toMilli,
} from "../../src/lib/catalog-units";
import {
  SECTOR_TEMPLATES,
  SECTORS,
  fieldsFor,
  isItemTypeAllowed,
  sectorFromBusinessSector,
  validateAttributes,
  variantMatrix,
  variantNameFromAttributes,
} from "../../src/lib/catalog-templates";

describe("catalog-units — quantités exactes", () => {
  it("toMilli accepte la virgule et le point, 3 décimales max", () => {
    expect(toMilli("1,5")).toBe(1500);
    expect(toMilli("1.235")).toBe(1235);
    expect(toMilli(2)).toBe(2000);
    expect(toMilli(0.5)).toBe(500);
    expect(toMilli(" 48,5 ")).toBe(48500);
  });

  it("toMilli refuse négatif, zéro, 4 décimales, texte, notation scientifique", () => {
    for (const bad of ["0", "-1", "1.2345", "abc", "", "1e3", "1,2,3", 0, -2, 1e-7]) {
      expect(toMilli(bad as number | string)).toBeNull();
    }
  });

  it("milliToBase : conversion exacte vers l'unité de base, sinon null", () => {
    expect(milliToBase(1500, 1000)).toBe(1500); // 1,5 kg → 1 500 g
    expect(milliToBase(3000, 1)).toBe(3); // 3 bouteilles
    expect(milliToBase(10_000, 20)).toBe(200); // 10 casiers de 20
    expect(milliToBase(1500, 1)).toBeNull(); // 1,5 bouteille : impossible
    expect(milliToBase(1, 1000)).toBe(1); // 0,001 kg = 1 g
    expect(milliToBase(1000, 0)).toBeNull();
  });

  it("lineTotalMinor : entier exact, décimal arrondi au centime/franc", () => {
    expect(lineTotalMinor(3000, 2500)).toBe(7500);
    expect(lineTotalMinor(1500, 2000)).toBe(3000);
    expect(lineTotalMinor(1235, 2000)).toBe(2470);
    expect(lineTotalMinor(333, 1000)).toBe(333);
    expect(lineTotalMinor(1, 1)).toBe(0); // 0,001 × 1 → 0 (arrondi)
  });

  it("affichage en unité de vente et ventilation par conditionnement", () => {
    expect(baseToSaleUnits(48_500, 1000)).toBe(48.5);
    expect(baseToSaleUnits(197, 1)).toBe(197);
    expect(formatQty(48_500, 1000, "kg")).toBe("48,5 kg");
    expect(packagingBreakdown(197, { label: "casier", factor: 20 }, "bouteille")).toBe("9 casier + 17 bouteille");
    expect(packagingBreakdown(200, { label: "casier", factor: 20 }, "bouteille")).toBe("10 casier");
    expect(packagingBreakdown(7, { label: "casier", factor: 20 }, "bouteille")).toBe("7 bouteille");
  });

  it("daysUntil : jours avant péremption (négatif = périmé)", () => {
    expect(daysUntil("2026-12-31", "2026-12-04")).toBe(27);
    expect(daysUntil("2026-12-01", "2026-12-04")).toBe(-3);
    expect(daysUntil("2026-12-04", "2026-12-04")).toBe(0);
  });
});

describe("catalog-templates — fiches métier", () => {
  it("les 5 métiers + général existent, chacun avec au moins un type d'article", () => {
    expect(SECTORS).toEqual(expect.arrayContaining(["clothing", "bar_restaurant", "pharmacy", "salon", "grocery", "general"]));
    for (const s of SECTORS) expect(SECTOR_TEMPLATES[s].itemTypes.length).toBeGreaterThan(0);
  });

  it("types d'articles autorisés par métier", () => {
    expect(isItemTypeAllowed("clothing", "variant")).toBe(true);
    expect(isItemTypeAllowed("bar_restaurant", "recipe")).toBe(true);
    expect(isItemTypeAllowed("pharmacy", "batch")).toBe(true);
    expect(isItemTypeAllowed("pharmacy", "recipe")).toBe(false);
    expect(isItemTypeAllowed("salon", "service")).toBe(true);
    expect(isItemTypeAllowed("clothing", "recipe")).toBe(false);
  });

  it("champs filtrés par type : pas de « volume » sur un plat, pas de « type de prestation » sur un produit", () => {
    expect(fieldsFor("bar_restaurant", "recipe").map((f) => f.id)).not.toContain("volume");
    expect(fieldsFor("bar_restaurant", "simple").map((f) => f.id)).toContain("volume");
    expect(fieldsFor("salon", "simple").map((f) => f.id)).not.toContain("type_prestation");
    expect(fieldsFor("salon", "service").map((f) => f.id)).toContain("type_prestation");
  });

  it("validateAttributes : obligatoires, options, nombres, clés inconnues refusées", () => {
    const ok = validateAttributes("pharmacy", "batch", { dci: " Paracétamol ", dosage: "500 mg", forme: "Comprimé", laboratoire: "" });
    expect(ok.errors).toEqual([]);
    expect(ok.attributes).toEqual({ dci: "Paracétamol", dosage: "500 mg", forme: "Comprimé" });

    const missing = validateAttributes("pharmacy", "batch", { dosage: "500 mg", forme: "Comprimé" });
    expect(missing.errors.join(" ")).toMatch(/DCI/);

    expect(validateAttributes("pharmacy", "batch", { dci: "X", dosage: "1", forme: "Bonbon" }).errors).toHaveLength(1);
    expect(validateAttributes("bar_restaurant", "simple", { degre: "150" }).errors).toHaveLength(1);
    expect(validateAttributes("bar_restaurant", "simple", { degre: "5,2" }).attributes).toEqual({ degre: 5.2 });
    expect(validateAttributes("clothing", "variant", { pirate: "x" }).errors.join(" ")).toMatch(/inconnu/);
    expect(validateAttributes("grocery", "simple", { poids_variable: true, perissable: false }).attributes).toEqual({ poids_variable: true });
  });

  it("matrice de variantes et nom lisible", () => {
    const combos = variantMatrix({ pointure: ["42", "43"], couleur: ["Noir", "Blanc"], vide: [] });
    expect(combos).toHaveLength(4);
    expect(combos[0]).toEqual({ pointure: "42", couleur: "Noir" });
    expect(variantMatrix({})).toEqual([]);
    expect(variantNameFromAttributes({ couleur: "Noir", pointure: "42" }, ["taille", "pointure", "couleur"])).toBe("42 · Noir");
  });

  it("secteur legacy de l'entreprise → métier suggéré", () => {
    expect(sectorFromBusinessSector("boutique")).toBe("clothing");
    expect(sectorFromBusinessSector("bar")).toBe("bar_restaurant");
    expect(sectorFromBusinessSector("restaurant")).toBe("bar_restaurant");
    expect(sectorFromBusinessSector("pharmacy")).toBe("pharmacy");
    expect(sectorFromBusinessSector("salon")).toBe("salon");
    expect(sectorFromBusinessSector(null)).toBe("general");
  });
});
