/**
 * Rate limiter en mémoire (fixed-window), compatible Edge.
 *
 * Conçu pour être appelé du middleware Next.js (runtime edge). Aucune
 * dépendance Node ni stockage externe : c'est une première ligne de défense
 * contre les abus de débit, sans frais ni configuration.
 *
 * NOTE : l'état est par instance. Dans un déploiement multi-instance
 * (serverless), privilégiez un stockage partagé (p. ex. Upstash Redis). Ce
 * limiter reste une protection solide contre le bruit de fond et les frappes
 * massives sur une seule instance.
 */

export interface RateLimitResult {
  ok: boolean;
  limit: number;
  remaining: number;
  retryAfterMs: number;
}

interface Bucket {
  count: number;
  resetAt: number;
}

export class MemoryRateLimiter {
  private buckets = new Map<string, Bucket>();
  private readonly windowMs: number;
  private readonly max: number;

  constructor(windowMs = 60_000, max = 120) {
    this.windowMs = windowMs;
    this.max = max;
  }

  /** Enregistre une requête pour `key` et retourne le résultat. */
  hit(key: string): RateLimitResult {
    const now = Date.now();
    this.prune(now);

    let bucket = this.buckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 0, resetAt: now + this.windowMs };
      this.buckets.set(key, bucket);
    }
    bucket.count += 1;

    if (bucket.count > this.max) {
      return {
        ok: false,
        limit: this.max,
        remaining: 0,
        retryAfterMs: bucket.resetAt - now,
      };
    }
    return {
      ok: true,
      limit: this.max,
      remaining: this.max - bucket.count,
      retryAfterMs: 0,
    };
  }

  /** Supprime les buckets échus pour éviter la croissance infinie du Map. */
  private prune(now: number): void {
    if (this.buckets.size < 1000) return;
    for (const [key, bucket] of this.buckets) {
      if (bucket.resetAt <= now) this.buckets.delete(key);
    }
  }
}

const limiter = new MemoryRateLimiter(
  Number(process.env.RATE_LIMIT_WINDOW_MS ?? 60_000),
  Number(process.env.RATE_LIMIT_MAX ?? 120),
);

/** Singleton par défaut — utilisé par le middleware. */
export function checkRateLimit(key: string): RateLimitResult {
  return limiter.hit(key);
}
