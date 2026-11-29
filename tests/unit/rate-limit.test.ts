import { describe, it, expect } from "vitest";
import { MemoryRateLimiter } from "@/server/rate-limit";

describe("MemoryRateLimiter", () => {
  it("autorise jusqu'à `max` requêtes puis bloque", () => {
    const rl = new MemoryRateLimiter(1000, 3);
    expect(rl.hit("a").ok).toBe(true);
    expect(rl.hit("a").ok).toBe(true);
    expect(rl.hit("a").ok).toBe(true);

    const blocked = rl.hit("a");
    expect(blocked.ok).toBe(false);
    expect(blocked.remaining).toBe(0);
    expect(blocked.retryAfterMs).toBeGreaterThan(0);
  });

  it("isole les clés", () => {
    const rl = new MemoryRateLimiter(1000, 1);
    expect(rl.hit("a").ok).toBe(true);
    expect(rl.hit("b").ok).toBe(true);
    expect(rl.hit("a").ok).toBe(false);
  });

  it("réinitialise après la fenêtre", async () => {
    const rl = new MemoryRateLimiter(20, 1);
    expect(rl.hit("a").ok).toBe(true);
    expect(rl.hit("a").ok).toBe(false);

    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(rl.hit("a").ok).toBe(true);
  });
});
