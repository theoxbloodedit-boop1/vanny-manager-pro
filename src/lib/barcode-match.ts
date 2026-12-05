export interface ScannableProduct {
  id: string;
  barcode?: string | null;
  variants?: Array<{ id: string; barcode?: string | null }>;
  /** 0022 — packagings (casier, carton…) carry their own barcode. */
  packagings?: Array<{ id: string; barcode?: string | null }>;
}

/** Only exact barcode matches are valid at checkout; never guess the first fuzzy search result. */
export function findBarcodeMatch<T extends ScannableProduct>(products: T[], barcode: string): { product: T; variantId?: string; packagingId?: string } | null {
  const code = barcode.trim();
  if (!code) return null;

  const product = products.find((candidate) => candidate.barcode === code);
  if (product) return { product };

  for (const candidate of products) {
    const variant = candidate.variants?.find((item) => item.barcode === code);
    if (variant) return { product: candidate, variantId: variant.id };
  }
  for (const candidate of products) {
    const packaging = candidate.packagings?.find((item) => item.barcode === code);
    if (packaging) return { product: candidate, packagingId: packaging.id };
  }
  return null;
}
