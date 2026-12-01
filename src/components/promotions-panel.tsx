"use client";

import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { BadgePercent, Trash2 } from "lucide-react";
import { Button, Card, Field, Input, Select, Spinner } from "@/components/ui";
import { deleteJson, getJson, postJson } from "@/lib/http-client";

interface Promo {
  id: string;
  name: string;
  kind: "percent" | "fixed";
  currency: "USD" | "CDF" | null;
  value: number;
  productId: string | null;
  isActive: boolean;
}
interface Product { id: string; name: string }

export function PromotionsPanel({ canManage }: { canManage: boolean }) {
  const qc = useQueryClient();
  const promos = useQuery({ queryKey: ["promotions"], queryFn: () => getJson<Promo[]>("/api/promotions") });
  const products = useQuery({ queryKey: ["products", "promo"], queryFn: () => getJson<Product[]>("/api/products") });
  const [name, setName] = useState("");
  const [kind, setKind] = useState<"percent" | "fixed">("percent");
  const [currency, setCurrency] = useState<"USD" | "CDF">("CDF");
  const [value, setValue] = useState("");
  const [startsAt, setStartsAt] = useState("");
  const [endsAt, setEndsAt] = useState("");
  const [productId, setProductId] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function create() {
    setBusy(true); setError("");
    try {
      await postJson("/api/promotions", {
        name: name.trim(), kind, value: Number(value),
        currency: kind === "fixed" ? currency : null,
        productId: productId || null,
        startsAt: startsAt ? new Date(startsAt).toISOString() : null,
        endsAt: endsAt ? new Date(endsAt).toISOString() : null,
      });
      setName(""); setValue(""); setStartsAt(""); setEndsAt("");
      await qc.invalidateQueries({ queryKey: ["promotions"] });
    } catch (e) { setError(e instanceof Error ? e.message : "Erreur"); }
    finally { setBusy(false); }
  }

  async function remove(id: string) {
    setBusy(true); setError("");
    try { await deleteJson(`/api/promotions/${id}`); await qc.invalidateQueries({ queryKey: ["promotions"] }); }
    catch (e) { setError(e instanceof Error ? e.message : "Erreur"); }
    finally { setBusy(false); }
  }

  return (
    <Card title="Promotions" subtitle="Remises programmées, validées et calculées côté serveur lors de l’encaissement." icon={BadgePercent}>
      {promos.isLoading ? <div className="flex justify-center p-4"><Spinner /></div> : promos.isError ? <p className="text-sm text-danger">{String(promos.error)}</p> : (
        <div className="space-y-3">
          {(promos.data ?? []).map((promo) => (
            <div key={promo.id} className="flex items-center justify-between gap-2 rounded-control bg-surface-inset p-2 text-sm">
              <span>
                <strong>{promo.name}</strong> · {promo.kind === "percent" ? `${promo.value}%` : `${promo.value} ${promo.currency ?? ""}`} · {promo.productId ? products.data?.find((p) => p.id === promo.productId)?.name ?? "Produit" : "Tout le panier"} · {promo.isActive ? "active" : "désactivée"}
              </span>
              {canManage && <Button variant="ghost" className="h-8 w-8 p-0" disabled={busy} onClick={() => remove(promo.id)} aria-label="Supprimer"><Trash2 className="size-4" /></Button>}
            </div>
          ))}
          {canManage && (
            <div className="grid gap-2 rounded-control bg-surface-inset p-3 sm:grid-cols-2">
              <Field label="Nom"><Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Promotion de lancement" /></Field>
              <Field label="Type"><Select value={kind} onChange={(e) => setKind(e.target.value as "percent" | "fixed")}><option value="percent">Pourcentage</option><option value="fixed">Montant fixe (minor units)</option></Select></Field>
              <Field label={kind === "percent" ? "Pourcentage (1–100)" : "Remise en minor units"}><Input type="number" min="1" max={kind === "percent" ? 100 : undefined} value={value} onChange={(e) => setValue(e.target.value)} /></Field>
              {kind === "fixed" && <Field label="Devise de la remise"><Select value={currency} onChange={(e) => setCurrency(e.target.value as "USD" | "CDF")}><option value="CDF">CDF</option><option value="USD">USD</option></Select></Field>}
              <Field label="Début (facultatif)"><Input type="datetime-local" value={startsAt} onChange={(e) => setStartsAt(e.target.value)} /></Field>
              <Field label="Fin (facultatif)"><Input type="datetime-local" value={endsAt} onChange={(e) => setEndsAt(e.target.value)} /></Field>
              <Field label="Applicable à"><Select value={productId} onChange={(e) => setProductId(e.target.value)}><option value="">Tout le panier</option>{products.data?.map((product) => <option value={product.id} key={product.id}>{product.name}</option>)}</Select></Field>
              <Button className="sm:col-span-2" loading={busy} disabled={!name.trim() || !value} onClick={create}>Créer la promotion</Button>
            </div>
          )}
          {error && <p className="text-sm text-danger">{error}</p>}
        </div>
      )}
    </Card>
  );
}
