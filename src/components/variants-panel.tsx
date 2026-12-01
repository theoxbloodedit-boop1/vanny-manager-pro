"use client";
import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { PackagePlus, Trash2 } from "lucide-react";
import { Button, Card, Field, Input, Select, Spinner } from "@/components/ui";
import { deleteJson, getJson, postJson } from "@/lib/http-client";

interface Variant { id: string; name: string; sku: string | null; priceUsdMinor: number | null; priceCdfMinor: number | null }
interface Product { id: string; name: string; variants: Variant[] }
export function VariantsPanel({ canEdit }: { canEdit: boolean }) {
  const qc = useQueryClient();
  const products = useQuery({ queryKey: ["products", "variants"], queryFn: () => getJson<Product[]>("/api/products?includeInactive=1") });
  const [productId, setProductId] = useState("");
  const [name, setName] = useState("");
  const [sku, setSku] = useState("");
  const [barcode, setBarcode] = useState("");
  const [usd, setUsd] = useState("");
  const [cdf, setCdf] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const selected = products.data?.find((p) => p.id === productId);
  async function create() {
    if (!productId || !name.trim()) return;
    setBusy(true); setError("");
    try {
      await postJson(`/api/products/${productId}/variants`, { name: name.trim(), sku: sku || null, barcode: barcode || null, priceUsdMinor: usd ? Math.round(Number(usd) * 100) : null, priceCdfMinor: cdf ? Math.round(Number(cdf)) : null });
      setName(""); setSku(""); setBarcode(""); setUsd(""); setCdf("");
      await qc.invalidateQueries({ queryKey: ["products"] });
    } catch (e) { setError(e instanceof Error ? e.message : "Erreur"); }
    finally { setBusy(false); }
  }
  async function remove(id: string) {
    setBusy(true); setError("");
    try { await deleteJson(`/api/variants/${id}`); await qc.invalidateQueries({ queryKey: ["products"] }); }
    catch (e) { setError(e instanceof Error ? e.message : "Erreur"); }
    finally { setBusy(false); }
  }
  return <Card title="Variantes" subtitle="Tailles, couleurs et autres déclinaisons vendables au POS. Un prix vide hérite du prix du produit dans cette devise." icon={PackagePlus}>
    {products.isLoading ? <div className="flex justify-center p-4"><Spinner /></div> : products.isError ? <p className="text-sm text-danger">{String(products.error)}</p> : <div className="space-y-3">
      <Field label="Produit"><Select value={productId} onChange={(e) => setProductId(e.target.value)}><option value="">Choisir un produit…</option>{products.data?.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</Select></Field>
      {selected?.variants?.length ? <ul className="divide-y divide-border">{selected.variants.map((v) => <li key={v.id} className="flex items-center justify-between py-2 text-sm"><span>{v.name}{v.sku ? ` · SKU ${v.sku}` : ""}</span>{canEdit && <Button variant="ghost" className="h-8 w-8 p-0" disabled={busy} onClick={() => remove(v.id)} aria-label="Supprimer la variante"><Trash2 className="size-4" /></Button>}</li>)}</ul> : productId && <p className="text-sm text-muted-foreground">Aucune variante pour ce produit.</p>}
      {canEdit && productId && <div className="grid gap-2 rounded-control bg-surface-inset p-3 sm:grid-cols-2">
        <Field label="Nom de la variante"><Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Taille M, Rouge…" /></Field>
        <Field label="SKU (optionnel)"><Input value={sku} onChange={(e) => setSku(e.target.value)} /></Field>
        <Field label="Code-barres (optionnel)"><Input value={barcode} onChange={(e) => setBarcode(e.target.value)} /></Field>
        <Field label="Prix USD (optionnel, hérite sinon)"><Input type="number" min="0" step="0.01" value={usd} onChange={(e) => setUsd(e.target.value)} /></Field>
        <Field label="Prix CDF (optionnel, hérite sinon)"><Input type="number" min="0" step="1" value={cdf} onChange={(e) => setCdf(e.target.value)} /></Field>
        <Button className="sm:col-span-2" loading={busy} disabled={!name.trim()} onClick={create}>Ajouter la variante</Button>
      </div>}
      {error && <p className="text-sm text-danger">{error}</p>}
    </div>}
  </Card>;
}
