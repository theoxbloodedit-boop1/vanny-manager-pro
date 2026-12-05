"use client";

import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { useRouter } from "next/navigation";
import {
  useQuery,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import {
  Store,
  Printer,
  Plus,
  Trash2,
  Check,
  RefreshCw,
  Phone,
  Send,
  Receipt,
  Wifi,
  Package,
  CircleDollarSign,
  CloudOff,
  CloudCheck,
  MessageSquare,
  FileText,
  ScanLine,
  Undo2,
  RotateCcw,
  ArrowLeft,
} from "lucide-react";
import {
  Button,
  Card,
  Input,
  Field,
  Select,
  Badge,
  ApiErrorText,
  EmptyState,
} from "@/components/ui";
import { Reveal } from "@/components/motion";
import { ApprovalBlockedNotice } from "@/components/approval-blocked-notice";
import { OrgAccessBanner, OrgSuspendedScreen, type ClientAccess } from "@/components/org-access-notice";
import {
  connectPrinter,
  disconnectPrinter,
  getBluetoothAvailability,
  printTicket,
  buildTicket,
  type PrinterDevice,
} from "@/lib/printer";
import { buildInvoicePdf, shareInvoicePdf, type InvoiceData } from "@/lib/invoice";
import { readApiResponse } from "@/lib/api-response";
import { removeSyncedSale } from "@/lib/sales-queue";
import { findBarcodeMatch } from "@/lib/barcode-match";
import { CURRENCY_EXPONENTS, formatMinor } from "@/lib/money";
import { lineTotalMinor, toMilli } from "@/lib/catalog-units";
import { MemberBlockedScreen, TeamBar } from "@/components/team-bar";
import { signOut } from "@/lib/auth-client";

interface Branch {
  id: string;
  name: string;
  /** 0024 — role of the signed-in person in THIS branch (server-computed). */
  myRoleLabel?: string;
  myStatus?: "active" | "suspended";
  isActive?: boolean;
}

const POS_BRANCH_KEY = "vanny:pos-branch";
interface Product {
  id: string;
  name: string;
  barcode?: string | null;
  sku?: string | null;
  categoryName?: string | null;
  priceUsdMinor?: number | null;
  priceCdfMinor?: number | null;
  totalStock?: number | null;
  hasImage?: boolean;
  variants?: Array<{ id: string; name: string; barcode?: string | null; priceUsdMinor?: number | null; priceCdfMinor?: number | null; stock?: number | null }>;
  // 0022 — multi-activity catalogue (absent on legacy payloads → simple/1).
  itemType?: string;
  unit?: string;
  unitFactor?: number;
  unusableStock?: number;
  packagings?: Array<{ id: string; label: string; factor: number; barcode?: string | null; canSell: boolean; priceUsdMinor?: number | null; priceCdfMinor?: number | null }>;
}
interface Customer {
  id: string;
  name: string;
  phone: string | null;
  creditMinor: string;
}
interface SaleItem {
  productId: string;
  name: string;
  qty: number;
  unitPriceMinor: number;
  variantId?: string;
  /** 0022 — whole packaging sold (casier, carton…) at its own price. */
  packagingId?: string;
  /** Divisible unit (kg, L): decimal quantities allowed (3 decimals). */
  decimal?: boolean;
  unitLabel?: string;
  cartKey: string;
}

/** Exact line total (decimal quantities rounded to the minor unit, like the server). */
function lineMinor(c: { qty: number; unitPriceMinor: number }): number {
  const milli = toMilli(c.qty);
  return milli === null ? Math.round(c.qty * c.unitPriceMinor) : lineTotalMinor(milli, c.unitPriceMinor);
}
const fmtQty = (q: number) => q.toLocaleString("fr-FR", { maximumFractionDigits: 3 });
interface Sale {
  id: string;
  branchId: string;
  customerId: string | null;
  sellerName: string | null;
  totalMinor: string;
  discountMinor: number;
  currency: string;
  paymentMethod: string;
  status: string;
  createdAt: string;
}

type Currency = "USD" | "CDF";
const CURRENCIES: Currency[] = ["USD", "CDF"];

interface PendingSale {
  branchId: string;
  currency: Currency;
  paymentMethod: string;
  /**
   * ADR-0025 — clé idéempotente (UUID) générée côté client. Rend la vente
   * réentrante sûre : une re-soumission (double pression, retry réseau, flush
   * de la queue hors-ligne) retourne la vente originale au lieu de créer un
   * doublon. Conservée dans la queue pour que le flush soit lui aussi sûr.
   */
  idempotencyKey: string;
  /** Remise en minor units (≤ total). 0 = aucune remise. */
  discountMinor?: number;
  promotionId?: string | undefined;
  customerId?: string | undefined;
  customerName?: string | undefined;
  customerPhone?: string | undefined;
  items: Array<Omit<SaleItem, "cartKey">>;
}

/** Génère une clé idéempotente côté client (UUID v4 via Web Crypto). */
function newIdempotencyKey(): string {
  try {
    return crypto.randomUUID();
  } catch {
    // Fallback sans crypto.randomUUID (ancien navigateur) : UUID v4 manuel.
    return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
      const r = (Math.random() * 16) | 0;
      const v = c === "x" ? r : (r & 0x3) | 0x8;
      return v.toString(16);
    });
  }
}

/** Méthodes de paiement du moteur de vente. */
const PAYMENT_METHODS: Array<{ value: string; label: string }> = [
  { value: "cash", label: "Argent comptant" },
  { value: "card", label: "Carte / Mobile Money" },
  { value: "transfer", label: "Virement" },
  { value: "credit", label: "Crédit client" },
];

/**
 * Queue hors-ligne : ventes enregistrées sans réseau, synchronisées au rebond.
 * 0023 — Y1 : une file PAR UTILISATEUR (un téléphone partagé ne mélange plus
 * les ventes de deux vendeurs). L'ancienne file commune (v1) est reprise une
 * seule fois par le premier utilisateur connecté — comme avant — puis vidée.
 */
const LEGACY_QUEUE_KEY = "vanny:sales-queue:v1";
const queueKey = (userId: string) => `vanny:sales-queue:v2:${userId}`;
const failedKey = (userId: string) => `vanny:sales-failed:v2:${userId}`;

/** A queued sale the server refused (stock, rights…): kept, never lost, shown to the seller. */
interface FailedSale extends PendingSale {
  failedAt: string;
  reason: string;
}

function readList<T>(key: string): T[] {
  if (typeof window === "undefined") return [];
  try {
    const v = JSON.parse(window.localStorage.getItem(key) ?? "[]") as unknown;
    return Array.isArray(v) ? (v as T[]) : [];
  } catch {
    return [];
  }
}
function writeList<T>(key: string, items: T[]) {
  if (typeof window === "undefined") return;
  if (items.length === 0) window.localStorage.removeItem(key);
  else window.localStorage.setItem(key, JSON.stringify(items));
}
function readQueue(userId: string): PendingSale[] {
  if (!userId) return [];
  const legacy = readList<PendingSale>(LEGACY_QUEUE_KEY);
  if (legacy.length > 0) {
    const own = readList<PendingSale>(queueKey(userId));
    const keys = new Set(own.map((x) => x.idempotencyKey));
    writeList(queueKey(userId), [...own, ...legacy.filter((x) => !keys.has(x.idempotencyKey))]);
    writeList(LEGACY_QUEUE_KEY, []);
  }
  return readList<PendingSale>(queueKey(userId));
}
function writeQueue(userId: string, items: PendingSale[]) {
  if (userId) writeList(queueKey(userId), items);
}

/** POST one queued sale; tells a network problem apart from a refusal. */
async function syncOneSale(sale: PendingSale): Promise<{ ok: true } | { ok: false; retry: boolean; message: string }> {
  try {
    const res = await fetch("/api/sales", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(sale) });
    if (res.ok) return { ok: true };
    const data = (await res.json().catch(() => ({}))) as { message?: string };
    // 4xx = refused for good (stock, rights, validation) → do not block the queue.
    // 401/408/429 and 5xx = temporary → retry later.
    const retry = res.status >= 500 || res.status === 401 || res.status === 408 || res.status === 429;
    return { ok: false, retry, message: data.message || `Refusée par le serveur (HTTP ${res.status})` };
  } catch {
    return { ok: false, retry: true, message: "Réseau indisponible" };
  }
}

async function getJson<T>(path: string): Promise<T> {
  const res = await fetch(path, { cache: "no-store" });
  const data = await readApiResponse<T>(res, "Requête impossible");
  if (data === null) throw new Error("Le serveur n’a pas renvoyé les données attendues. Réessayez.");
  return data;
}
async function postJson<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return (await readApiResponse<T>(res, "Action impossible")) as T;
}

export default function SalesPage() {
  const qc = useQueryClient();
  const router = useRouter();
  // 0023 — the seller's own choice (remembered on this device); the Owner may impose it.
  const [modePref, setModePref] = useState<"simple" | "expert" | null>(null);
  const [checkoutOpen, setCheckoutOpen] = useState(false);
  const [received, setReceived] = useState("");
  const [showCustomer, setShowCustomer] = useState(false);
  const [lastSaleNotice, setLastSaleNotice] = useState("");

  const [pickedBranchId, setBranchId] = useState("");
  const [cart, setCart] = useState<SaleItem[]>([]);
  const [selectedVariants, setSelectedVariants] = useState<Record<string, string>>({});
  const [promotionId, setPromotionId] = useState("");
  const [customerName, setCustomerName] = useState("");
  const [customerPhone, setCustomerPhone] = useState("");
  const [customerId, setCustomerId] = useState<string | null>(null);
  const [customerSearch, setCustomerSearch] = useState("");
  const [error, setError] = useState("");
  const [printer, setPrinter] = useState<PrinterDevice | null>(null);
  const [printerName, setPrinterName] = useState<string>("");
  const [bluetoothAvailable, setBluetoothAvailable] = useState<boolean | null>(null);
  const intentionalPrinterDisconnect = useRef(false);
  const checkoutIdempotencyKey = useRef<{ fingerprint: string; key: string } | null>(null);
  const [currency, setCurrency] = useState<Currency>("CDF");
  const [paymentMethod, setPaymentMethod] = useState<string>("cash");
  const [discountInput, setDiscountInput] = useState<string>("");
  const [barcode, setBarcode] = useState<string>("");
  const [productSearch, setProductSearch] = useState("");
  const [online, setOnline] = useState<boolean>(
    () => (typeof navigator === "undefined" ? true : navigator.onLine),
  );
  // 0023 — queue counters are derived from localStorage (per user); bump to refresh.
  const [queueTick, setQueueTick] = useState(0);
  const bumpQueue = useCallback(() => setQueueTick((t) => t + 1), []);
  const [syncing, setSyncing] = useState(false);
  const queueOwner = useRef("");
  const [lastInvoice, setLastInvoice] = useState<{ data: InvoiceData; pdf: Blob } | null>(null);
  const [sendingInvoice, setSendingInvoice] = useState(false);
  const [actionError, setActionError] = useState<string>("");

  // All monetary values are minor units: USD uses cents; CDF has no sub-unit.
  const formatAmount = (minor: number) => formatMinor(minor, currency);

  // Synchronise la queue hors-ligne au rebond de la connexion (dans un callback
  // d'evenement, pas dans le corps de l'effect, pour eviter les renders en cascade).
  // 0023 — Y2 : une vente refusée (4xx) ne bloque plus toute la file : elle
  // passe dans « Ventes refusées » (jamais perdue) et le propriétaire est
  // prévenu ; une panne réseau/serveur arrête la passe et on réessaie plus tard.
  const flushing = useRef(false);
  const flushQueue = useCallback(async () => {
    const uid = queueOwner.current;
    if (!uid || flushing.current) return;
    if (typeof navigator !== "undefined" && !navigator.onLine) return;
    const queue = readQueue(uid);
    if (queue.length === 0) return;
    flushing.current = true;
    await Promise.resolve();
    setSyncing(true);
    const refused: FailedSale[] = [];
    try {
      for (const sale of queue) {
        const r = await syncOneSale(sale);
        if (r.ok) {
          writeQueue(uid, removeSyncedSale(readQueue(uid), sale.idempotencyKey));
        } else if (r.retry) {
          break;
        } else {
          refused.push({ ...sale, failedAt: new Date().toISOString(), reason: r.message });
          writeQueue(uid, removeSyncedSale(readQueue(uid), sale.idempotencyKey));
        }
      }
      if (refused.length > 0) {
        writeList(failedKey(uid), [...readList<FailedSale>(failedKey(uid)), ...refused]);
        await postJson("/api/notifications/sync-failed", { count: refused.length, reason: refused[0]!.reason.slice(0, 300) }).catch(() => undefined);
      }
    } finally {
      flushing.current = false;
      setSyncing(false);
      bumpQueue();
    }
    void qc.invalidateQueries({ queryKey: ["sales"] });
  }, [bumpQueue, qc]);

  useEffect(() => {
    const onOnline = () => {
      setOnline(true);
      void flushQueue();
    };
    const onOffline = () => setOnline(false);
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    return () => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
    };
  }, [flushQueue]);

  useEffect(() => {
    void getBluetoothAvailability()
      .then(setBluetoothAvailable)
      .catch(() => setBluetoothAvailable(false));
  }, []);

  useEffect(() => {
    if (!printer) return;
    const onDisconnected = () => {
      setPrinter(null);
      setPrinterName("");
      if (!intentionalPrinterDisconnect.current) {
        setError("La connexion Bluetooth à l’imprimante a été interrompue.");
      }
    };
    printer.device.addEventListener("gattserverdisconnected", onDisconnected);
    return () => printer.device.removeEventListener("gattserverdisconnected", onDisconnected);
  }, [printer]);

  const flushQueueMut = useMutation({
    mutationFn: async () => flushQueue(),
  });

  const me = useQuery<{
    authenticated?: boolean;
    user?: { id?: string; name?: string; emailVerified?: boolean; manuallyApproved?: boolean; cleared?: boolean };
    role?: string | null;
    permissions?: string[];
    organization?: { name?: string; brandName?: string | null; posMode?: "free" | "simple" | "expert" } | null;
    access?: ClientAccess | null;
    memberStatus?: "active" | "suspended" | "removed";
  }>({
    queryKey: ["me"],
    queryFn: () => getJson("/api/me"),
  });
  const uid = me.data?.user?.id ?? "";
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const pendingCount = useMemo(() => (uid ? readQueue(uid).length : 0), [uid, queueTick]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const failedSales = useMemo(() => (uid ? readList<FailedSale>(failedKey(uid)) : []), [uid, queueTick]);
  // 0023 — Y3 : la file se synchronise à l'ouverture, toutes les 30 s et au retour du réseau.
  useEffect(() => {
    queueOwner.current = uid;
    if (!uid) return;
    const first = window.setTimeout(() => {
      bumpQueue();
      void flushQueue();
    }, 0);
    const timer = window.setInterval(() => void flushQueue(), 30_000);
    return () => {
      window.clearTimeout(first);
      window.clearInterval(timer);
    };
  }, [uid, bumpQueue, flushQueue]);
  const orgName = me.data?.organization?.brandName || me.data?.organization?.name || "VANNY";
  const perms = me.data?.permissions ?? [];
  const canCancelSale = perms.includes("sales.cancel");
  const canRefundSale = perms.includes("sales.refund");
  // E7 — a seller sees HIS recent sales; supervisors see the whole branch.
  const seesAllSales = canCancelSale || perms.includes("reports.view");
  // 0023 — sale rhythm: imposed by the Owner, or the seller's own last choice.
  const forcedMode = me.data?.organization?.posMode === "simple" || me.data?.organization?.posMode === "expert" ? me.data.organization.posMode : null;
  const canUseProtectedOperations = Boolean(
    me.data && (me.data.role === "owner" || me.data.user?.cleared || me.data.user?.emailVerified || me.data.user?.manuallyApproved),
  );
  const approvalBlocked = Boolean(me.data?.authenticated && !canUseProtectedOperations);
  const canApplyManualDiscount = me.data?.permissions?.includes("sales.discount") ?? false;
  const canSellOnCredit = me.data?.permissions?.includes("sales.credit") ?? false;
  const sellerName = me.data?.user?.name ?? "Vendeur";
  const branches = useQuery<Branch[]>({
    queryKey: ["branches"],
    queryFn: () => getJson<Branch[]>("/api/branches"),
  });
  // 0024 — only the branches where this person may sell right now
  // (active branch, active assignment). The server re-checks on every sale.
  const usableBranches = (branches.data ?? []).filter((b) => b.isActive !== false && b.myStatus !== "suspended");
  // S1 — a single branch is selected automatically (no useless step).
  const onlyOneBranch = usableBranches.length === 1;
  const pickedIsUsable = usableBranches.some((b) => b.id === pickedBranchId);
  const branchId = (pickedIsUsable ? pickedBranchId : "") || (onlyOneBranch ? usableBranches[0]!.id : "");
  const currentBranch = usableBranches.find((b) => b.id === branchId);
  // Remember the last branch on this phone (never trusted by the server).
  useEffect(() => {
    if (pickedBranchId || usableBranches.length < 2) return;
    const saved = window.localStorage.getItem(POS_BRANCH_KEY);
    if (saved && usableBranches.some((b) => b.id === saved)) {
      const t = window.setTimeout(() => setBranchId(saved), 0);
      return () => window.clearTimeout(t);
    }
  }, [pickedBranchId, usableBranches]);
  const switchBranch = (id: string) => {
    if (id === branchId) return;
    setBranchId(id);
    if (id) window.localStorage.setItem(POS_BRANCH_KEY, id);
    // Fresh context: stock, prices, customers and history of the NEW branch.
    void qc.invalidateQueries({ predicate: (q) => q.queryKey[0] !== "branches" && q.queryKey[0] !== "me" });
  };
  const saleMode: "simple" | "expert" = forcedMode ?? modePref ?? "simple";
  useEffect(() => {
    const t = window.setTimeout(() => {
      const v = window.localStorage.getItem("vanny:pos-mode");
      if (v === "simple" || v === "expert") setModePref(v);
    }, 0);
    return () => window.clearTimeout(t);
  }, []);
  const chooseMode = (m: "simple" | "expert") => {
    setModePref(m);
    try {
      window.localStorage.setItem("vanny:pos-mode", m);
    } catch {
      /* private mode: choice kept for this visit only */
    }
  };
  // 0022 — stock shown for the SELECTED branch (a shared product has one stock per branch).
  const products = useQuery<Product[]>({
    queryKey: ["products", "pos", branchId || "all"],
    queryFn: () => getJson<Product[]>(branchId ? `/api/products?branchId=${branchId}` : "/api/products"),
    enabled: canUseProtectedOperations,
  });
  const promotions = useQuery<Array<{ id: string; name: string; kind: "percent" | "fixed"; currency: Currency | null; value: number; productId: string | null }>>({
    queryKey: ["active-promotions", currency],
    queryFn: () => getJson(`/api/promotions?active=1&currency=${currency}`),
    enabled: canUseProtectedOperations,
  });
  const customers = useQuery<Customer[]>({
    queryKey: ["customers"],
    queryFn: () => getJson<Customer[]>("/api/customers"),
    enabled: canUseProtectedOperations,
  });
  const sales = useQuery<Sale[]>({
    queryKey: ["sales", branchId || "all", seesAllSales ? "all" : "mine"],
    queryFn: () => getJson<Sale[]>(`/api/sales?branchId=${branchId || ""}&limit=15${seesAllSales ? "" : "&mine=1"}`),
    enabled: Boolean(branchId) && canUseProtectedOperations,
  });

  // Prix dans la devise de la caisse. USD et CDF sont strictement separes
  // (ADR-0005) : on ne convertit jamais. Si le produit n'a pas de prix dans
  // la devise choisie, il est invendable dans cette devise.
  const productPrice = (p: Product, variantId?: string): number | null => {
    const variant = p.variants?.find((v) => v.id === variantId);
    if (currency === "USD") return variant?.priceUsdMinor ?? p.priceUsdMinor ?? null;
    return variant?.priceCdfMinor ?? p.priceCdfMinor ?? null;
  };
  const hasPriceInCurrency = (p: Product): boolean => productPrice(p, selectedVariants[p.id]) !== null;
  const packagingPrice = (k: NonNullable<Product["packagings"]>[number]): number | null =>
    (currency === "USD" ? k.priceUsdMinor : k.priceCdfMinor) ?? null;
  /** Stock shown in the SALE unit: the selected variant's own stock for `variant` items. */
  const stockLabel = (p: Product): string => {
    const variantId = selectedVariants[p.id];
    const own = p.itemType === "variant" && variantId ? p.variants?.find((v) => v.id === variantId)?.stock : undefined;
    const q = own ?? p.totalStock;
    if (q === null || q === undefined) return "";
    const unusable = p.unusableStock ? ` (dont ${fmtQty(p.unusableStock)} périmé/bloqué)` : "";
    return ` · stock ${fmtQty(q)}${p.unit && p.unit !== "pièce" ? ` ${p.unit}` : ""}${unusable}`;
  };
  /** Stock connu et nul : on prévient AVANT l'encaissement (le serveur refuserait). */
  const isOutOfStock = (p: Product): boolean => {
    if (p.itemType === "service") return false;
    const variantId = selectedVariants[p.id];
    const own = p.itemType === "variant" && variantId ? p.variants?.find((v) => v.id === variantId)?.stock : undefined;
    const q = own ?? p.totalStock;
    return typeof q === "number" && q <= 0;
  };
  const needsVariant = (p: Product) => p.itemType === "variant" && !selectedVariants[p.id];
  const priceIn = (cur: "USD" | "CDF", x: { priceUsdMinor?: number | null; priceCdfMinor?: number | null }) =>
    (cur === "USD" ? x.priceUsdMinor : x.priceCdfMinor) ?? null;
  /**
   * Readable price for a tile/row. A product with sizes shows « dès 7 200 FC »
   * until a size is chosen (instead of the misleading « pas de prix CDF »).
   */
  const priceText = (p: Product): { text: string; ok: boolean } => {
    if (needsVariant(p)) {
      const prices = (p.variants ?? []).map((v) => priceIn(currency, v)).filter((x): x is number => x !== null);
      if (prices.length > 0) {
        const min = Math.min(...prices);
        return { text: min === Math.max(...prices) ? formatAmount(min) : `dès ${formatAmount(min)}`, ok: true };
      }
    }
    if (hasPriceInCurrency(p)) return { text: formatAmount(productPrice(p, selectedVariants[p.id])!), ok: true };
    const other = currency === "USD" ? "CDF" : "USD";
    const otherPriced = priceIn(other, p) !== null || (p.variants ?? []).some((v) => priceIn(other, v) !== null);
    return { text: otherPriced ? `Prix en ${other === "CDF" ? "FC" : "USD"} seulement` : "Sans prix", ok: false };
  };
  /** Why a product cannot be added right now — in plain words, never cut off. */
  const blockReason = (p: Product): { text: string; tone: "info" | "danger" } | null => {
    if (needsVariant(p)) return { text: "👇 Choisir la taille", tone: "info" };
    if (!hasPriceInCurrency(p)) {
      const other = currency === "USD" ? "CDF" : "USD";
      const otherPriced = priceIn(other, p) !== null || (p.variants ?? []).some((v) => priceIn(other, v) !== null);
      return otherPriced
        ? { text: `Vendu en ${other === "CDF" ? "FC" : "USD"} : touchez ${other} en haut`, tone: "info" }
        : { text: "Pas de prix : voir Catalogue", tone: "danger" };
    }
    if (isOutOfStock(p)) return { text: "Stock 0 ici", tone: "danger" };
    return null;
  };
  const variantOptionLabel = (v: NonNullable<Product["variants"]>[number]) => {
    const price = priceIn(currency, v);
    const stockTxt = typeof v.stock === "number" ? (v.stock <= 0 ? " · épuisé" : ` · ${fmtQty(v.stock)} en stock`) : "";
    return `${v.name}${price !== null ? ` · ${formatAmount(price)}` : ""}${stockTxt}`;
  };
  const openVariantPicker = (p: Product) => {
    const el = document.getElementById(`variant-${p.id}`) as (HTMLSelectElement & { showPicker?: () => void }) | null;
    if (!el) return;
    el.focus();
    try {
      el.showPicker?.();
    } catch {
      /* focus is enough on browsers without showPicker */
    }
  };
  const visibleProducts = (products.data ?? []).filter((p) => {
    const term = productSearch.trim().toLocaleLowerCase("fr");
    return !term || [p.name, p.sku ?? "", p.barcode ?? "", p.categoryName ?? ""]
      .some((value) => value.toLocaleLowerCase("fr").includes(term));
  });

  const addProduct = (p: Product, explicitVariantId?: string, useSelectedVariant = true, packagingId?: string) => {
    const variantId = explicitVariantId ?? (useSelectedVariant ? selectedVariants[p.id] || undefined : undefined);
    const packaging = packagingId ? p.packagings?.find((k) => k.id === packagingId) : undefined;
    const price = packaging ? packagingPrice(packaging) : productPrice(p, variantId);
    if (price === null) return;
    if (p.itemType === "variant" && !variantId) {
      setError(`Choisissez la taille / couleur de « ${p.name} » avant de l’ajouter.`);
      return;
    }
    const cartKey = `${p.id}:${variantId ?? "base"}${packaging ? `:pk:${packaging.id}` : ""}`;
    const variantName = p.variants?.find((v) => v.id === variantId)?.name;
    const decimal = !packaging && (p.unitFactor ?? 1) > 1;
    const unitLabel = packaging ? packaging.label : p.unit;
    const baseName = variantName ? `${p.name} · ${variantName}` : p.name;
    setCart((prev) => {
      const idx = prev.findIndex((c) => c.cartKey === cartKey);
      if (idx >= 0) { const next = [...prev]; next[idx] = { ...next[idx]!, qty: next[idx]!.qty + 1 }; return next; }
      return [...prev, {
        productId: p.id,
        ...(variantId ? { variantId } : {}),
        ...(packaging ? { packagingId: packaging.id } : {}),
        ...(decimal ? { decimal } : {}),
        ...(unitLabel ? { unitLabel } : {}),
        cartKey,
        name: packaging ? `${baseName} (${packaging.label})` : baseName,
        qty: 1,
        unitPriceMinor: price,
      }];
    });
  };

  // Scanner code-barres (USB/Bluetooth → saisie du code) : recherche du
  // produit par code-barres et ajout automatique au panier.
  const searchByBarcode = useMutation({
    mutationFn: async () => {
      const code = barcode.trim();
      if (!code) return;
      const found = await getJson<Product[]>(`/api/products?q=${encodeURIComponent(code)}`);
      const barcodeMatch = findBarcodeMatch(found, code);
      if (!barcodeMatch) throw new Error(`Aucun code-barres exact « ${code} » dans le catalogue.`);
      const match = barcodeMatch.product;
      if (productPrice(match, barcodeMatch.variantId ?? selectedVariants[match.id]) === null) {
        throw new Error(`« ${match.name} » n'a pas de prix en ${currency}.`);
      }
      if (barcodeMatch.packagingId) {
        const k = match.packagings?.find((x) => x.id === barcodeMatch.packagingId);
        if (!k?.canSell || packagingPrice(k) === null) {
          throw new Error(`Le conditionnement « ${k?.label ?? code} » n'est pas vendable en ${currency}.`);
        }
        addProduct(match, undefined, false, barcodeMatch.packagingId);
        setBarcode("");
        return;
      }
      addProduct(match, barcodeMatch.variantId, false);
      setBarcode("");
    },
    onError: (e: Error) => setError(e.message),
  });

  const setQty = (cartKey: string, qty: number) => {
    setCart((prev) => prev.map((c) => {
      if (c.cartKey !== cartKey) return c;
      // Decimal units (kg, L): 3 decimals, minimum 0.001; others stay whole ≥ 1.
      const next = c.decimal ? Math.max(0.001, Math.round(qty * 1000) / 1000) : Math.max(1, Math.round(qty));
      return { ...c, qty: next };
    }));
  };
  const removeItem = (cartKey: string) => setCart((prev) => prev.filter((c) => c.cartKey !== cartKey));

  const totalMinor = cart.reduce((sum, c) => sum + lineMinor(c), 0);
  const chosenPromotion = promotions.data?.find((p) => p.id === promotionId);
  const promotionEligibleTotal = chosenPromotion ? cart.filter((c) => !chosenPromotion.productId || c.productId === chosenPromotion.productId).reduce((sum, c) => sum + lineMinor(c), 0) : 0;
  /** Major-unit text typed by a human ("12,50", "5 000") → minor units for the current currency, or null. */
  const majorTextToMinor = (text: string): number | null => {
    const n = Number(text.replace(/\s/g, "").replace(",", "."));
    if (!text.trim() || !Number.isFinite(n) || n < 0) return null;
    return Math.round(n * 10 ** CURRENCY_EXPONENTS[currency]);
  };
  const discountMinor = chosenPromotion ? (chosenPromotion.kind === "percent" ? Math.floor(promotionEligibleTotal * chosenPromotion.value / 100) : Math.min(promotionEligibleTotal, chosenPromotion.value)) : Math.max(0, Math.min(majorTextToMinor(discountInput) ?? 0, totalMinor));
  const paidMinor = Math.max(0, totalMinor - discountMinor);
  // S5 — cash received → change to give back (never sent to the server, display only).
  const receivedMinor = majorTextToMinor(received);
  const changeMinor = receivedMinor === null ? 0 : receivedMinor - paidMinor;
  const quickAmounts = (() => {
    const steps = currency === "USD" ? [100, 500, 1000, 2000, 5000, 10000] : [500, 1000, 5000, 10000, 20000, 50000];
    const out = new Set<number>([paidMinor]);
    for (const st of steps) out.add(Math.ceil(paidMinor / st) * st);
    return [...out].filter((v) => v > 0).sort((a, b) => a - b).slice(0, 5);
  })();
  const toInput = (minor: number) => {
    const exp = CURRENCY_EXPONENTS[currency];
    return exp === 0 ? String(minor) : (minor / 10 ** exp).toFixed(exp);
  };

  const chooseCustomer = (c: Customer) => {
    setCustomerId(c.id);
    setCustomerName(c.name);
    setCustomerPhone(c.phone ?? "");
    setCustomerSearch("");
  };

  const connectPrinterMut = useMutation({
    mutationFn: async () => {
      const p = await connectPrinter();
      setPrinter(p);
      setPrinterName(p.device.name ?? "Imprimante Bluetooth");
    },
    onError: (e: Error) => setError(e.message),
  });

  const disconnectPrinterMut = useMutation({
    mutationFn: async () => {
      intentionalPrinterDisconnect.current = true;
      await disconnectPrinter(printer);
      setPrinter(null);
      setPrinterName("");
      intentionalPrinterDisconnect.current = false;
    },
    onError: (e: Error) => {
      intentionalPrinterDisconnect.current = false;
      setError(e.message);
    },
  });

  const doPrint = async (items: SaleItem[], seller: string) => {
    if (!printer) throw new Error("Connectez l’imprimante Bluetooth d’abord.");
    const branchName = branches.data?.find((b) => b.id === branchId)?.name ?? "";
    const dateLabel = new Date().toLocaleString("fr-FR");
    const total = items.reduce((s, c) => s + lineMinor(c), 0);
    const lines = buildTicket({
      orgName,
      branchName,
      dateLabel,
      items: items.map((c) => ({
        name: c.name,
        qty: c.qty,
        unitPrice: formatAmount(c.unitPriceMinor),
        total: formatAmount(lineMinor(c)),
      })),
      total: formatAmount(total),
      payment: (PAYMENT_METHODS.find((m) => m.value === paymentMethod)?.label ?? paymentMethod).toUpperCase(),
      seller,
    });
    await printTicket(printer, `${orgName} — Ticket de vente`, lines);
  };

  const printMut = useMutation({
    mutationFn: () => doPrint(cart, sellerName || "Vendeur"),
    onError: (e: Error) => setError(e.message),
  });

  const testPrintMut = useMutation({
    mutationFn: async () => {
      if (!printer) throw new Error("Connectez l’imprimante BLE avant le test.");
      const lines = buildTicket({
        orgName: "TEST IMPRIMANTE",
        branchName: branches.data?.find((b) => b.id === branchId)?.name ?? "Point de vente",
        dateLabel: new Date().toLocaleString("fr-FR"),
        items: [],
        total: "0",
        payment: "TEST",
        seller: sellerName,
      });
      await printTicket(printer, "TEST DE CONNEXION", lines);
    },
    onError: (e: Error) => setError(e.message),
  });

  // Annulation / remboursement d'une vente récente (PATCH /api/sales/[id]).
  const saleActionMut = useMutation({
    mutationFn: async ({ id, action, reason }: { id: string; action: "cancel" | "refund"; reason: string }) => {
      const res = await fetch(`/api/sales/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, reason }),
      });
      return readApiResponse(res, "Action impossible");
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["sales"] });
      qc.invalidateQueries({ queryKey: ["products"] });
      qc.invalidateQueries({ queryKey: ["customers"] });
      setActionError("");
    },
    onError: (e: Error) => setActionError(e.message),
  });

  /** E1 — explicit confirmation + mandatory reason (kept in the activity log, sent to the owner). */
  const askSaleAction = (s: Sale, action: "cancel" | "refund") => {
    const amount = `${formatMinor(Number(s.totalMinor) - Number(s.discountMinor), s.currency as Currency)} ${s.currency}`;
    const verb = action === "cancel" ? "Annuler" : "Rembourser";
    const reason = window.prompt(`${verb} la vente de ${amount} ?\nLe stock sera remis en rayon et le propriétaire sera prévenu.\n\nMotif (obligatoire) :`);
    if (reason === null) return;
    if (reason.trim().length < 3) {
      setActionError("Indiquez un motif d’au moins 3 caractères.");
      return;
    }
    saleActionMut.mutate({ id: s.id, action, reason: reason.trim() });
  };

  const saveSaleMut = useMutation({
    mutationFn: async () => {
      if (!canUseProtectedOperations) throw new Error("Votre compte doit être vérifié par l’équipe VANNY avant de créer une vente.");
      if (!branchId) throw new Error("Choisissez une succursale.");
      if (cart.length === 0) throw new Error("Ajoutez au moins un article.");
      if (paymentMethod === "credit" && !canSellOnCredit) throw new Error("Seul le propriétaire peut autoriser une vente à crédit.");
      if (!promotionId && discountMinor > 0 && !canApplyManualDiscount) throw new Error("Seul le propriétaire peut autoriser une remise manuelle.");
      if (paymentMethod === "credit" && !customerId && !customerName.trim()) {
        throw new Error("Un client est nécessaire pour une vente à crédit.");
      }
      const saleDetails = {
        branchId,
        currency,
        paymentMethod,
        discountMinor,
        promotionId: promotionId || undefined,
        customerId: customerId ?? undefined,
        customerName: customerName.trim() || undefined,
        customerPhone: customerPhone || undefined,
        items: cart.map(({ productId, variantId, packagingId, name, qty, unitPriceMinor }) => ({ productId, ...(variantId ? { variantId } : {}), ...(packagingId ? { packagingId } : {}), name, qty, unitPriceMinor })),
      };
      const fingerprint = JSON.stringify(saleDetails);
      const idempotencyKey = checkoutIdempotencyKey.current?.fingerprint === fingerprint
        ? checkoutIdempotencyKey.current.key
        : newIdempotencyKey();
      checkoutIdempotencyKey.current = { fingerprint, key: idempotencyKey };
      const payload: PendingSale = { ...saleDetails, idempotencyKey };
      // Hors-ligne : la vente est enregistrée en attente et synchronisée au rebond.
      if (typeof navigator !== "undefined" && !navigator.onLine) {
        if (!uid) throw new Error("Session en cours de chargement, réessayez dans un instant.");
        writeQueue(uid, [...readQueue(uid), payload]);
        bumpQueue();
        return { queued: true };
      }
      try {
        const result = await postJson<{ saleId?: string; duplicate?: boolean }>("/api/sales", payload);
        if (!result) throw new Error("Réponse du serveur non confirmée. Vérifiez les ventes récentes avant de recommencer.");
        return result;
      } catch (e) {
        // Erreur réseau (TypeError) : on met en attente pour synchroniser plus tard.
        if (e instanceof TypeError && uid) {
          writeQueue(uid, [...readQueue(uid), payload]);
          bumpQueue();
          return { queued: true };
        }
        throw e;
      }
    },
    onSuccess: async (result) => {
      checkoutIdempotencyKey.current = null;
      const sold = cart;
      const changeGiven = changeMinor;
      setCheckoutOpen(false);
      setReceived("");
      setDiscountInput(""); // a manual discount applies to one sale only
      setShowCustomer(false);
      setLastSaleNotice(
        (result as { queued?: boolean } | null)?.queued
          ? "Vente enregistrée hors-ligne — elle sera envoyée dès le retour du réseau."
          : `Vente enregistrée ✓${paymentMethod === "cash" && changeGiven > 0 ? ` — monnaie à rendre : ${formatAmount(changeGiven)} ${currency}` : ""}`,
      );
      const soldCustomer = customerName;
      const soldCustomerPhone = customerPhone;
      setCart([]);
      setCustomerName("");
      setCustomerPhone("");
      setCustomerId(null);
      setError("");
      qc.invalidateQueries({ queryKey: ["sales"] });
      qc.invalidateQueries({ queryKey: ["customers"] });
      qc.invalidateQueries({ queryKey: ["products"] });
      // Génère automatiquement la facture PDF de la vente.
      const branchName = branches.data?.find((b) => b.id === branchId)?.name ?? "";
      const invoiceData: InvoiceData = {
        orgName,
        branchName,
        customerName: soldCustomer,
        customerPhone: soldCustomerPhone,
        sellerName,
        currency,
        paymentMethod,
        lines: sold.map((c) => ({
          name: c.name,
          qty: c.qty,
          unitPriceMinor: c.unitPriceMinor,
          lineTotalMinor: lineMinor(c),
          ...(c.unitLabel ? { unitLabel: c.unitLabel } : {}),
        })),
        totalMinor: sold.reduce((sum, c) => sum + lineMinor(c), 0),
        discountMinor: sold.reduce((sum, c) => sum + lineMinor(c), 0) - paidMinor,
        dateLabel: new Date().toLocaleString("fr-FR"),
      };
      const pdf = buildInvoicePdf(invoiceData);
      setLastInvoice({ data: invoiceData, pdf });
      // Imprimante : ticket automatique si connectée.
      if (printer && sold.length > 0) {
        await doPrint(sold, sellerName || "Vendeur").catch((printError) => {
          setError(printError instanceof Error ? `Vente enregistrée, mais impression impossible : ${printError.message}` : "Vente enregistrée, mais impression impossible.");
        });
      }
    },
    onError: (e: Error) => setError(e.message),
  });

  if (me.data?.access?.level === "suspended") {
    return <OrgSuspendedScreen access={me.data.access} orgName={me.data.organization?.brandName ?? me.data.organization?.name} />;
  }
  if (me.data?.memberStatus && me.data.memberStatus !== "active") {
    return <MemberBlockedScreen status={me.data.memberStatus} onSignOut={() => void signOut().then(() => router.replace("/auth"))} />;
  }

  const homeHref = /seller|cashier/.test(me.data?.role ?? "") ? "/vendeur" : "/admin";
  const cartCount = cart.reduce((n, c) => n + (c.decimal ? 1 : c.qty), 0);
  const creditNeedsCustomer = paymentMethod === "credit" && !customerId && !customerName.trim();
  const checkoutDisabled = !canUseProtectedOperations || cart.length === 0 || !branchId || (paymentMethod === "credit" && (!canSellOnCredit || creditNeedsCustomer));

  // Shared block: invoice of the last sale (share on WhatsApp / download).
  const invoiceBlock = lastInvoice ? (
    <div className="space-y-2 rounded-control bg-success-soft p-3">
      <p className="flex items-center gap-1.5 text-sm font-bold text-success">
        <FileText className="size-4" /> Facture PDF générée
      </p>
      <div className="flex flex-wrap gap-2">
        <Button
          className="flex-1"
          loading={sendingInvoice}
          onClick={async () => {
            setSendingInvoice(true);
            try {
              await shareInvoicePdf(
                lastInvoice.pdf,
                lastInvoice.data.customerPhone,
                `Facture ${lastInvoice.data.orgName}${lastInvoice.data.customerName ? ` — ${lastInvoice.data.customerName}` : ""} — total ${formatMinor(lastInvoice.data.totalMinor - (lastInvoice.data.discountMinor ?? 0), lastInvoice.data.currency as Currency)} ${lastInvoice.data.currency}`,
              );
            } finally {
              setSendingInvoice(false);
            }
          }}
        >
          <MessageSquare className="size-4" /> Envoyer par WhatsApp
        </Button>
        <Button
          variant="outline"
          onClick={() => {
            const url = URL.createObjectURL(lastInvoice.pdf);
            const a = document.createElement("a");
            a.href = url;
            a.download = "facture.pdf";
            a.click();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
          }}
        >
          <FileText className="size-4" /> Télécharger
        </Button>
      </div>
    </div>
  ) : null;

  // S5 — cash received + change (used by the simple checkout AND the expert card).
  const cashBlock = paymentMethod === "cash" && cart.length > 0 ? (
    <div className="space-y-2 rounded-control bg-surface-inset p-3">
      <Field label={`Montant reçu du client (${currency})`} hint="Facultatif — calcule la monnaie à rendre.">
        <Input inputMode="decimal" value={received} onChange={(e) => setReceived(e.target.value.replace(/[^0-9.,\s]/g, ""))} placeholder={toInput(paidMinor)} aria-label="Montant reçu" />
      </Field>
      <div className="flex flex-wrap gap-1.5">
        {quickAmounts.map((v) => (
          <button key={v} type="button" onClick={() => setReceived(toInput(v))} className="rounded-pill border border-border bg-surface-raised px-3 py-1 text-xs font-bold tabular-nums hover:bg-surface">
            {v === paidMinor ? "Exact" : formatAmount(v)}
          </button>
        ))}
      </div>
      {receivedMinor !== null && (
        <p className={`flex items-center justify-between text-base font-extrabold ${changeMinor < 0 ? "text-accent" : "text-success"}`} data-testid="change-due">
          <span>{changeMinor < 0 ? "Il manque" : "Monnaie à rendre"}</span>
          <span className="tabular-nums">{formatAmount(Math.abs(changeMinor))} {currency}</span>
        </p>
      )}
    </div>
  ) : null;

  const failedBlock = failedSales.length > 0 ? (
    <Card title={`${failedSales.length} vente(s) hors-ligne refusée(s)`} subtitle="Le serveur les a refusées à la synchronisation. Elles ne sont pas perdues : corrigez puis refaites-les, ou supprimez-les." icon={CloudOff}>
      <ul className="divide-y divide-border">
        {failedSales.map((f) => (
          <li key={f.idempotencyKey} className="flex items-center justify-between gap-2 py-2">
            <div className="min-w-0">
              <p className="truncate text-sm font-semibold">
                {f.items.map((i) => `${i.qty}× ${i.name}`).join(", ")}
              </p>
              <p className="text-xs text-accent">{f.reason}</p>
              <p className="text-[0.7rem] text-muted-foreground">{new Date(f.failedAt).toLocaleString("fr-FR")}</p>
            </div>
            <div className="flex shrink-0 gap-1">
              <Button
                variant="outline"
                className="h-8 px-2 text-xs"
                onClick={() => {
                  writeList(failedKey(uid), failedSales.filter((x) => x.idempotencyKey !== f.idempotencyKey));
                  writeQueue(uid, [...readQueue(uid), { branchId: f.branchId, currency: f.currency, paymentMethod: f.paymentMethod, idempotencyKey: f.idempotencyKey, ...(f.discountMinor ? { discountMinor: f.discountMinor } : {}), promotionId: f.promotionId, customerId: f.customerId, customerName: f.customerName, customerPhone: f.customerPhone, items: f.items }]);
                  bumpQueue();
                  void flushQueue();
                }}
              >
                Réessayer
              </Button>
              <Button
                variant="ghost"
                className="h-8 px-2 text-xs"
                onClick={() => {
                  if (!window.confirm("Supprimer définitivement cette vente refusée de ce téléphone ?")) return;
                  writeList(failedKey(uid), failedSales.filter((x) => x.idempotencyKey !== f.idempotencyKey));
                  bumpQueue();
                }}
              >
                Supprimer
              </Button>
            </div>
          </li>
        ))}
      </ul>
    </Card>
  ) : null;

  return (
    <div className={`mx-auto max-w-3xl space-y-6 p-4 sm:p-6 ${saleMode === "simple" ? "pb-32" : ""}`}>
      <Reveal>
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-2">
              <Store className="size-5 shrink-0 text-primary" />
              <div className="min-w-0">
                <h1 className="text-lg font-extrabold tracking-tight">Point de vente</h1>
                <p className="truncate text-xs text-muted-foreground">{orgName}{branchId && branches.data ? ` · ${branches.data.find((b) => b.id === branchId)?.name ?? ""}` : ""}</p>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <TeamBar compact />
              <Button type="button" variant="outline" className="shrink-0 px-3" onClick={() => router.push(homeHref)} aria-label="Retour au tableau de bord">
                <ArrowLeft className="size-4" /> <span className="hidden sm:inline">{homeHref === "/vendeur" ? "Espace vendeur" : "Tableau de bord"}</span>
              </Button>
            </div>
          </div>
          {forcedMode ? (
            <p className="text-xs text-muted-foreground">Mode {forcedMode === "simple" ? "vente simple" : "vente experte"} choisi par le propriétaire.</p>
          ) : (
            <div className="flex rounded-control bg-surface-inset p-1" role="group" aria-label="Mode de vente">
              <button type="button" aria-pressed={saleMode === "simple"} onClick={() => chooseMode("simple")} className={`flex-1 rounded-control px-3 py-2 text-sm font-bold transition-colors ${saleMode === "simple" ? "bg-background text-primary shadow-sm" : "text-muted-foreground"}`}>Vente simple</button>
              <button type="button" aria-pressed={saleMode === "expert"} onClick={() => chooseMode("expert")} className={`flex-1 rounded-control px-3 py-2 text-sm font-bold transition-colors ${saleMode === "expert" ? "bg-background text-primary shadow-sm" : "text-muted-foreground"}`}>Vente experte</button>
            </div>
          )}
          {saleMode === "expert" && (
            <>
              <p className="text-sm text-muted-foreground">
                Vos ventes, votre caisse et votre stock dans votre téléphone.
              </p>
              <div className="flex flex-wrap gap-2">
                <Badge tone="primary">Le suivi de vos crédits clients</Badge>
                <Badge tone="neutral">Un profil pour chaque membre de votre équipe</Badge>
                <Badge tone="neutral">Imprimante Bluetooth</Badge>
              </div>
            </>
          )}
        </div>
      </Reveal>

      <OrgAccessBanner access={me.data?.access} />
      {approvalBlocked && <ApprovalBlockedNotice />}

      {lastSaleNotice && (
        <div key={lastSaleNotice} className="animate-fade-up flex items-start justify-between gap-3 rounded-card border border-success/40 bg-success-soft p-3" role="status">
          <p className="flex items-center gap-2 text-sm font-bold text-success">
            <span className="animate-pop-in flex size-7 shrink-0 items-center justify-center rounded-full bg-success text-white"><Check className="size-4" aria-hidden /></span>
            {lastSaleNotice}
          </p>
          <button type="button" className="text-xs font-semibold text-muted-foreground" onClick={() => setLastSaleNotice("")}>Fermer</button>
        </div>
      )}
      {saleMode === "simple" && invoiceBlock}
      {failedBlock}

      {/* S3 — simple mode: one compact line (currency, network, sync) instead of the big cash card */}
      {saleMode === "simple" && (
        <div className="flex flex-wrap items-center gap-2 rounded-card border border-border bg-surface-raised p-2">
          <div className="flex rounded-control bg-surface-inset p-0.5" role="group" aria-label="Devise">
            {CURRENCIES.map((c) => (
              <button key={c} type="button" disabled={cart.length > 0 && c !== currency} onClick={() => setCurrency(c)} aria-pressed={currency === c} className={`rounded-control px-3 py-1.5 text-xs font-bold disabled:opacity-40 ${currency === c ? "bg-background text-primary shadow-sm" : "text-muted-foreground"}`}>
                {c}
              </button>
            ))}
          </div>
          <span className="flex items-center gap-1 text-xs font-semibold">
            {online ? <CloudCheck className="size-4 text-success" /> : <CloudOff className="size-4 text-warning" />}
            {online ? "En ligne" : "Hors-ligne"}
          </span>
          {pendingCount > 0 && (
            <Button variant="outline" className="ml-auto h-8 min-h-8 px-3 text-xs" onClick={() => flushQueueMut.mutate()} disabled={!online || syncing}>
              <RefreshCw className={`size-3.5 ${syncing ? "animate-spin" : ""}`} /> {pendingCount} en attente
            </Button>
          )}
        </div>
      )}

      {/* Caisse : devise + statut hors-ligne */}
      {saleMode === "expert" && <Reveal delay={0.04}>
        <Card title="Caisse" icon={CircleDollarSign}
          subtitle="USD et CDF gérés séparément — jamais convertis silencieusement.">
          <div className="space-y-3">
            <Field label="Devise de la caisse">
              <Select
                value={currency}
                disabled={cart.length > 0}
                onChange={(e) => setCurrency(e.target.value as Currency)}
              >
                {CURRENCIES.map((c) => (
                  <option key={c} value={c}>
                    {c === "CDF" ? "CDF — franc congolais" : "USD — dollar américain"}
                  </option>
                ))}
              </Select>
            </Field>
            {cart.length > 0 && <p className="text-xs text-muted-foreground">Videz le panier avant de changer de devise afin d’éviter de vendre aux mauvais prix.</p>}
            <div className="flex items-center justify-between rounded-control bg-surface-inset p-2">
              <div className="flex items-center gap-2">
                {online ? (
                  <CloudCheck className="size-4 text-success" />
                ) : (
                  <CloudOff className="size-4 text-warning" />
                )}
                <span className="text-sm font-semibold">
                  {online
                    ? "En ligne — synchronisation automatique"
                    : "Hors-ligne — ventes enregistrées en attente"}
                </span>
              </div>
              {pendingCount > 0 ? (
                <Button
                  variant="outline"
                  className="h-8 px-3 text-xs"
                  onClick={() => flushQueueMut.mutate()}
                  disabled={!online || syncing}
                >
                  <RefreshCw className={`size-4 ${syncing ? "animate-spin" : ""}`} />
                  Synchroniser ({pendingCount})
                </Button>
              ) : null}
            </div>
          </div>
        </Card>
      </Reveal>}

      {/* Sélection de succursale (cachée en vente simple quand il n'y en a qu'une) */}
      {!(saleMode === "simple" && onlyOneBranch) && <Reveal delay={0.05}>
        <Card title="Succursale" icon={Store}>
          {usableBranches.length <= 4 ? (
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2" role="radiogroup" aria-label="Point de vente">
              {usableBranches.map((b) => (
                <button
                  key={b.id}
                  type="button"
                  role="radio"
                  aria-checked={branchId === b.id}
                  disabled={cart.length > 0 && branchId !== b.id}
                  onClick={() => switchBranch(b.id)}
                  className={`min-h-14 rounded-control border px-3 py-2 text-left transition-all duration-150 active:scale-[0.97] disabled:opacity-40 ${branchId === b.id ? "border-primary bg-primary-soft ring-2 ring-primary/30" : "border-border bg-surface-raised hover:bg-surface"}`}
                >
                  <span className="block text-sm font-bold">{b.name}</span>
                  {b.myRoleLabel ? <span className="block text-xs text-muted-foreground">Vous êtes : {b.myRoleLabel}</span> : null}
                </button>
              ))}
            </div>
          ) : (
            <Field label="Point de vente">
              <Select value={branchId} disabled={cart.length > 0} onChange={(e) => switchBranch(e.target.value)}>
                <option value="">— choisir —</option>
                {usableBranches.map((b) => (
                  <option key={b.id} value={b.id}>{b.name}{b.myRoleLabel ? ` — ${b.myRoleLabel}` : ""}</option>
                ))}
              </Select>
            </Field>
          )}
          {currentBranch?.myRoleLabel && usableBranches.length > 4 ? <p className="mt-2 text-xs font-semibold text-primary">Vous êtes : {currentBranch.myRoleLabel}</p> : null}
          {branches.data && usableBranches.length === 0 && !branches.isLoading ? (
            <p className="mt-2 rounded-control bg-accent-soft p-2 text-sm font-semibold text-accent">Aucune succursale ouverte pour vous. Demandez au propriétaire.</p>
          ) : null}
          {cart.length > 0 && <p className="mt-2 text-xs text-muted-foreground">Terminez ou videz le panier avant de changer de succursale.</p>}
          {branches.isError && <div className="mt-2"><ApiErrorText error="Impossible de charger les succursales." /><Button type="button" variant="outline" className="mt-2" onClick={() => void branches.refetch()}>Réessayer</Button></div>}
        </Card>
      </Reveal>}

      {/* Bluetooth imprimante */}
      {saleMode === "expert" && <Reveal delay={0.08}>
        <Card title="Imprimante de vente (Bluetooth)" icon={Printer}
          subtitle="Connectez votre mini imprimante thermique pour imprimer les tickets.">
          <div className="space-y-3">
            <div className="flex items-center gap-2">
              <Wifi className={`size-4 ${printer ? "text-success" : "text-muted-foreground"}`} />
              <span className="text-sm font-semibold">
                {printer ? `Connectée : ${printerName}` : "Non connectée"}
              </span>
            </div>
            <p className="text-xs text-muted-foreground">
              {bluetoothAvailable === false
                ? "Web Bluetooth indisponible ici : utilisez HTTPS et Chrome/Edge sur une plateforme compatible BLE."
                : bluetoothAvailable === true
                  ? "Bluetooth disponible. Seules les imprimantes BLE exposant le service ESC/POS pris en charge sont compatibles."
                  : "État radio inconnu ou non exposé par le navigateur; la compatibilité sera vérifiée à la connexion."}
            </p>
            <div className="flex gap-2">
              {!printer ? (
                <Button
                  variant="outline"
                  loading={connectPrinterMut.isPending}
                  onClick={() => connectPrinterMut.mutate()}
                  className="flex-1"
                >
                  <Printer className="size-4" /> Connecter
                </Button>
              ) : (
                <>
                  <Button
                    variant="outline"
                    onClick={() => testPrintMut.mutate()}
                    loading={testPrintMut.isPending}
                    disabled={testPrintMut.isPending}
                  >
                    Tester l’impression
                  </Button>
                  <Button
                    onClick={() => printMut.mutate()}
                    loading={printMut.isPending}
                    className="flex-1"
                  >
                    <Printer className="size-4" /> Imprimer le ticket
                  </Button>
                  <Button
                    variant="outline"
                    onClick={() => disconnectPrinterMut.mutate()}
                  >
                    Déconnecter
                  </Button>
                </>
              )}
            </div>
            <ApiErrorText error={error} />
          </div>
        </Card>
      </Reveal>}

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        {/* Catalogue + panier */}
        <div className="space-y-6">
          <Reveal delay={0.1}>
            <Card title="Catalogue" subtitle={saleMode === "simple" ? "Touchez un produit pour l’ajouter." : "Appuyez sur + pour ajouter au panier."} icon={Package}>
              {saleMode === "simple" && error && <div className="mb-2"><ApiErrorText error={error} /></div>}
              <div className="mb-3 space-y-3">
                <Field label="Rechercher un produit">
                  <Input value={productSearch} onChange={(e) => setProductSearch(e.target.value)} placeholder="Nom, catégorie ou code-barres…" />
                </Field>
                {saleMode === "expert" && !approvalBlocked && <Field label="Scanner code-barres" hint="Saisissez ou scannez le code-barres pour ajouter le produit.">
                  <div className="flex gap-2">
                    <Input
                      value={barcode}
                      onChange={(e) => setBarcode(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          searchByBarcode.mutate();
                        }
                      }}
                      placeholder="Ex. 8410000000001"
                    />
                    <Button
                      variant="outline"
                      className="shrink-0"
                      loading={searchByBarcode.isPending}
                      disabled={!barcode.trim() || searchByBarcode.isPending}
                      onClick={() => searchByBarcode.mutate()}
                    >
                      <ScanLine className="size-4" /> Ajouter
                    </Button>
                  </div>
                </Field>}
              </div>
              {me.isLoading ? (
                <div className="flex justify-center py-4" role="status"><RefreshCw className="size-4 animate-spin" /><span className="sr-only">Vérification du compte</span></div>
              ) : approvalBlocked ? (
                <p className="rounded-control bg-warning-soft px-3 py-2 text-sm text-foreground">Le catalogue s’affichera dès que l’équipe VANNY aura confirmé le statut du compte.</p>
              ) : products.isLoading ? (
                <div className="flex justify-center py-4" role="status"><RefreshCw className="size-4 animate-spin" /><span className="sr-only">Chargement du catalogue</span></div>
              ) : products.isError ? (
                <div className="space-y-2 rounded-control border border-danger/30 bg-danger-soft p-3">
                  <p className="text-sm font-semibold">Le catalogue n’a pas pu être chargé. Aucun produit n’est supposé absent.</p>
                  <ApiErrorText error={products.error instanceof Error ? products.error.message : "Erreur de chargement du catalogue."} />
                  <Button type="button" variant="outline" onClick={() => void products.refetch()}>Réessayer</Button>
                </div>
              ) : visibleProducts.length === 0 ? (
                <EmptyState icon={Package} title={productSearch ? "Aucun résultat" : "Aucun produit"} hint={productSearch ? "Essayez un autre nom ou code-barres." : "Créez des produits dans l’administration."} />
              ) : saleMode === "simple" ? (
                /* S6 — big product tiles: one tap = one more in the basket */
                <div className="grid max-h-[28rem] grid-cols-2 gap-2 overflow-y-auto pr-1 sm:grid-cols-3" data-testid="pos-tiles">
                  {visibleProducts.map((p) => {
                    // The server refuses a sale without stock (409) — the tile says so
                    // BEFORE, in full words. A product with sizes opens the size list.
                    const reason = blockReason(p);
                    const price = priceText(p);
                    const blocked = reason !== null && !needsVariant(p);
                    const inCart = cart.filter((c) => c.productId === p.id).reduce((n, c) => n + c.qty, 0);
                    const stock = stockLabel(p).replace(/^ · /, "");
                    const sellablePacks = (p.packagings ?? []).filter((k) => k.canSell && packagingPrice(k) !== null);
                    return (
                      <div key={p.id} className={`relative flex flex-col overflow-hidden rounded-card border bg-surface-raised ${inCart > 0 ? "border-primary" : "border-border"}`}>
                        <button
                          type="button"
                          disabled={blocked}
                          onClick={() => (needsVariant(p) ? openVariantPicker(p) : addProduct(p))}
                          aria-label={`Ajouter ${p.name}`}
                          className="flex flex-1 flex-col items-stretch gap-1 p-2 text-left transition-transform active:scale-[0.97] disabled:opacity-50"
                        >
                          {p.hasImage ? (
                            // eslint-disable-next-line @next/next/no-img-element
                            <img src={`/api/products/${p.id}/image`} alt="" className="h-16 w-full rounded-control object-cover" />
                          ) : (
                            <span className="flex h-16 w-full items-center justify-center rounded-control bg-primary-soft text-lg font-extrabold text-primary">
                              {p.name.slice(0, 2).toUpperCase()}
                            </span>
                          )}
                          <span className="line-clamp-2 text-sm font-semibold leading-tight">{p.name}</span>
                          <span className={`text-sm font-extrabold tabular-nums ${price.ok ? "text-primary" : "text-muted-foreground"}`}>
                            {price.text}
                          </span>
                          {reason ? (
                            <span
                              className={`rounded-control px-1.5 py-1 text-[0.7rem] font-bold leading-snug ${reason.tone === "danger" ? "bg-danger-soft text-danger" : "bg-primary-faint text-primary"}`}
                              data-testid="pos-tile-reason"
                            >
                              {reason.text}
                            </span>
                          ) : (
                            stock && <span className="truncate text-[0.7rem] text-muted-foreground">{stock}</span>
                          )}
                        </button>
                        {inCart > 0 && (
                          <span key={inCart} className="animate-bump pointer-events-none absolute right-1.5 top-1.5 flex min-w-6 items-center justify-center rounded-full bg-primary px-1.5 text-xs font-extrabold leading-6 text-white">{fmtQty(inCart)}</span>
                        )}
                        {p.variants?.length ? (
                          <select id={`variant-${p.id}`} aria-label={`Variante de ${p.name}`} value={selectedVariants[p.id] ?? ""} onChange={(e) => setSelectedVariants((v) => ({ ...v, [p.id]: e.target.value }))} className={`mx-2 mb-2 h-9 rounded-control border bg-surface-raised px-1 text-xs ${needsVariant(p) ? "border-primary font-semibold text-primary" : "border-border"}`}>
                            <option value="">{p.itemType === "variant" ? "Choisir la taille / couleur" : "Standard"}</option>
                            {p.variants.map((v) => <option key={v.id} value={v.id}>{variantOptionLabel(v)}</option>)}
                          </select>
                        ) : null}
                        {sellablePacks.length > 0 && (
                          <div className="flex flex-wrap gap-1 px-2 pb-2">
                            {sellablePacks.map((k) => (
                              <button key={k.id} type="button" onClick={() => addProduct(p, undefined, true, k.id)} className="rounded-full border border-border px-2 py-0.5 text-[11px] font-semibold hover:bg-surface">
                                + {k.label}
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              ) : (
                <ul className="max-h-72 space-y-1 overflow-y-auto pr-1">
                  {visibleProducts.map((p) => (
                    <li key={p.id} className="flex items-center justify-between gap-2 rounded-control bg-surface-inset p-2">
                      <div className="flex min-w-0 items-center gap-2">
                        {p.hasImage ? (
                          // eslint-disable-next-line @next/next/no-img-element
                          <img src={`/api/products/${p.id}/image`} alt="" className="size-9 shrink-0 rounded-control object-cover" />
                        ) : (
                          <span className="flex size-9 shrink-0 items-center justify-center rounded-control bg-primary-soft text-primary">
                            <Package className="size-4" />
                          </span>
                        )}
                        <div className="min-w-0">
                          <p className="truncate text-sm font-semibold">{p.name}</p>
                          {p.variants?.length ? <Select aria-label={`Variante de ${p.name}`} value={selectedVariants[p.id] ?? ""} onChange={(e) => setSelectedVariants(v => ({...v,[p.id]:e.target.value}))} className="mt-1 h-8 text-xs"><option value="">{p.itemType === "variant" ? "— taille / couleur —" : "Produit standard"}</option>{p.variants.map(v=><option key={v.id} value={v.id}>{variantOptionLabel(v)}</option>)}</Select> : null}
                          <p className="text-xs text-muted-foreground">
                            {p.categoryName ? `${p.categoryName} · ` : ""}
                            {priceText(p).text}
                            {stockLabel(p)}
                          </p>
                          {blockReason(p) && (
                            <p className={`text-[0.7rem] font-bold ${blockReason(p)!.tone === "danger" ? "text-danger" : "text-primary"}`}>{blockReason(p)!.text}</p>
                          )}
                          {(p.packagings ?? []).some((k) => k.canSell && packagingPrice(k) !== null) && (
                            <div className="mt-1 flex flex-wrap gap-1">
                              {(p.packagings ?? []).filter((k) => k.canSell && packagingPrice(k) !== null).map((k) => (
                                <button
                                  key={k.id}
                                  type="button"
                                  onClick={() => addProduct(p, undefined, true, k.id)}
                                  className="rounded-full border border-border px-2 py-0.5 text-[11px] font-semibold hover:bg-surface"
                                >
                                  + {k.label} · {formatAmount(packagingPrice(k)!)}
                                </button>
                              ))}
                            </div>
                          )}
                        </div>
                      </div>
                      <Button
                        variant="outline"
                        className="h-8 w-8 p-0 disabled:opacity-40"
                        disabled={blockReason(p) !== null}
                        title={needsVariant(p) ? "Choisissez d'abord la taille / couleur" : undefined}
                        onClick={() => addProduct(p)}
                        aria-label={`Ajouter ${p.name}`}
                      >
                        <Plus className="size-4" />
                      </Button>
                    </li>
                  ))}
                </ul>
              )}
            </Card>
          </Reveal>

          <Reveal delay={0.14}>
            <Card title="Panier" icon={Receipt}>
              {cart.length > 0 && <div className="mb-2 flex justify-end"><Button type="button" variant="ghost" className="h-8 px-2 text-xs" onClick={() => { if (window.confirm("Vider le panier en cours ?")) setCart([]); }}><Trash2 className="size-3.5" /> Vider le panier</Button></div>}
              {cart.length === 0 ? (
                <p className="py-4 text-center text-sm text-muted-foreground">Panier vide.</p>
              ) : (
                <ul className="space-y-2">
                  {cart.map((c) => (
                    <li key={c.cartKey} className="flex items-center gap-2">
                      {(() => {
                        const prod = products.data?.find((x) => x.id === c.productId);
                        return prod?.hasImage ? (
                          // eslint-disable-next-line @next/next/no-img-element
                          <img src={`/api/products/${prod.id}/image`} alt="" className="size-9 shrink-0 rounded-control object-cover" />
                        ) : (
                          <span className="flex size-9 shrink-0 items-center justify-center rounded-control bg-primary-soft text-primary">
                            <Package className="size-4" />
                          </span>
                        );
                      })()}
                      <span className="min-w-0 flex-1 truncate text-sm font-semibold">{c.name}</span>
                      <div className="flex items-center gap-1">
                        <Button variant="outline" className="h-7 w-7 p-0" onClick={() => setQty(c.cartKey, c.qty - 1)} aria-label="diminuer">–</Button>
                        {c.decimal ? (
                          <input
                            inputMode="decimal"
                            aria-label={`Quantité en ${c.unitLabel ?? "unité"}`}
                            defaultValue={fmtQty(c.qty)}
                            key={`${c.cartKey}-${c.qty}`}
                            onBlur={(e) => {
                              const m = toMilli(e.target.value);
                              if (m === null) { e.target.value = fmtQty(c.qty); return; }
                              setQty(c.cartKey, m / 1000);
                            }}
                            onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }}
                            className="w-16 rounded-control border border-border bg-surface-raised px-1 text-center text-sm tabular-nums"
                          />
                        ) : (
                          <span className="w-6 text-center text-sm tabular-nums">{c.qty}</span>
                        )}
                        {c.unitLabel && c.unitLabel !== "pièce" && <span className="text-[11px] text-muted-foreground">{c.unitLabel}</span>}
                        <Button variant="outline" className="h-7 w-7 p-0" onClick={() => setQty(c.cartKey, c.qty + 1)} aria-label="augmenter">+</Button>
                      </div>
                      <span className="w-20 text-right text-sm tabular-nums">{formatAmount(lineMinor(c))}</span>
                      <Button variant="ghost" className="h-7 w-7 p-0" onClick={() => removeItem(c.cartKey)} aria-label="supprimer">
                        <Trash2 className="size-4 text-muted-foreground" />
                      </Button>
                    </li>
                  ))}
                  <li className="flex items-center justify-between border-t border-border pt-2 text-base font-bold">
                    <span>Total</span>
                    <span className="tabular-nums">{formatAmount(totalMinor)}</span>
                  </li>
                  {discountMinor > 0 && (
                    <li className="flex items-center justify-between text-sm text-muted-foreground">
                      <span>Remise</span>
                      <span className="tabular-nums">- {formatAmount(discountMinor)}</span>
                    </li>
                  )}
                  <li className="flex items-center justify-between border-t border-border pt-2 text-base font-bold">
                    <span>À payer</span>
                    <span className="tabular-nums">{formatAmount(paidMinor)}</span>
                  </li>
                </ul>
              )}
            </Card>
          </Reveal>
        </div>

        {/* Client + validation */}
        <div className="space-y-6">
          {saleMode === "simple" && !showCustomer && paymentMethod !== "credit" && !customerName ? (
            <button type="button" onClick={() => setShowCustomer(true)} className="flex w-full items-center justify-center gap-2 rounded-card border border-dashed border-border-strong p-3 text-sm font-semibold text-muted-foreground hover:bg-surface-raised">
              <Phone className="size-4" aria-hidden /> Ajouter un client (facultatif)
            </button>
          ) : <Reveal delay={0.18}>
            <Card title="Client" subtitle={saleMode === "simple" ? "Facultatif — sauf pour une vente à crédit." : "Capturez le numéro WhatsApp du client."} icon={Phone}>
              <div className="space-y-3">
                <Field label="Recherche client">
                  <Input
                    value={customerSearch}
                    onChange={(e) => setCustomerSearch(e.target.value)}
                    placeholder="Nom du client…"
                  />
                </Field>
                {customerSearch && (
                  <ul className="max-h-40 space-y-1 overflow-y-auto">
                    {customers.data
                      ?.filter((c) => c.name.toLowerCase().includes(customerSearch.toLowerCase()))
                      .slice(0, 8)
                      .map((c) => (
                        <li key={c.id}>
                          <button
                            type="button"
                            onClick={() => chooseCustomer(c)}
                            className="flex w-full items-center justify-between rounded-control bg-surface-inset p-2 text-left transition-colors hover:bg-surface"
                          >
                            <span className="text-sm font-semibold">{c.name}</span>
                            <span className="text-xs text-muted-foreground">{c.phone ?? "sans WhatsApp"}</span>
                          </button>
                        </li>
                      ))}
                  </ul>
                )}
                <Field label="Nom du client">
                  <Input value={customerName} onChange={(e) => setCustomerName(e.target.value)} placeholder="Ex. Amélie Kafula" />
                </Field>
                <Field label="Numéro WhatsApp" hint="Récupéré automatiquement à la vente.">
                  <Input value={customerPhone} onChange={(e) => setCustomerPhone(e.target.value)} placeholder="+243 978 508 099" />
                </Field>
                {customerId &&
                customers.data?.find((c) => c.id === customerId)?.creditMinor ? (
                  <Badge tone="warning">
                    Crédit client : {formatAmount(Number(customers.data.find((c) => c.id === customerId)?.creditMinor))}
                  </Badge>
                ) : null}
              </div>
            </Card>
          </Reveal>}

          {saleMode === "expert" && <Reveal delay={0.22}>
            <Card title="Valider la vente" icon={Send}>
              <div className="space-y-3">
                <ApiErrorText error={saveSaleMut.error instanceof Error ? saveSaleMut.error.message : ""} />
                <Field label="Moyen de paiement">
                  <Select value={paymentMethod} onChange={(e) => setPaymentMethod(e.target.value)}>
                    {PAYMENT_METHODS.map((m) => (
                      <option key={m.value} value={m.value} disabled={m.value === "credit" && !canSellOnCredit}>{m.label}{m.value === "credit" && !canSellOnCredit ? " · propriétaire uniquement" : ""}</option>
                    ))}
                  </Select>
                </Field>
                {saleMode === "expert" && <>
                  <Field label="Promotion">
                    <Select value={promotionId} onChange={(e) => setPromotionId(e.target.value)}>
                      <option value="">Aucune promotion</option>
                      {promotions.data?.map((p) => <option key={p.id} value={p.id}>{p.name} · {p.kind === "percent" ? `${p.value}%` : `${p.value} ${p.currency}`}</option>)}
                    </Select>
                  </Field>
                  {canApplyManualDiscount ? (
                    <Field
                      label={promotionId ? "Remise promotionnelle calculée" : `Remise manuelle (${currency})`}
                      hint={`Montant payé : ${formatAmount(paidMinor)} (total ${formatAmount(totalMinor)})`}
                    >
                      <Input
                        type="text"
                        inputMode="decimal"
                        value={promotionId ? toInput(discountMinor) : discountInput}
                        onChange={(e) => setDiscountInput(e.target.value)}
                        disabled={Boolean(promotionId)}
                        placeholder="0"
                      />
                    </Field>
                  ) : promotionId ? (
                    <p className="text-sm text-muted-foreground">Remise issue d’une promotion approuvée : {formatAmount(discountMinor)}. Montant payé : {formatAmount(paidMinor)}.</p>
                  ) : (
                    <p className="text-sm text-muted-foreground">Les remises manuelles et prix négociés sont réservés au propriétaire.</p>
                  )}
                </>}
                {cashBlock}
                <Button
                  className="w-full"
                  loading={saveSaleMut.isPending}
                  disabled={checkoutDisabled}
                  onClick={() => saveSaleMut.mutate()}
                >
                  <Check className="size-4" /> Enregistrer la vente
                </Button>
                {invoiceBlock}
              </div>
            </Card>
          </Reveal>}

          {branchId && (
            <Reveal delay={0.26}>
              <Card title="Ventes récentes" icon={Receipt}>
                {sales.isLoading ? (
                  <div className="flex justify-center py-4"><RefreshCw className="size-4 animate-spin" /></div>
                ) : sales.isError ? (
                  <div><ApiErrorText error={sales.error instanceof Error ? sales.error.message : "Impossible de charger les ventes."} /><Button type="button" variant="outline" className="mt-2" onClick={() => void sales.refetch()}>Réessayer</Button></div>
                ) : (sales.data?.length ?? 0) === 0 ? (
                  <p className="py-2 text-sm text-muted-foreground">Aucune vente pour cette succursale.</p>
                ) : (
                  <ul className="divide-y divide-border">
                    {sales.data?.map((s) => (
                      <li key={s.id} className="flex items-center justify-between gap-2 py-2">
                        <div className="min-w-0">
                          <p className="truncate text-sm font-semibold">
                            {s.sellerName ?? "Vendeur"}
                            {s.status !== "completed" && (
                              <span className="ml-2 align-middle">
                                <Badge tone={s.status === "refunded" ? "warning" : "danger"}>
                                  {s.status === "voided" ? "Annulée" : "Remboursée"}
                                </Badge>
                              </span>
                            )}
                          </p>
                          <p className="text-xs text-muted-foreground">{new Date(s.createdAt).toLocaleString("fr-FR")}</p>
                        </div>
                        <div className="flex shrink-0 items-center gap-2">
                          {s.status === "completed" && (canCancelSale || canRefundSale) && (
                            <>
                              {canCancelSale && (
                                <Button
                                  variant="ghost"
                                  className="h-8 w-8 p-0"
                                  title="Annuler la vente"
                                  aria-label="Annuler la vente"
                                  onClick={() => askSaleAction(s, "cancel")}
                                  disabled={saleActionMut.isPending}
                                >
                                  <Undo2 className="size-4" />
                                </Button>
                              )}
                              {canRefundSale && (
                                <Button
                                  variant="ghost"
                                  className="h-8 w-8 p-0"
                                  title="Rembourser la vente"
                                  aria-label="Rembourser la vente"
                                  onClick={() => askSaleAction(s, "refund")}
                                  disabled={saleActionMut.isPending}
                                >
                                  <RotateCcw className="size-4" />
                                </Button>
                              )}
                            </>
                          )}
                          <span className="text-sm font-bold tabular-nums">{formatMinor(Number(s.totalMinor) - Number(s.discountMinor), s.currency as Currency)}</span>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
                {actionError && <ApiErrorText error={actionError} />}
              </Card>
            </Reveal>
          )}
        </div>
      </div>

      {/* S4 — simple mode: sticky "Encaisser" bar, always under the thumb */}
      {saleMode === "simple" && cart.length > 0 && !checkoutOpen && (
        <div className="fixed inset-x-0 bottom-0 z-30 border-t border-border bg-background/95 p-3 shadow-float backdrop-blur">
          <div className="mx-auto flex max-w-3xl items-center gap-3">
            <div className="min-w-0 flex-1">
              <p className="text-xs text-muted-foreground">{cartCount} article(s)</p>
              <p className="truncate text-lg font-extrabold tabular-nums">{formatAmount(paidMinor)} {currency}</p>
            </div>
            <Button className="min-h-12 px-6 text-base" disabled={!canUseProtectedOperations || !branchId} onClick={() => { setError(""); setCheckoutOpen(true); }} data-testid="encaisser">
              <CircleDollarSign className="size-5" /> Encaisser
            </Button>
          </div>
        </div>
      )}

      {/* Checkout sheet: payment method → (cash: change) → validate */}
      {checkoutOpen && (
        <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/40 sm:items-center" role="dialog" aria-modal="true" aria-label="Encaisser la vente" onClick={(e) => { if (e.target === e.currentTarget && !saveSaleMut.isPending) setCheckoutOpen(false); }}>
          <div className="max-h-[92dvh] w-full max-w-md space-y-4 overflow-y-auto rounded-t-card bg-background p-4 shadow-float sm:rounded-card">
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="text-xs text-muted-foreground">À encaisser · {cartCount} article(s)</p>
                <p className="text-2xl font-extrabold tabular-nums">{formatAmount(paidMinor)} {currency}</p>
              </div>
              <Button variant="ghost" className="min-h-9 px-2" onClick={() => setCheckoutOpen(false)} disabled={saveSaleMut.isPending}>Fermer</Button>
            </div>
            <div className="grid grid-cols-2 gap-2" role="group" aria-label="Moyen de paiement">
              {PAYMENT_METHODS.filter((m) => m.value !== "credit" || canSellOnCredit).map((m) => (
                <button
                  key={m.value}
                  type="button"
                  aria-pressed={paymentMethod === m.value}
                  onClick={() => { setPaymentMethod(m.value); if (m.value === "credit") setShowCustomer(true); }}
                  className={`min-h-12 rounded-control border px-3 text-sm font-bold transition-colors ${paymentMethod === m.value ? "border-primary bg-primary-soft text-primary" : "border-border bg-surface-raised"}`}
                >
                  {m.label}
                </button>
              ))}
            </div>
            {cashBlock}
            {paymentMethod === "credit" && (
              <div className="space-y-2 rounded-control bg-warning-soft p-3">
                <p className="text-xs font-semibold">Vente à crédit : le client est obligatoire.</p>
                <Input value={customerName} onChange={(e) => { setCustomerName(e.target.value); setCustomerId(null); }} placeholder="Nom du client" aria-label="Nom du client (crédit)" />
                <Input value={customerPhone} onChange={(e) => setCustomerPhone(e.target.value)} placeholder="Numéro WhatsApp (facultatif)" aria-label="Numéro du client (crédit)" />
              </div>
            )}
            <ApiErrorText error={saveSaleMut.error instanceof Error ? saveSaleMut.error.message : ""} />
            <Button className="min-h-12 w-full text-base" loading={saveSaleMut.isPending} disabled={checkoutDisabled || (paymentMethod === "cash" && receivedMinor !== null && changeMinor < 0)} onClick={() => saveSaleMut.mutate()} data-testid="valider-vente">
              <Check className="size-5" /> Valider — {formatAmount(paidMinor)} {currency}
            </Button>
            {!online && <p className="text-center text-xs text-muted-foreground">Hors-ligne : la vente sera envoyée automatiquement au retour du réseau.</p>}
          </div>
        </div>
      )}
    </div>
  );
}

