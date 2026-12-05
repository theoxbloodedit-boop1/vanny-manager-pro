import { describe, expect, it } from "vitest";
import { addDaysIso, creditStatus, daysBetween, reminderMessage, whatsappLink, whatsappNumber } from "../../src/lib/receivables";

describe("0028 — relances (helpers)", () => {
  it("normalises DRC phone numbers for WhatsApp", () => {
    expect(whatsappNumber("0978 50 80 99")).toBe("243978508099");
    expect(whatsappNumber("978508099")).toBe("243978508099");
    expect(whatsappNumber("+243 978-508-099")).toBe("243978508099");
    expect(whatsappNumber("00243978508099")).toBe("243978508099");
    expect(whatsappNumber("+27 82 123 4567")).toBe("27821234567");
    expect(whatsappNumber("12345")).toBeNull();
    expect(whatsappNumber("")).toBeNull();
    expect(whatsappNumber(null)).toBeNull();
  });

  it("computes calendar days, across months and years", () => {
    expect(daysBetween("2026-12-30", "2027-01-02")).toBe(3);
    expect(daysBetween("2027-01-02", "2026-12-30")).toBe(-3);
    expect(addDaysIso("2027-01-31", 30)).toBe("2027-03-02");
    expect(addDaysIso("2026-12-04", -5)).toBe("2026-11-29");
  });

  it("classifies a credit: late, today, soon, ok, promised, broken promise", () => {
    const today = "2026-12-04";
    expect(creditStatus("2026-11-29", today)).toEqual({ status: "late", days: 5 });
    expect(creditStatus("2026-12-04", today)).toEqual({ status: "today", days: 0 });
    expect(creditStatus("2026-12-06", today)).toEqual({ status: "soon", days: 2 });
    expect(creditStatus("2026-12-20", today)).toEqual({ status: "ok", days: 16 });
    expect(creditStatus("2026-11-29", today, "2026-12-08")).toEqual({ status: "promised", days: 4 });
    expect(creditStatus("2026-11-20", today, "2026-12-01")).toEqual({ status: "broken", days: 3 });
    // A promise that passed while the due date is still ahead is not "broken".
    expect(creditStatus("2026-12-20", today, "2026-12-01").status).toBe("ok");
  });

  it("writes a polite French message and a wa.me link", () => {
    const msg = reminderMessage({ customerName: "Mama Jeanne Kabila", shopName: "Boutique Centre", amount: "12,50 $US", saleDate: "2026-11-01", dueOn: "2026-12-01", today: "2026-12-04" });
    expect(msg).toContain("Bonjour Mama,");
    expect(msg).toContain("Boutique Centre");
    expect(msg).toContain("12,50 $US");
    expect(msg).toContain("était prévu le 01/12/2026");
    expect(msg).toContain("M-Pesa");
    const link = whatsappLink("0978508099", msg)!;
    expect(link.startsWith("https://wa.me/243978508099?text=")).toBe(true);
    expect(decodeURIComponent(link.split("text=")[1]!)).toBe(msg);
    expect(whatsappLink(null, msg)).toBeNull();
  });
});
