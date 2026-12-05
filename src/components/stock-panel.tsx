"use client";

/**
 * Phase 2 (ADR-0018) — Stock panel: derived positions per branch, new
 * movements (purchase / adjustment) and atomic inter-branch transfers.
 *
 * Pedagogy (ADR-0004 / D1): a movement is a DOCUMENT. There is no edit or
 * delete button anywhere in this panel — correcting a stock error means
 * recording a new `adjustment` with a mandatory reason. The history list is
 * intentionally read-only.
 */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import {
  AlertTriangle,
  ArrowLeftRight,
  Boxes,
  History,
  PackagePlus,
} from "lucide-react";
import {
  ApiErrorText,
  Badge,
  Button,
  Card,
  EmptyState,
  Field,
  Input,
  Segmented,
  Select,
  Spinner,
} from "@/components/ui";
import { getJson, patchJson, postJson } from "@/lib/http-client";
import { userFacingError } from "@/lib/user-facing-error";
import { formatQty, toMilli } from "@/lib/catalog-units";

interface Branch {
  id: string;
  name: string;
  isActive?: boolean;
}
interface TransferRow {
  id: string;
  reference: string;
  status: "in_transit" | "received" | "cancelled";
  fromBranchId: string;
  fromBranchName: string;
  toBranchId: string;
  toBranchName: string;
  shippedAt: string;
  receivedAt: string | null;
  cancelledAt: string | null;
  items: { productId: string; name: string; qty: number }[];
}
const TRANSFER_STATUS: Record<TransferRow["status"], { label: string; tone: "warning" | "success" | "neutral" }> = {
  in_transit: { label: "En route", tone: "warning" },
  received: { label: "Reçu", tone: "success" },
  cancelled: { label: "Annulé", tone: "neutral" },
};
interface Product {
  id: string;
  name: string;
  sku: string | null;
  unit: string;
  kind?: string;
  itemType?: string;
  variants?: { id: string; name: string }[];
}
interface BatchLite {
  id: string;
  productId: string;
  lotNumber: string;
  expiresOn: string | null;
  branchId: string | null;
  qtyBase: number;
  status: string;
}
interface Position {
  branchId: string;
  branchName: string;
  productId: string;
  productName: string;
  sku: string | null;
  unit: string;
  qty: number;
  qtyBase?: number;
  unitFactor?: number;
  unusableQtyBase?: number;
  lowStockThreshold: number | null;
  lowStock: boolean;
}
interface Movement {
  id: string;
  type: MovementType;
  qtyDelta: number;
  variantName?: string | null;
  lotNumber?: string | null;
  unit?: string | null;
  unitFactor?: number | null;
  branchId: string;
  branchName: string | null;
  productName: string | null;
  sku: string | null;
  reference: string | null;
  reason: string | null;
  createdAt: string;
}

type MovementType =
  | "purchase" | "adjustment" | "transfer_in" | "transfer_out" | "sale" | "return"
  | "loss" | "breakage" | "expiry" | "consumption";
type FormType = "purchase" | "adjustment" | "loss" | "breakage" | "expiry";

const TYPE_LABELS: Record<MovementType, string> = {
  purchase: "Achat",
  adjustment: "Ajustement",
  transfer_in: "Transfert entrant",
  transfer_out: "Transfert sortant",
  sale: "Vente",
  return: "Retour",
  loss: "Perte",
  breakage: "Casse",
  expiry: "Retrait péremption",
  consumption: "Consommation recette",
};

export function StockPanel({ canEdit }: { canEdit: boolean }) {
  const qc = useQueryClient();

  const branches = useQuery({
    queryKey: ["branches"],
    queryFn: () => getJson<Branch[]>("/api/branches"),
  });
  const products = useQuery({
    queryKey: ["products-stock"],
    queryFn: () => getJson<Product[]>("/api/products"),
  });
  const positions = useQuery({
    queryKey: ["stock-positions"],
    queryFn: () => getJson<Position[]>("/api/stock"),
  });
  const movements = useQuery({
    queryKey: ["stock-movements"],
    queryFn: () => getJson<Movement[]>("/api/stock/movements?limit=30"),
  });
  const transfers = useQuery({
    queryKey: ["stock-transfers"],
    queryFn: () => getJson<TransferRow[]>("/api/stock/transfers"),
  });
  const batches = useQuery({
    queryKey: ["catalog-batches"],
    queryFn: () => getJson<BatchLite[]>("/api/catalog/batches"),
    enabled: canEdit,
  });

  function invalidate() {
    qc.invalidateQueries({ queryKey: ["stock-positions"] });
    qc.invalidateQueries({ queryKey: ["stock-movements"] });
    qc.invalidateQueries({ queryKey: ["catalog-batches"] });
    qc.invalidateQueries({ queryKey: ["stock-transfers"] });
    qc.invalidateQueries({ queryKey: ["command-center"] });
  }

  const [busy, setBusy] = useState<string | undefined>();
  const [error, setError] = useState("");

  // Movement form -------------------------------------------------------------
  const [mType, setMType] = useState<FormType>("purchase");
  const [mVariant, setMVariant] = useState("");
  const [mBatch, setMBatch] = useState("");
  const [mBranch, setMBranch] = useState("");
  const [mProduct, setMProduct] = useState("");
  const [mQty, setMQty] = useState("");
  const [mDirection, setMDirection] = useState<"in" | "out">("in");
  const [mReason, setMReason] = useState("");

  // Transfer form -------------------------------------------------------------
  const [tFrom, setTFrom] = useState("");
  const [tTo, setTTo] = useState("");
  const [tProduct, setTProduct] = useState("");
  const [tQty, setTQty] = useState("");
  const [tVariant, setTVariant] = useState("");
  // One key per transfer form: a double tap or a retry never ships twice.
  const [tKey, setTKey] = useState(() => `trf-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`);
  const activeBranches = (branches.data ?? []).filter((b) => b.isActive !== false);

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

  async function record() {
    await run("move", async () => {
      if (!mBranch) throw new Error("Choisissez la succursale.");
      if (!mProduct) throw new Error("Choisissez le produit.");
      // 0022 — decimal quantities (1,5 kg) are validated exactly server-side.
      if (toMilli(mQty) === null) throw new Error("Quantité invalide (3 décimales max).");
      const product = stockProducts.find((p) => p.id === mProduct);
      if (product?.itemType === "variant" && !mVariant) throw new Error("Choisissez la taille / couleur.");
      if (product?.itemType === "batch" && !mBatch) throw new Error("Choisissez le lot (pour un achat, utilisez la Réception rapide).");
      const body: Record<string, unknown> = {
        type: mType,
        branchId: mBranch,
        productId: mProduct,
        qty: mQty.trim(),
      };
      if (mVariant) body.variantId = mVariant;
      if (mBatch) body.batchId = mBatch;
      if (mType !== "purchase") {
        if (!mReason.trim() || mReason.trim().length < 3)
          throw new Error("Un motif est obligatoire (inventaire, casse, péremption…).");
        body.reason = mReason.trim();
      }
      if (mType === "adjustment") body.direction = mDirection;
      await postJson("/api/stock/movements", body);
      setMQty("");
      setMReason("");
    });
  }

  async function transfer() {
    await run("transfer", async () => {
      if (!tFrom) throw new Error("Choisissez la succursale d'origine.");
      if (!tTo) throw new Error("Choisissez la succursale de destination.");
      if (tFrom === tTo) throw new Error("Origine et destination doivent différer.");
      if (!tProduct) throw new Error("Choisissez le produit.");
      if (toMilli(tQty) === null) throw new Error("Quantité invalide (3 décimales max).");
      const product = stockProducts.find((p) => p.id === tProduct);
      if (product?.itemType === "variant" && !tVariant) throw new Error("Choisissez la taille / couleur à transférer.");
      // 0024 — step 1: the goods LEAVE the origin ("en route"); the
      // destination confirms with « Reçu » (step 2).
      await postJson("/api/stock/transfers", {
        fromBranchId: tFrom,
        toBranchId: tTo,
        items: [{ productId: tProduct, qty: tQty.trim(), ...(tVariant ? { variantId: tVariant } : {}) }],
        idempotencyKey: tKey,
      });
      setTQty("");
      setTKey(`trf-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`);
    });
  }

  // Active goods with their own stock (services and recipe dishes excluded).
  const stockProducts = (products.data ?? []).filter(
    (p) => p.unit && (p.kind ?? "product") === "product" && p.itemType !== "recipe",
  );
  const mProductObj = stockProducts.find((p) => p.id === mProduct);
  const tProductObj = stockProducts.find((p) => p.id === tProduct);
  const mLots = (batches.data ?? []).filter(
    (b) => b.productId === mProduct && (!mBranch || b.branchId === mBranch) && b.qtyBase > 0,
  );

  return (
    <Card
      title="Stock"
      subtitle="Positions par succursale — registre append-only, corrigé par ajustement."
      icon={Boxes}
    >
      <div className="space-y-5">
        {/* Positions */}
        <section>
          <h3 className="mb-2 flex items-center gap-2 text-sm font-bold">
            <Boxes className="size-4 text-muted-foreground" /> Positions
          </h3>
          {positions.isLoading ? (
            <div className="flex justify-center py-4"><Spinner /></div>
          ) : positions.isError ? (
            <EmptyState icon={Boxes} title="Accès refusé" hint={positions.error instanceof Error ? userFacingError(positions.error.message) : "Vous n’avez pas le droit de consulter le stock."} />
          ) : (positions.data?.length ?? 0) === 0 ? (
            <EmptyState icon={Boxes} title="Aucun stock" hint="Enregistrez un achat pour alimenter une succursale." />
          ) : (
            <ul className="divide-y divide-border">
              {positions.data?.map((p, i) => (
                <li key={`${p.branchId}-${p.productId}-${i}`} className="flex items-center justify-between gap-3 py-2.5">
                  <div className="min-w-0">
                    <p className="truncate text-sm font-semibold">{p.productName}</p>
                    <p className="truncate text-xs text-muted-foreground">{p.branchName}</p>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    {p.lowStock && (
                      <Badge tone="warning">
                        <AlertTriangle className="mr-1 size-3" /> bas
                      </Badge>
                    )}
                    {(p.unusableQtyBase ?? 0) > 0 && (
                      <Badge tone="danger">
                        dont {formatQty(p.unusableQtyBase ?? 0, p.unitFactor ?? 1, p.unit)} périmé/bloqué
                      </Badge>
                    )}
                    <span className="text-sm font-bold tabular-nums">
                      {p.qty.toLocaleString("fr-FR", { maximumFractionDigits: 3 })} <span className="font-normal text-muted-foreground">{p.unit}</span>
                    </span>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>

        {canEdit && (
          <>
            {/* New movement */}
            <section className="space-y-3 rounded-card border border-border bg-surface p-3">
              <h3 className="flex items-center gap-2 text-sm font-bold">
                <PackagePlus className="size-4 text-muted-foreground" /> Nouveau mouvement
              </h3>
              <Segmented
                value={mType}
                onChange={setMType}
                options={[
                  { value: "purchase", label: "Achat" },
                  { value: "adjustment", label: "Ajustement" },
                  { value: "loss", label: "Perte" },
                  { value: "breakage", label: "Casse" },
                  { value: "expiry", label: "Péremption" },
                ]}
              />
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label="Succursale">
                  <Select value={mBranch} onChange={(e) => setMBranch(e.target.value)}>
                    <option value="">— choisir —</option>
                    {activeBranches.map((b) => (
                      <option key={b.id} value={b.id}>{b.name}</option>
                    ))}
                  </Select>
                </Field>
                <Field label="Produit">
                  <Select value={mProduct} onChange={(e) => { setMProduct(e.target.value); setMVariant(""); setMBatch(""); }}>
                    <option value="">— choisir —</option>
                    {stockProducts.map((p) => (
                      <option key={p.id} value={p.id}>{p.name}</option>
                    ))}
                  </Select>
                </Field>
                {mProductObj?.itemType === "variant" && (
                  <Field label="Taille / couleur">
                    <Select value={mVariant} onChange={(e) => setMVariant(e.target.value)}>
                      <option value="">— choisir —</option>
                      {(mProductObj.variants ?? []).map((v) => (
                        <option key={v.id} value={v.id}>{v.name}</option>
                      ))}
                    </Select>
                  </Field>
                )}
                {mProductObj?.itemType === "batch" && (
                  <Field label="Lot">
                    <Select value={mBatch} onChange={(e) => setMBatch(e.target.value)}>
                      <option value="">— choisir —</option>
                      {mLots.map((b) => (
                        <option key={`${b.id}-${b.branchId ?? ""}`} value={b.id}>
                          {b.lotNumber}{b.expiresOn ? ` · exp. ${b.expiresOn}` : ""}{b.status !== "ok" ? ` · ${b.status}` : ""}
                        </option>
                      ))}
                    </Select>
                  </Field>
                )}
                <Field label={`Quantité${mProductObj ? ` (${mProductObj.unit})` : ""}`}>
                  <Input inputMode="decimal" value={mQty} onChange={(e) => setMQty(e.target.value)} placeholder="10" />
                </Field>
                {mType !== "purchase" && (
                  <Field label="Motif (obligatoire)">
                    <Input value={mReason} onChange={(e) => setMReason(e.target.value)} placeholder={mType === "expiry" ? "Destruction PV n°…" : mType === "breakage" ? "Casier tombé…" : "Inventaire, vol constaté…"} />
                  </Field>
                )}
                {mType === "adjustment" && (
                  <>
                    <Field label="Sens">
                      <Select value={mDirection} onChange={(e) => setMDirection(e.target.value as "in" | "out")}>
                        <option value="in">Entrée (+)</option>
                        <option value="out">Sortie (−)</option>
                      </Select>
                    </Field>
                  </>
                )}
              </div>
              <div className="flex items-center justify-between gap-3">
                <ApiErrorText error={busy === "move" || busy === "transfer" ? undefined : error} />
                <Button onClick={record} disabled={busy === "move"}>
                  {busy === "move" ? <Spinner /> : "Enregistrer"}
                </Button>
              </div>
            </section>

            {/* Transfer */}
            <section className="space-y-3 rounded-card border border-border bg-surface p-3">
              <h3 className="flex items-center gap-2 text-sm font-bold">
                <ArrowLeftRight className="size-4 text-muted-foreground" /> Transfert entre succursales
              </h3>
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label="Depuis">
                  <Select value={tFrom} onChange={(e) => setTFrom(e.target.value)}>
                    <option value="">— choisir —</option>
                    {activeBranches.map((b) => (
                      <option key={b.id} value={b.id}>{b.name}</option>
                    ))}
                  </Select>
                </Field>
                <Field label="Vers">
                  <Select value={tTo} onChange={(e) => setTTo(e.target.value)}>
                    <option value="">— choisir —</option>
                    {activeBranches.map((b) => (
                      <option key={b.id} value={b.id}>{b.name}</option>
                    ))}
                  </Select>
                </Field>
                <Field label="Produit">
                  <Select value={tProduct} onChange={(e) => { setTProduct(e.target.value); setTVariant(""); }}>
                    <option value="">— choisir —</option>
                    {stockProducts.map((p) => (
                      <option key={p.id} value={p.id}>{p.name}</option>
                    ))}
                  </Select>
                </Field>
                {tProductObj?.itemType === "variant" && (
                  <Field label="Taille / couleur">
                    <Select value={tVariant} onChange={(e) => setTVariant(e.target.value)}>
                      <option value="">— choisir —</option>
                      {(tProductObj.variants ?? []).map((v) => (
                        <option key={v.id} value={v.id}>{v.name}</option>
                      ))}
                    </Select>
                  </Field>
                )}
                <Field label={`Quantité${tProductObj ? ` (${tProductObj.unit})` : ""}`}>
                  <Input inputMode="decimal" value={tQty} onChange={(e) => setTQty(e.target.value)} placeholder="5" />
                </Field>
              </div>
              <div className="flex items-center justify-between gap-3">
                <ApiErrorText error={busy === "transfer" ? undefined : error} />
                <Button variant="outline" onClick={transfer} disabled={busy === "transfer"}>
                  {busy === "transfer" ? <Spinner /> : "Envoyer"}
                </Button>
              </div>
              <p className="text-xs text-muted-foreground">
                ① « Envoyer » : le stock quitte la succursale de départ (en route). ② À l’arrivée, la succursale qui reçoit touche « Reçu » : le stock y entre.
              </p>
            </section>
          </>
        )}

        {/* 0024 — Transfers with their status (en route → reçu / annulé) */}
        {(transfers.data?.length ?? 0) > 0 && (
          <section>
            <h3 className="mb-2 flex items-center gap-2 text-sm font-bold">
              <ArrowLeftRight className="size-4 text-muted-foreground" /> Transferts
            </h3>
            <ul className="space-y-2">
              {transfers.data!.slice(0, 15).map((t) => (
                <li key={t.id} className={`rounded-control border p-3 text-sm ${t.status === "in_transit" ? "border-warning/50 bg-surface-raised" : "border-border bg-surface"}`}>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="font-semibold">
                      {t.fromBranchName} → {t.toBranchName}
                    </p>
                    <Badge tone={TRANSFER_STATUS[t.status].tone}>{TRANSFER_STATUS[t.status].label}</Badge>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {t.reference} · {new Date(t.shippedAt).toLocaleString("fr-FR", { dateStyle: "short", timeStyle: "short" })} · {t.items.map((i) => `${i.name} × ${i.qty}`).join(", ")}
                  </p>
                  {t.status === "in_transit" && canEdit && (
                    <div className="mt-2 flex gap-2">
                      <Button className="h-10 flex-1 text-xs" disabled={busy === `rcv-${t.id}`} onClick={() => run(`rcv-${t.id}`, () => patchJson("/api/stock/transfers", { id: t.id, action: "receive" }))}>
                        {busy === `rcv-${t.id}` ? <Spinner /> : "✓ Reçu"}
                      </Button>
                      <Button variant="ghost" className="h-10 text-xs" disabled={busy === `cnl-${t.id}`} onClick={() => { if (window.confirm("Annuler ce transfert ? Le stock revient à la succursale de départ.")) void run(`cnl-${t.id}`, () => patchJson("/api/stock/transfers", { id: t.id, action: "cancel" })); }}>
                        Annuler
                      </Button>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          </section>
        )}

        {/* History — read-only by design (ADR-0004) */}
        <section>
          <h3 className="mb-2 flex items-center gap-2 text-sm font-bold">
            <History className="size-4 text-muted-foreground" /> Historique
            <span className="text-xs font-normal text-muted-foreground">
              — sans édition : corriger = nouvel ajustement
            </span>
          </h3>
          {movements.isLoading ? (
            <div className="flex justify-center py-4"><Spinner /></div>
          ) : movements.isError ? (
            <p className="text-sm text-danger">Accès refusé — {movements.error instanceof Error ? userFacingError(movements.error.message) : "vous n’avez pas le droit de consulter les mouvements."}</p>
          ) : (movements.data?.length ?? 0) === 0 ? (
            <p className="text-sm text-muted-foreground">Aucun mouvement enregistré.</p>
          ) : (
            <ul className="divide-y divide-border">
              {movements.data?.map((m) => (
                <li key={m.id} className="flex items-center justify-between gap-3 py-2.5">
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium">
                      {TYPE_LABELS[m.type] ?? m.type} · {m.productName ?? "—"}
                      {m.variantName ? ` · ${m.variantName}` : ""}
                      {m.lotNumber ? ` · lot ${m.lotNumber}` : ""}
                    </p>
                    <p className="truncate text-xs text-muted-foreground">
                      {new Date(m.createdAt).toLocaleString("fr-FR")}
                      {m.branchName ? ` · ${m.branchName}` : ""}
                      {m.reference ? ` · ${m.reference}` : ""}
                      {m.reason ? ` · ${m.reason}` : ""}
                    </p>
                  </div>
                  <span
                    className={`shrink-0 text-sm font-bold tabular-nums ${
                      m.qtyDelta >= 0 ? "text-success" : "text-danger"
                    }`}
                  >
                    {m.qtyDelta >= 0 ? "+" : ""}
                    {m.unitFactor && m.unitFactor > 1 && m.unit
                      ? formatQty(m.qtyDelta, m.unitFactor, m.unit)
                      : m.qtyDelta}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </Card>
  );
}
