export interface QueuedSaleKey {
  idempotencyKey: string;
}

/** Remove a synced sale by stable key (not object identity after JSON parsing). */
export function removeSyncedSale<T extends QueuedSaleKey>(queue: T[], idempotencyKey: string): T[] {
  return queue.filter((sale) => sale.idempotencyKey !== idempotencyKey);
}
