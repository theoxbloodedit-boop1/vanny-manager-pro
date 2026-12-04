"use client";

/**
 * Phase 2 (ADR-0018) — Catalog panel: products with independent USD/CDF
 * prices, low-stock threshold, unaccent search, and categories.
 *
 * CRM (ADR-0024) — MARGE / BÉNÉFICE AUTOMATIQUE:
 *  - Prix d'achat (cost) + prix de vente (price) → bénéfice unitaire et
 *    taux de marge calculés, affichés en liste et en temps réel dans le form.
 *  - La marge est DÉRIVÉE (computeMargin), jamais stockée.
 *  - Ajout direct du produit (la catégorie reste facultative — on peut
 *    créer un produit sans catégorie, sans passer par le gestionnaire).
 *  - Édition complète d'un produit (prix, coût, catégorie, seuil…).
 *
 * Pedagogy (ADR-0004 / D8): a product with stock history is DEACTIVATED, not
 * erased; the delete button surfaces the server's 409 message. Deactivated
 * products stay visible (muted) and can be re-activated.
 */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  Calculator,
  ImagePlus,
  Package,
  PackagePlus,
  Pencil,
  Search,
  Trash2,
  X,
} from "lucide-react";
import {
  ApiErrorText,
  Badge,
  Button,
  Card,
  EmptyState,
  Field,
  Input,
  Select,
  Spinner,
} from "@/components/ui";
import { deleteJson, getJson, patchJson, postJson } from "@/lib/http-client";
import {
  computeMargin,
  formatMinor,
  toMinor,
  type Currency,
} from "@/lib/money";

interface Category {
  id: string;
  name: string;
  sortOrder: number;
  icon: string | null;
  color: string | null;
}
interface Product {
  id: string;
  name: string;
  sku: string | null;
  barcode: string | null;
  kind: "product" | "service";
  unit: string;
  isActive: boolean;
  lowStockThreshold: number | null;
  taxFree: boolean;
  categoryId: string | null;
  categoryName: string | null;
  // ADR: the list returns a lightweight flag — the image is fetched on demand
  // from /api/products/[id]/image (the base64 is never shipped in the list).
  hasImage: boolean;
  priceUsdMinor: number | null;
  priceCdfMinor: number | null;
  // CRM — cost basis + derived margin (added ADR-0024).
  costUsdMinor: number | null;
  costCdfMinor: number | null;
  marginUsdMinor: number | null;
  marginCdfMinor: number | null;
  marginPctUsd: number | null;
  marginPctCdf: number | null;
  totalStock: number | null;
  lowStock: boolean;
}

export function CatalogPanel({ canEdit }: { canEdit: boolean }) {
  const qc = useQueryClient();

  const categories = useQuery({
    queryKey: ["categories"],
    queryFn: () => getJson<Category[]>("/api/categories"),
  });

  // Debounced search: state → debounced value → query.
  const [q, setQ] = useState("");
  const [dq, setDq] = useState("");
  useEffect(() => {
    const t = setTimeout(() => setDq(q.trim()), 250);
    return () => clearTimeout(t);
  }, [q]);

  const products = useQuery({
    queryKey: ["products", dq],
    queryFn: () =>
      getJson<Product[]>(
        `/api/products?includeInactive=1${dq ? `&q=${encodeURIComponent(dq)}` : ""}`,
      ),
  });

  function invalidate() {
    qc.invalidateQueries({ queryKey: ["categories"] });
    qc.invalidateQueries({ queryKey: ["products"] });
  }

  const [open, setOpen] = useState(false);
  // ADR-0024: edit mode — null = creating, a product = editing it.
  const [editId, setEditId] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | undefined>();
  const [error, setError] = useState("");
  const [name, setName] = useState("");
  const [category, setCategory] = useState("");
  const [kind, setKind] = useState<"product" | "service">("product");
  const [unit, setUnit] = useState("pièce");
  const [sku, setSku] = useState("");
  const [priceUsd, setPriceUsd] = useState("");
  const [priceCdf, setPriceCdf] = useState("");
  const [threshold, setThreshold] = useState("");
  const [taxFree, setTaxFree] = useState(false);
  const [costUsd, setCostUsd] = useState("");
  const [costCdf, setCostCdf] = useState("");
  // ADR-0022: product photo (data URL, built from the picked file).
  const [imageData, setImageData] = useState("");

  function resetForm() {
    setName("");
    setCategory("");
    setKind("product");
    setUnit("pièce");
    setSku("");
    setPriceUsd("");
    setPriceCdf("");
    setThreshold("");
    setTaxFree(false);
    setCostUsd("");
    setCostCdf("");
    setImageData("");
    setError("");
  }

  function openCreate() {
    resetForm();
    setEditId(null);
    setOpen(true);
  }

  function openEdit(p: Product) {
    resetForm();
    setEditId(p.id);
    setName(p.name);
    setCategory(p.categoryId ?? "");
    setKind(p.kind);
    setUnit(p.unit);
    setSku(p.sku ?? "");
    setPriceUsd(p.priceUsdMinor != null ? String(p.priceUsdMinor / 100) : "");
    setPriceCdf(p.priceCdfMinor != null ? String(p.priceCdfMinor) : "");
    setThreshold(p.lowStockThreshold != null ? String(p.lowStockThreshold) : "");
    setTaxFree(p.taxFree);
    setCostUsd(p.costUsdMinor != null ? String(p.costUsdMinor / 100) : "");
    setCostCdf(p.costCdfMinor != null ? String(p.costCdfMinor) : "");
    setOpen(true);
  }

  // CRM — live margin preview from the form state. Integer minor math via
  // computeMargin; toMinor throws on unparseable input, caught below.
  const liveMargin = useMemo(() => {
    function calc(
      currency: Currency,
      priceStr: string,
      costStr: string,
    ) {
      try {
        const price = priceStr.trim() ? toMinor(Number(priceStr), currency) : null;
        const cost = costStr.trim() ? toMinor(Number(costStr), currency) : null;
        return computeMargin(cost, price);
      } catch {
        return { profitMinor: 0, marginPct: null as number | null };
      }
    }
    return {
      usd: calc("USD", priceUsd, costUsd),
      cdf: calc("CDF", priceCdf, costCdf),
    };
  }, [priceUsd, costUsd, priceCdf, costCdf]);

  async function run(key: string, fn: () => Promise<unknown>) {
    setBusy(key);
    setError("");
    try {
      await fn();
      invalidate();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Erreur");
    } finally {
      setBusy(undefined);
    }
  }

  function buildPrices(isEdit: boolean): { USD?: number | null; CDF?: number | null } {
    const prices: { USD?: number | null; CDF?: number | null } = {};
    if (priceUsd.trim()) {
      prices.USD = toMinor(Number(priceUsd), "USD");
    } else if (isEdit) {
      // Edit mode: an emptied price field clears that currency's price.
      prices.USD = null;
    }
    if (priceCdf.trim()) {
      prices.CDF = toMinor(Number(priceCdf), "CDF");
    } else if (isEdit) {
      prices.CDF = null;
    }
    return prices;
  }

  function buildBody(isEdit: boolean): Record<string, unknown> {
    const body: Record<string, unknown> = {
      name: name.trim(),
      categoryId: category || null,
      kind,
      unit: unit.trim() || "pièce",
      taxFree,
      prices: buildPrices(isEdit),
    };
    if (sku.trim()) body.sku = sku.trim();
    else if (isEdit) body.sku = null;
    if (threshold.trim()) body.lowStockThreshold = Number(threshold);
    else if (isEdit) body.lowStockThreshold = null;
    if (costUsd.trim()) body.costUsdMinor = toMinor(Number(costUsd), "USD");
    else if (isEdit) body.costUsdMinor = null;
    if (costCdf.trim()) body.costCdfMinor = toMinor(Number(costCdf), "CDF");
    else if (isEdit) body.costCdfMinor = null;
    if (imageData) body.imageUrl = imageData;
    return body;
  }

  async function create() {
    const prices = buildPrices(false);
    await run("create", async () => {
      if (!prices.USD && !prices.CDF)
        throw new Error("Indiquez au moins un prix (USD ou CDF).");
      await postJson("/api/products", buildBody(false));
      resetForm();
      setOpen(false);
    });
  }

  async function saveEdit() {
    if (!editId) return;
    const prices = buildPrices(true);
    await run("edit-" + editId, async () => {
      if (!prices.USD && !prices.CDF)
        throw new Error("Indiquez au moins un prix (USD ou CDF).");
      await patchJson(`/api/products/${editId}`, buildBody(true));
      resetForm();
      setEditId(null);
      setOpen(false);
    });
  }

  async function setActive(p: Product, isActive: boolean) {
    await run(
      `toggle-${p.id}`,
      () => postJson(`/api/products/${p.id}`, { isActive }),
    );
  }

  async function remove(p: Product) {
    if (
      !confirm(
        `Supprimer « ${p.name} » ? Impossible s'il a un historique de stock (désactivez-le plutôt).`,
      )
    )
      return;
    await run(`del-${p.id}`, () => deleteJson(`/api/products/${p.id}`));
  }

  const editing = products.data?.find((p) => p.id === editId) ?? null;

  return (
    <Card
      title="Catalogue"
      subtitle="Produits et services — prix USD/CDF indépendants, coût et marge calculés automatiquement."
      icon={Package}
    >
      <div className="space-y-4">
        {/* Search + create */}
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-52 flex-1">
            <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Rechercher (nom, SKU, code-barres) — sans accents"
              className="pl-9"
            />
          </div>
          {canEdit && (
            <Button
              variant={open ? "outline" : "primary"}
              className="min-h-10"
              onClick={() => (open ? setOpen(false) : openCreate())}
            >
              {open ? <X className="size-4" /> : <PackagePlus className="size-4" />}
              <span className="hidden sm:inline">
                {open && !editId ? "Annuler" : "Ajouter un produit"}
              </span>
            </Button>
          )}
        </div>

        {/* Create / Edit form */}
        {open && canEdit && (
          <div className="space-y-3 rounded-card border border-border bg-surface p-3">
            <h3 className="text-sm font-bold">
              {editId ? "Modifier le produit" : "Nouveau produit"}
              {editId && editing && (
                <span className="ml-2 text-xs font-normal text-muted-foreground">
                  · {editing.name}
                </span>
              )}
            </h3>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Nom">
                <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Huile 1L" />
              </Field>
              <Field label="Catégorie (facultative)">
                <Select value={category} onChange={(e) => setCategory(e.target.value)}>
                  <option value="">— aucune —</option>
                  {(categories.data ?? []).map((c) => (
                    <option key={c.id} value={c.id}>{c.name}</option>
                  ))}
                </Select>
              </Field>
              <Field label="Type">
                <Select value={kind} onChange={(e) => setKind(e.target.value as "product" | "service")}>
                  <option value="product">Produit (stocké)</option>
                  <option value="service">Service (pas de stock)</option>
                </Select>
              </Field>
              <Field label="Unité">
                <Input value={unit} onChange={(e) => setUnit(e.target.value)} placeholder="pièce, litre…" />
              </Field>
              <Field label="Référence SKU (optionnel)">
                <Input value={sku} onChange={(e) => setSku(e.target.value)} />
              </Field>
              <Field label="Seuil d'alerte stock (optionnel)">
                <Input
                  type="number"
                  min={0}
                  value={threshold}
                  onChange={(e) => setThreshold(e.target.value)}
                  placeholder="ex. 5"
                />
              </Field>
              <Field label="Prix de vente USD">
                <Input type="number" min={0} step="0.01" value={priceUsd} onChange={(e) => setPriceUsd(e.target.value)} placeholder="2.50" />
              </Field>
              <Field label="Prix de vente CDF">
                <Input type="number" min={0} step="1" value={priceCdf} onChange={(e) => setPriceCdf(e.target.value)} placeholder="5000" />
              </Field>
              <Field label="Prix d'achat USD (optionnel)">
                <Input type="number" min={0} step="0.01" value={costUsd} onChange={(e) => setCostUsd(e.target.value)} placeholder="1.80" />
              </Field>
              <Field label="Prix d'achat CDF (optionnel)">
                <Input type="number" min={0} step="1" value={costCdf} onChange={(e) => setCostCdf(e.target.value)} placeholder="4500" />
              </Field>
            </div>

            {/* CRM — live margin / profit preview */}
            <div className="rounded-control bg-surface-inset p-2.5">
              <span className="flex items-center gap-1.5 text-sm font-semibold">
                <Calculator className="size-4" /> Bénéfice et marge (calcul automatique)
              </span>
              <div className="mt-2 grid gap-2 text-sm sm:grid-cols-2">
                <MarginCell
                  currency="USD"
                  profitMinor={liveMargin.usd.profitMinor}
                  marginPct={liveMargin.usd.marginPct}
                />
                <MarginCell
                  currency="CDF"
                  profitMinor={liveMargin.cdf.profitMinor}
                  marginPct={liveMargin.cdf.marginPct}
                />
              </div>
              <p className="mt-1.5 text-xs text-muted-foreground">
                Taux de marge = bénéfice ÷ prix de vente. La marge est calculée, jamais stockée.
              </p>
            </div>

            <label className="flex items-center gap-2 rounded-control bg-surface-inset p-2.5">
              <input
                type="checkbox"
                checked={taxFree}
                onChange={(e) => setTaxFree(e.target.checked)}
                className="size-4"
              />
              <span className="text-sm font-medium">
                En franchise de taxe (pharmacie, agro)
              </span>
            </label>

            {/* ADR-0022: product photo */}
            <div className="space-y-1.5">
              <span className="text-sm font-semibold text-foreground">
                Photo du produit (optionnelle)
              </span>
              <div className="flex items-center gap-3">
                <input
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (!file) return;
                    // Audit F2: raster only (SVG can carry scripts). The
                    // server enforces it too; this just explains it early.
                    if (!["image/png", "image/jpeg", "image/webp"].includes(file.type)) {
                      setError("Format non accepté : utilisez une image PNG, JPG ou WebP.");
                      e.target.value = "";
                      return;
                    }
                    if (file.size > 1_500_000) {
                      setError("Image trop lourde (max 1,5 MB).");
                      return;
                    }
                    const reader = new FileReader();
                    reader.onload = () => setImageData(reader.result as string);
                    reader.readAsDataURL(file);
                  }}
                  className="text-xs text-muted-foreground file:mr-3 file:rounded-control file:border-0 file:bg-primary-soft file:px-3 file:py-1.5 file:text-primary"
                />
                {imageData ? (
                  <div className="flex items-center gap-2">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      src={imageData}
                      alt=""
                      className="size-12 rounded-control object-cover"
                    />
                    <Button
                      variant="ghost"
                      className="min-h-10 px-2 text-xs"
                      onClick={() => setImageData("")}
                    >
                      <X className="size-3.5" />
                      Retirer
                    </Button>
                  </div>
                ) : (
                  <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
                    <ImagePlus className="size-3.5" />
                    png, jpg ou webp · 1,5 MB max
                  </span>
                )}
              </div>
            </div>

            <ApiErrorText error={error} />
            <div className="flex justify-end gap-2">
              <Button
                variant="ghost"
                onClick={() => {
                  resetForm();
                  setEditId(null);
                  setOpen(false);
                }}
              >
                Annuler
              </Button>
              {editId ? (
                <Button onClick={saveEdit} disabled={busy !== undefined || !name.trim()}>
                  {busy === "edit-" + editId ? <Spinner /> : "Enregistrer"}
                </Button>
              ) : (
                <Button onClick={create} disabled={busy === "create" || !name.trim()}>
                  {busy === "create" ? <Spinner /> : "Créer le produit"}
                </Button>
              )}
            </div>
          </div>
        )}

        {/* List */}
        {products.isLoading ? (
          <div className="flex justify-center py-6">
            <Spinner />
          </div>
        ) : products.isError ? (
          <EmptyState
            icon={Package}
            title="Accès refusé"
            hint={products.error instanceof Error ? products.error.message : "Vous n’avez pas le droit de consulter ce catalogue."}
          />
        ) : (products.data?.length ?? 0) === 0 ? (
          <EmptyState
            icon={Package}
            title="Aucun produit"
            hint="Ajoutez votre premier produit (la catégorie est facultative)."
          />
        ) : (
          <ul className="divide-y divide-border">
            {products.data?.map((p) => (
              <li
                key={p.id}
                className={`flex flex-wrap items-center justify-between gap-3 py-3 ${
                  p.isActive === false ? "opacity-60" : ""
                }`}
              >
                <div className="flex min-w-0 items-center gap-3">
                  {p.hasImage ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img
                      src={`/api/products/${p.id}/image`}
                      alt=""
                      className="size-11 shrink-0 rounded-control object-cover"
                    />
                  ) : (
                    <span className="flex size-11 shrink-0 items-center justify-center rounded-control bg-surface-inset text-muted-foreground">
                      <Package className="size-4" aria-hidden />
                    </span>
                  )}
                  <div className="min-w-0">
                  <p className="truncate text-sm font-semibold">
                    {p.name}
                    {p.kind === "service" && (
                      <span className="ml-2 inline-flex"><Badge>service</Badge></span>
                    )}
                    {p.taxFree && (
                      <span className="ml-2 inline-flex"><Badge tone="success">franchise</Badge></span>
                    )}
                    {p.lowStock && (
                      <span className="ml-2 inline-flex">
                        <Badge tone="warning">
                          <AlertTriangle className="mr-1 size-3" /> stock bas
                        </Badge>
                      </span>
                    )}
                  </p>
                  <p className="truncate text-xs text-muted-foreground">
                    {[
                      p.categoryName,
                      p.sku,
                      p.totalStock !== null ? `${p.totalStock} en stock` : null,
                    ]
                      .filter(Boolean)
                      .join(" · ") || "—"}
                  </p>
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-3">
                  {/* CRM — price / cost / margin block */}
                  <div className="text-right text-sm tabular-nums">
                    <p>{p.priceUsdMinor != null ? formatMinor(p.priceUsdMinor, "USD") : "—"}</p>
                    <p className="text-muted-foreground">
                      {p.priceCdfMinor != null ? formatMinor(p.priceCdfMinor, "CDF") : "—"}
                    </p>
                  </div>
                  {(p.costUsdMinor != null || p.costCdfMinor != null) && (
                    <div className="hidden text-right text-xs tabular-nums text-muted-foreground sm:block">
                      <p>
                        achat{" "}
                        {p.costUsdMinor != null ? formatMinor(p.costUsdMinor, "USD") : "—"}
                      </p>
                      <p className="font-semibold text-foreground">
                        {p.marginPctUsd != null
                          ? `+${p.marginPctUsd} %`
                          : p.marginPctCdf != null
                            ? `+${p.marginPctCdf} %`
                            : "—"}
                      </p>
                    </div>
                  )}
                  {canEdit && (
                    <div className="flex gap-1">
                      <Button
                        variant="ghost"
                        className="min-h-10 px-2 text-xs"
                        onClick={() => openEdit(p)}
                      >
                        <Pencil className="size-3.5" />
                        Modifier
                      </Button>
                      <Button
                        variant="ghost"
                        className="min-h-10 px-2 text-xs"
                        onClick={() => setActive(p, !p.isActive)}
                      >
                        {p.isActive ? "Désactiver" : "Réactiver"}
                      </Button>
                      <Button
                        variant="ghost"
                        className="min-h-10 w-10 p-0 text-danger"
                        aria-label={`Supprimer ${p.name}`}
                        onClick={() => remove(p)}
                      >
                        <Trash2 className="size-4" />
                      </Button>
                    </div>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </Card>
  );
}

/** CRM — one live margin/profit cell for the create/edit preview. */
function MarginCell({
  currency,
  profitMinor,
  marginPct,
}: {
  currency: Currency;
  profitMinor: number;
  marginPct: number | null;
}) {
  return (
    <div className="flex items-center justify-between gap-2 rounded-control bg-surface px-2.5 py-1.5">
      <span className="text-muted-foreground">{currency === "USD" ? "USD" : "CDF"}</span>
      <span className="tabular-nums">
        <span className="font-semibold text-foreground">
          {profitMinor > 0 ? formatMinor(profitMinor, currency) : "—"}
        </span>
        {marginPct != null && (
          <span className="ml-2 text-muted-foreground">
            {marginPct >= 0 ? "+" : ""}
            {marginPct} %
          </span>
        )}
      </span>
    </div>
  );
}
