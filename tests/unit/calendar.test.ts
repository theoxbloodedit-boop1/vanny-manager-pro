import { describe, expect, it } from "vitest";
import { calendarPeriodStart } from "@/lib/calendar";

describe("organization-local calendar boundaries", () => {
  it("uses local midnight and handles a DST transition", () => {
    const start = calendarPeriodStart("day", "America/New_York", new Date("2025-03-09T16:00:00.000Z"));
    expect(start?.toISOString()).toBe("2025-03-09T05:00:00.000Z");
  });

  it("uses Monday as week start in the organization's timezone", () => {
    const start = calendarPeriodStart("week", "Africa/Kinshasa", new Date("2025-11-26T12:00:00.000Z"));
    expect(start?.toISOString()).toBe("2025-11-23T23:00:00.000Z");
  });

  it("returns null for all-time reports", () => {
    expect(calendarPeriodStart("all", "Africa/Kinshasa", new Date())).toBeNull();
  });
});
