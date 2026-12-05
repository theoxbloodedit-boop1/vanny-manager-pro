"use client";

/**
 * 0022 — Quick reception (qty, packaging, cost, lot, supplier in ONE form)
 * and the lots board (FEFO order, expiry alerts, block / unblock with a
 * mandatory reason). Every change is a traced document server-side: a
 * reception writes `purchase` movements; a blocked lot is never sold.
 */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { CalendarClock, PackageCheck, Plus, ShieldBan, ShieldCheck, Trash2 } from "lucide-react";
import { ApiErrorText, Badge, Button, Card, EmptyState, Field, Input, Select, Spinner } from "@/components/ui";
import { getJson, postJson } from "@/lib/http-client";
import { toMinor, type Currency } from "@/lib/money";
import { formatQty } from "@/lib/catalog-units";

interface Branch {
  id: string;
  name: string;
}
interface Supplier {
  id: string;
  name: string;
}
interface Product {
  id: string;
  name: string;
  kind: string;
  itemType: string;
  unit: string;
  unitFactor: number;
  variants: { id: string; name: string }[];
  packagings: { id: string; label: string; factor: number }[];
}
interface Batch {
  id: string;
  productName: string;
  unit: string;
  unitFactor: number;
  lotNumber: string;
  expiresOn: string | null;
  blockedReason: string | null;
  branchName: string | null;
  qtyBase: number;
  daysLeft: number | null;
  status: "ok" | "expiring" | "expired" | "blocked";
}
interface Line {
  productId: string;
  variantId: string;
  packagingId: string;
  qty: string;
  cost: string;
  lotNumber: string;
  expiresOn: string;
}

const EMPTY_LINE: Line = { productId: "", variantId: "", packagingId: "", qty: "", cost: "", lotNumber: "", expiresOn: "" };

const STATUS: Record<Batch["status"], { label: string; tone: "success" | "warning" | "danger" | "neutral" }> = {
  ok: { label: "valide", tone: "success" },
  expiring: { label: "expire bientôt", tone: "warning" },
  expired: { label: "périmé — bloqué", tone: "danger" },
  blocked: { label: "bloqué", tone: "danger" },
};

export function ReceptionLotsPanel({ canReceive, canBlock }: { canReceive: boolean; canBlock: boolean }) {
  const qc = useQueryClient();
  const branches = useQuery({ queryKey: ["branches"], queryFn: () => getJson<Branch[]>("/api/branches") });
  const suppliers = useQuery({ queryKey: ["suppliers"], queryFn: () => getJson<Supplier[]>("/api/suppliers"), enabled: canReceive });
  const products = useQuery({ queryKey: ["products-reception"], queryFn: () => getJson<Product[]>("/api/products"), enabled: canReceive });
  const batches = useQuery({ queryKey: ["catalog-batches"], queryFn: () => getJson<Batch[]>("/api/catalog/batches") });

  const [branchId, setBranchId] = useState("");
  const [supplierId, setSupplierId] = useState("");
  const [currency, setCurrency] = useState<Currency>("CDF");
  const [reference, setReference] = useState("");
  const [lines, setLines] = useState<Line[]>([{ ...EMPTY_LINE }]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [ok, setOk] = useState("");
  const [blockReason, setBlockReason] = useState<Record<string, string>>({});

  const stocked = (products.data ?? []).filter((p) => p.kind === "product" && p.itemType !== "recipe");
  const setLine = (i: number, patch: Partial<Line>) => setLines((ls) => ls.map((l, j) => (j === i ? { ...l, ...patch } : l)));

  async function receive() {
    setBusy(true);
    setError("");
    setOk("");
    try {
      if (!branchId) throw new Error("Choisissez la succursale qui reçoit.");
      const payload = lines
        .filter((l) => l.productId || l.qty)
        .map((l) => {
          const p = stocked.find((x) => x.id === l.productId);
          if (!p) throw new Error("Choisissez l'article de chaque ligne.");
          if (!l.qty.trim()) throw new Error(`Quantité manquante pour « ${p.name} ».`);
          if (p.itemType === "variant" && !l.variantId) throw new Error(`Choisissez la taille / couleur de « ${p.name} ».`);
          if (p.itemType === "batch" && (!l.lotNumber.trim() || !l.expiresOn)) throw new Error(`Lot et péremption obligatoires pour « ${p.name} ».`);
          const cost = l.cost.trim() ? toMinor(Number(l.cost.replace(",", ".")), currency) : undefined;
          return {
            productId: p.id,
            qty: l.qty.trim(),
            ...(l.variantId ? { variantId: l.variantId } : {}),
            ...(l.packagingId ? { packagingId: l.packagingId } : {}),
            ...(cost !== undefined ? { costMinor: cost, currency } : {}),
            ...(p.itemType === "batch" ? { lotNumber: l.lotNumber.trim(), expiresOn: l.expiresOn } : {}),
          };
        });
      if (payload.length === 0) throw new Error("Ajoutez au moins une ligne.");
      const res = await postJson<{ movements: number }>("/api/catalog/receptions", {
        branchId,
        lines: payload,
        ...(supplierId ? { supplierId } : {}),
        ...(reference.trim() ? { reference: reference.trim() } : {}),
      });
      setOk(`Réception enregistrée : ${res.movements} mouvement(s) d’entrée.`);
      setLines([{ ...EMPTY_LINE }]);
      setReference("");
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["stock-positions"] }),
        qc.invalidateQueries({ queryKey: ["stock-movements"] }),
        qc.invalidateQueries({ queryKey: ["catalog-batches"] }),
        qc.invalidateQueries({ queryKey: ["products"] }),
      ]);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Erreur");
    } finally {
      setBusy(false);
    }
  }

  async function toggleBlock(b: Batch) {
    setError("");
    const reason = (blockReason[b.id] ?? "").trim();
    try {
      if (reason.length < 3) throw new Error("Motif obligatoire (3 caractères minimum).");
      await postJson(`/api/catalog/batches/${b.id}`, { action: b.status === "blocked" ? "unblock" : "block", reason });
      setBlockReason((r) => ({ ...r, [b.id]: "" }));
      await qc.invalidateQueries({ queryKey: ["catalog-batches"] });
    } catch (e) {
      setError(e instanceof Error ? e.message : "Erreur");
    }
  }

  const alerts = (batches.data ?? []).filter((b) => b.qtyBase > 0 && (b.status === "expired" || b.status === "expiring"));

  return (
    <div className="space-y-5">
      {canReceive && (
        <Card title="Réception rapide" subtitle="Quantités, conditionnement, coût, lot et fournisseur en une seule saisie." icon={PackageCheck}>
          <div className="space-y-3">
            <div className="grid gap-3 sm:grid-cols-4">
              <Field label="Succursale *">
                <Select value={branchId} onChange={(e) => setBranchId(e.target.value)}>
                  <option value="">— choisir —</option>
                  {(branches.data ?? []).map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
                </Select>
              </Field>
              <Field label="Fournisseur">
                <Select value={supplierId} onChange={(e) => setSupplierId(e.target.value)}>
                  <option value="">— aucun —</option>
                  {(suppliers.data ?? []).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                </Select>
              </Field>
              <Field label="Devise des coûts">
                <Select value={currency} onChange={(e) => setCurrency(e.target.value as Currency)}>
                  <option value="CDF">CDF</option>
                  <option value="USD">USD</option>
                </Select>
              </Field>
              <Field label="Référence (bon, facture)">
                <Input value={reference} onChange={(e) => setReference(e.target.value)} placeholder="BL-1042" />
              </Field>
            </div>

            <div className="space-y-2">
              {lines.map((l, i) => {
                const p = stocked.find((x) => x.id === l.productId);
                const pack = p?.packagings.find((k) => k.id === l.packagingId);
                return (
                  <div key={i} className="grid gap-2 rounded-card border border-border p-2 sm:grid-cols-6 sm:items-end">
                    <div className="sm:col-span-2">
                      <Select value={l.productId} onChange={(e) => setLine(i, { productId: e.target.value, variantId: "", packagingId: "" })} aria-label="Article">
                        <option value="">— article —</option>
                        {stocked.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
                      </Select>
                    </div>
                    {p?.itemType === "variant" ? (
                      <Select value={l.variantId} onChange={(e) => setLine(i, { variantId: e.target.value })} aria-label="Variante">
                        <option value="">— taille / couleur —</option>
                        {p.variants.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
                      </Select>
                    ) : (
                      <Select value={l.packagingId} onChange={(e) => setLine(i, { packagingId: e.target.value })} aria-label="Unité reçue" disabled={!p}>
                        <option value="">{p ? p.unit : "unité"}</option>
                        {p?.packagings.map((k) => <option key={k.id} value={k.id}>{k.label}</option>)}
                      </Select>
                    )}
                    <Input inputMode="decimal" value={l.qty} onChange={(e) => setLine(i, { qty: e.target.value })} placeholder="Qté" aria-label="Quantité" />
                    <Input inputMode="decimal" value={l.cost} onChange={(e) => setLine(i, { cost: e.target.value })} placeholder={`Coût / ${pack?.label ?? p?.unit ?? "unité"}`} aria-label="Coût unitaire" />
                    <Button variant="ghost" className="px-2" onClick={() => setLines((ls) => (ls.length > 1 ? ls.filter((_, j) => j !== i) : [{ ...EMPTY_LINE }]))} aria-label="Retirer la ligne">
                      <Trash2 className="size-4" />
                    </Button>
                    {p?.itemType === "batch" && (
                      <>
                        <Input value={l.lotNumber} onChange={(e) => setLine(i, { lotNumber: e.target.value })} placeholder="N° de lot *" className="sm:col-span-2" />
                        <Input type="date" value={l.expiresOn} onChange={(e) => setLine(i, { expiresOn: e.target.value })} aria-label="Péremption" className="sm:col-span-2" />
                      </>
                    )}
                    {pack && l.qty && (
                      <p className="text-xs text-muted-foreground sm:col-span-6">
                        = {Number(l.qty.replace(",", ".")) * (pack.factor / (p?.unitFactor || 1))} {p?.unit} ajoutés au stock
                      </p>
                    )}
                  </div>
                );
              })}
              <Button variant="soft" className="min-h-9" onClick={() => setLines((ls) => [...ls, { ...EMPTY_LINE }])}>
                <Plus className="size-4" /> Ligne
              </Button>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <ApiErrorText error={error || undefined} />
                {ok && <p className="text-sm font-medium text-success">{ok}</p>}
              </div>
              <Button onClick={receive} loading={busy}>Enregistrer la réception</Button>
            </div>
          </div>
        </Card>
      )}

      <Card title="Lots et péremptions" subtitle="Vente FEFO : le lot qui expire le plus tôt part en premier. Un lot périmé ou bloqué n’est jamais vendu." icon={CalendarClock}>
        {alerts.length > 0 && (
          <p className="mb-3 rounded-card bg-warning-soft p-3 text-sm font-medium text-warning">
            {alerts.length} lot(s) périmé(s) ou expirant sous 30 jours avec du stock : retirez-les (mouvement « Péremption ») ou vendez-les en priorité.
          </p>
        )}
        {batches.isLoading ? (
          <div className="flex justify-center py-4"><Spinner /></div>
        ) : (batches.data?.length ?? 0) === 0 ? (
          <EmptyState icon={CalendarClock} title="Aucun lot" hint="Les articles « avec lots » (pharmacie, périssables) apparaîtront ici à la réception." />
        ) : (
          <ul className="divide-y divide-border">
            {batches.data?.map((b) => (
              <li key={`${b.id}-${b.branchName ?? ""}`} className="flex flex-wrap items-center justify-between gap-2 py-2.5">
                <div className="min-w-0">
                  <p className="truncate text-sm font-semibold">{b.productName} · lot {b.lotNumber}</p>
                  <p className="truncate text-xs text-muted-foreground">
                    {b.expiresOn ? `exp. ${new Date(`${b.expiresOn}T00:00:00`).toLocaleDateString("fr-FR")}` : "sans date"}
                    {b.daysLeft !== null && b.daysLeft >= 0 ? ` (J-${b.daysLeft})` : ""}
                    {b.branchName ? ` · ${b.branchName}` : ""}
                    {b.blockedReason ? ` · ${b.blockedReason}` : ""}
                  </p>
                </div>
                <div className="flex shrink-0 flex-wrap items-center gap-2">
                  <Badge tone={STATUS[b.status].tone}>{STATUS[b.status].label}</Badge>
                  <span className="text-sm font-bold tabular-nums">{formatQty(b.qtyBase, b.unitFactor, b.unit)}</span>
                  {canBlock && b.status !== "expired" && (
                    <>
                      <input
                        value={blockReason[b.id] ?? ""}
                        onChange={(e) => setBlockReason((r) => ({ ...r, [b.id]: e.target.value }))}
                        placeholder="motif"
                        className="w-28 rounded-control border border-border bg-surface-raised px-2 py-1 text-xs"
                      />
                      <Button variant="outline" className="min-h-9 px-2 text-xs" onClick={() => toggleBlock(b)}>
                        {b.status === "blocked" ? <><ShieldCheck className="size-3.5" /> Débloquer</> : <><ShieldBan className="size-3.5" /> Bloquer</>}
                      </Button>
                    </>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
