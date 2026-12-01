import { describe, expect, it } from "vitest";
import { calculatePromotionDiscount } from "@/server/promotions";

describe("promotion discount calculation", () => {
  const cart = [
    { productId: "p-1", qty: 2, unitPriceMinor: 500 },
    { productId: "p-2", qty: 1, unitPriceMinor: 2_000 },
  ];
  it("calculates a percentage on eligible lines only with integer minor units", () => {
    expect(calculatePromotionDiscount({ id: "x", name: "10%", kind: "percent", currency: null, value: 10, productId: "p-1" }, "USD", cart).discountMinor).toBe(100);
  });
  it("caps a fixed discount at the eligible subtotal", () => {
    expect(calculatePromotionDiscount({ id: "x", name: "fixed", kind: "fixed", currency: "USD", value: 9_000, productId: "p-1" }, "USD", cart).discountMinor).toBe(1_000);
  });
  it("applies a basket promotion to the complete subtotal", () => {
    expect(calculatePromotionDiscount({ id: "x", name: "5%", kind: "percent", currency: null, value: 5, productId: null }, "CDF", cart).discountMinor).toBe(150);
  });
  it("rejects a fixed discount in a different currency", () => {
    expect(() => calculatePromotionDiscount({ id: "x", name: "USD only", kind: "fixed", currency: "USD", value: 500, productId: null }, "CDF", cart)).toThrow("La devise de la promotion ne correspond pas");
  });
  it("rejects a product-specific promotion when the product is absent", () => {
    expect(() => calculatePromotionDiscount({ id: "x", name: "not applicable", kind: "fixed", currency: "CDF", value: 5, productId: "p-3" }, "CDF", cart)).toThrow("ne s’applique à aucun article");
  });
});
