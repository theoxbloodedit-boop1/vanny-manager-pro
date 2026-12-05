import { describe, expect, it } from "vitest";
import { findBarcodeMatch } from "@/lib/barcode-match";

const results = [
  { id: "fuzzy", name: "8410000000001 special", barcode: "other" },
  { id: "exact", name: "Produit exact", barcode: "8410000000001" },
  { id: "variant-parent", name: "Chemise", barcode: null, variants: [{ id: "blue-m", barcode: "8410000000002" }] },
];

describe("findBarcodeMatch", () => {
  it("prefers an exact product barcode instead of a fuzzy result", () => {
    expect(findBarcodeMatch(results, "8410000000001")?.product.id).toBe("exact");
  });

  it("returns the matching variant id", () => {
    expect(findBarcodeMatch(results, "8410000000002")).toEqual({ product: results[2], variantId: "blue-m" });
  });

  it("does not guess when no exact barcode exists", () => {
    expect(findBarcodeMatch(results, "8410000000003")).toBeNull();
    expect(findBarcodeMatch(results, " ")).toBeNull();
  });

  it("0022 — finds a packaging barcode (casier) and returns its packaging id", () => {
    const withPack = [{ id: "primus", barcode: "BOTTLE-1", packagings: [{ id: "casier", barcode: "CASIER-1" }] }];
    expect(findBarcodeMatch(withPack, "CASIER-1")).toEqual({ product: withPack[0], packagingId: "casier" });
    expect(findBarcodeMatch(withPack, "BOTTLE-1")).toEqual({ product: withPack[0] });
  });
});
