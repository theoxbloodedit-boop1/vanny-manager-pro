import { describe, expect, it } from "vitest";
import { OFFICIAL_EMAIL, whatsappLink } from "../../src/lib/contact";
import { PAID_PLAN_CODES, PLATFORM_PLANS, smallestPlanFor, TRIAL_DAYS_DEFAULT } from "../../src/server/plans";

describe("contacts officiels", () => {
  it("whatsappLink accepts every way people write a Congolese number", () => {
    expect(whatsappLink("+243 978 508 099")).toBe("https://wa.me/243978508099");
    expect(whatsappLink("0978508099")).toBe("https://wa.me/243978508099");
    expect(whatsappLink("243-978-508-099", "Bonjour VANNY")).toBe("https://wa.me/243978508099?text=Bonjour%20VANNY");
    expect(whatsappLink("")).toBeNull();
    expect(whatsappLink("12")).toBeNull();
  });
  it("official address", () => {
    expect(OFFICIAL_EMAIL).toBe("vannymanagerpro@gmail.com");
  });
});

describe("formules", () => {
  it("Solo 1 activité 5 $, Duo 2 activités 10 $, Illimité 25 $; essai 15 jours", () => {
    expect(PAID_PLAN_CODES).toEqual(["pro", "duo", "enterprise"]);
    expect(PLATFORM_PLANS.pro).toMatchObject({ label: "Solo", maxActivities: 1, amountMinor: 500 });
    expect(PLATFORM_PLANS.duo).toMatchObject({ label: "Duo", maxActivities: 2, amountMinor: 1000 });
    expect(PLATFORM_PLANS.enterprise).toMatchObject({ label: "Illimité", maxActivities: null, amountMinor: 2500 });
    expect(TRIAL_DAYS_DEFAULT).toBe(15);
  });
  it("smallestPlanFor picks the cheapest plan that fits", () => {
    expect(smallestPlanFor(0)).toBe("pro");
    expect(smallestPlanFor(1)).toBe("pro");
    expect(smallestPlanFor(2)).toBe("duo");
    expect(smallestPlanFor(3)).toBe("enterprise");
    expect(smallestPlanFor(40)).toBe("enterprise");
  });
});
