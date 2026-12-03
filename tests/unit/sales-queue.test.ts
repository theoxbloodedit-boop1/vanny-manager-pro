import { describe, expect, it } from "vitest";
import { removeSyncedSale } from "@/lib/sales-queue";

describe("removeSyncedSale", () => {
  it("removes a re-parsed sale by idempotency key and preserves other queued sales", () => {
    const original = [
      { idempotencyKey: "sale-a", branchId: "branch-a" },
      { idempotencyKey: "sale-b", branchId: "branch-a" },
    ];
    const reparsed = JSON.parse(JSON.stringify(original)) as typeof original;
    const result = removeSyncedSale(reparsed, "sale-a");
    expect(result).toEqual([{ idempotencyKey: "sale-b", branchId: "branch-a" }]);
  });

  it("is safe when the key is not present", () => {
    const queue = [{ idempotencyKey: "sale-a" }];
    expect(removeSyncedSale(queue, "missing")).toEqual(queue);
  });
});
