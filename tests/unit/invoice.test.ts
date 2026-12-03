import { describe, expect, it } from "vitest";
import { buildInvoicePdf, type InvoiceData } from "../../src/lib/invoice";

const invoice: InvoiceData = {
  orgName: "VANNY Boutique",
  branchName: "SHORT SHOP",
  branchPhone: "+243 970 000 000",
  customerName: "Brigitte K",
  customerPhone: "+243 970 000 001",
  sellerName: "Vendeuse",
  currency: "CDF",
  paymentMethod: "cash",
  lines: [{ name: "SAC Hermes", qty: 5, unitPriceMinor: 7200 }],
  totalMinor: 36000,
  discountMinor: 0,
  saleId: "sale-reference-123456",
  dateLabel: "03/12/2026 12:38",
  signatureDataUrl: null,
  logoDataUrl: null,
  brandColor: "#2563eb",
};

describe("invoice PDF", () => {
  it("builds a downloadable PDF containing a store phone and an invoice reference", async () => {
    const pdf = await buildInvoicePdf(invoice);
    expect(pdf.type).toBe("application/pdf");
    expect(pdf.size).toBeGreaterThan(1_000);
    const bytes = new Uint8Array(await pdf.arrayBuffer());
    expect(new TextDecoder().decode(bytes.slice(0, 5))).toBe("%PDF-");
    const source = new TextDecoder("latin1").decode(bytes);
    expect(source).toContain("SHORT SHOP");
    expect(source).toContain("+243 970 000 000");
    expect(source).toContain("SIGNATURE / CACHET");
  });
});
