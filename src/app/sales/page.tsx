"use client";

import { useState, useEffect, useCallback, useRef } from "react";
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
import { formatMinor } from "@/lib/money";
import { lineTotalMinor, toMilli } from "@/lib/catalog-units";

interface Branch {
  id: string;
  name: string;
}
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

/** Queue hors-ligne : ventes enregistrées sans réseau, synchronisées au rebond. */
const QUEUE_KEY = "vanny:sales-queue:v1";

function readQueue(): PendingSale[] {
  if (typeof window === "undefined") return [];
  try {
    return JSON.parse(window.localStorage.getItem(QUEUE_KEY) ?? "[]") as PendingSale[];
  } catch {
    return [];
  }
}

function writeQueue(items: PendingSale[]) {
  if (typeof window === "undefined") return;
  window.localStorage.setItem(QUEUE_KEY, JSON.stringify(items));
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
  const [saleMode, setSaleMode] = useState<"simple" | "expert">("simple");

  const [branchId, setBranchId] = useState("");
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
  const [pendingCount, setPendingCount] = useState<number>(
    () => (typeof window === "undefined" ? 0 : readQueue().length),
  );
  const [lastInvoice, setLastInvoice] = useState<{ data: InvoiceData; pdf: Blob } | null>(null);
  const [sendingInvoice, setSendingInvoice] = useState(false);
  const [actionError, setActionError] = useState<string>("");

  // All monetary values are minor units: USD uses cents; CDF has no sub-unit.
  const formatAmount = (minor: number) => formatMinor(minor, currency);

  // Synchronise la queue hors-ligne au rebond de la connexion (dans un callback
  // d'evenement, pas dans le corps de l'effect, pour eviter les renders en cascade).
  const flushQueue = useCallback(async () => {
    const queue = readQueue();
    if (queue.length === 0) return;
    setPendingCount(queue.length);
    for (const sale of queue) {
      try {
        await postJson("/api/sales", sale);
        writeQueue(removeSyncedSale(readQueue(), sale.idempotencyKey));
      } catch {
        break;
      }
    }
    setPendingCount(readQueue().length);
  }, []);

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
    user?: { name?: string; emailVerified?: boolean; manuallyApproved?: boolean };
    role?: string | null;
    permissions?: string[];
    organization?: { name?: string; brandName?: string | null } | null;
    access?: ClientAccess | null;
  }>({
    queryKey: ["me"],
    queryFn: () => getJson("/api/me"),
  });
  const canUseProtectedOperations = Boolean(
    me.data && (me.data.role === "owner" || me.data.user?.emailVerified || me.data.user?.manuallyApproved),
  );
  const approvalBlocked = Boolean(me.data?.authenticated && !canUseProtectedOperations);
  const canApplyManualDiscount = me.data?.permissions?.includes("sales.discount") ?? false;
  const canSellOnCredit = me.data?.permissions?.includes("sales.credit") ?? false;
  const sellerName = me.data?.user?.name ?? "Vendeur";
  const branches = useQuery<Branch[]>({
    queryKey: ["branches"],
    queryFn: () => getJson<Branch[]>("/api/branches"),
  });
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
    queryKey: ["sales", branchId || "all"],
    queryFn: () => getJson<Sale[]>(`/api/sales?branchId=${branchId || ""}&limit=15`),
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
  const needsVariant = (p: Product) => p.itemType === "variant" && !selectedVariants[p.id];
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
  const discountMinor = chosenPromotion ? (chosenPromotion.kind === "percent" ? Math.floor(promotionEligibleTotal * chosenPromotion.value / 100) : Math.min(promotionEligibleTotal, chosenPromotion.value)) : Math.max(0, Math.min(parseInt(discountInput || "0", 10) || 0, totalMinor));
  const paidMinor = Math.max(0, totalMinor - discountMinor);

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
      orgName: "VANNY",
      branchName,
      dateLabel,
      items: items.map((c) => ({
        name: c.name,
        qty: c.qty,
        unitPrice: formatAmount(c.unitPriceMinor),
        total: formatAmount(lineMinor(c)),
      })),
      total: formatAmount(total),
      payment: "COMPTANT",
      seller,
    });
    await printTicket(printer, "VANNY — Ticket de vente", lines);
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
    mutationFn: async ({ id, action }: { id: string; action: "cancel" | "refund" }) => {
      const res = await fetch(`/api/sales/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action }),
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
        writeQueue([...readQueue(), payload]);
        setPendingCount(readQueue().length);
        return { queued: true };
      }
      try {
        const result = await postJson<{ saleId?: string; duplicate?: boolean }>("/api/sales", payload);
        if (!result) throw new Error("Réponse du serveur non confirmée. Vérifiez les ventes récentes avant de recommencer.");
        return result;
      } catch (e) {
        // Erreur réseau (TypeError) : on met en attente pour synchroniser plus tard.
        if (e instanceof TypeError) {
          writeQueue([...readQueue(), payload]);
          setPendingCount(readQueue().length);
          return { queued: true };
        }
        throw e;
      }
    },
    onSuccess: async () => {
      checkoutIdempotencyKey.current = null;
      const sold = cart;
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
        orgName: "VANNY",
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

  return (
    <div className="mx-auto max-w-3xl space-y-6 p-4 sm:p-6">
      <Reveal>
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-2">
              <Store className="size-5 shrink-0 text-primary" />
              <h1 className="text-lg font-extrabold tracking-tight">Point de vente</h1>
            </div>
            <Button type="button" variant="outline" className="shrink-0" onClick={() => router.push("/vendeur")}>
              <ArrowLeft className="size-4" /> Espace vendeur
            </Button>
          </div>
          <div className="flex rounded-control bg-surface-inset p-1" role="group" aria-label="Mode de vente">
            <button type="button" aria-pressed={saleMode === "simple"} onClick={() => setSaleMode("simple")} className={`flex-1 rounded-control px-3 py-2 text-sm font-bold transition-colors ${saleMode === "simple" ? "bg-background text-primary shadow-sm" : "text-muted-foreground"}`}>Vente simple</button>
            <button type="button" aria-pressed={saleMode === "expert"} onClick={() => setSaleMode("expert")} className={`flex-1 rounded-control px-3 py-2 text-sm font-bold transition-colors ${saleMode === "expert" ? "bg-background text-primary shadow-sm" : "text-muted-foreground"}`}>Vente experte</button>
          </div>
          <p className="text-sm text-muted-foreground">
            Vos ventes, votre caisse et votre stock dans votre téléphone.
          </p>
          <div className="flex flex-wrap gap-2">
            <Badge tone="primary">Le suivi de vos crédits clients</Badge>
            <Badge tone="neutral">Un profil pour chaque membre de votre équipe</Badge>
            <Badge tone="neutral">Imprimante Bluetooth</Badge>
          </div>
        </div>
      </Reveal>

      <OrgAccessBanner access={me.data?.access} />
      {approvalBlocked && <ApprovalBlockedNotice />}

      {/* Caisse : devise + statut hors-ligne */}
      <Reveal delay={0.04}>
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
                  disabled={!online || flushQueueMut.isPending}
                >
                  <RefreshCw className={`size-4 ${flushQueueMut.isPending ? "animate-spin" : ""}`} />
                  Synchroniser ({pendingCount})
                </Button>
              ) : null}
            </div>
          </div>
        </Card>
      </Reveal>

      {/* Sélection de succursale */}
      <Reveal delay={0.05}>
        <Card title="Succursale" icon={Store}>
          <Field label="Point de vente">
            <Select value={branchId} disabled={cart.length > 0} onChange={(e) => setBranchId(e.target.value)}>
              <option value="">— choisir —</option>
              {branches.data?.map((b) => (
                <option key={b.id} value={b.id}>{b.name}</option>
              ))}
            </Select>
          </Field>
          {cart.length > 0 && <p className="mt-2 text-xs text-muted-foreground">Terminez ou videz le panier avant de changer de succursale.</p>}
          {branches.isError && <div className="mt-2"><ApiErrorText error="Impossible de charger les succursales." /><Button type="button" variant="outline" className="mt-2" onClick={() => void branches.refetch()}>Réessayer</Button></div>}
        </Card>
      </Reveal>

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
            <Card title="Catalogue" subtitle="Appuyez sur + pour ajouter au panier." icon={Package}>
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
                          {p.variants?.length ? <Select aria-label={`Variante de ${p.name}`} value={selectedVariants[p.id] ?? ""} onChange={(e) => setSelectedVariants(v => ({...v,[p.id]:e.target.value}))} className="mt-1 h-8 text-xs"><option value="">{p.itemType === "variant" ? "— taille / couleur —" : "Produit standard"}</option>{p.variants.map(v=><option key={v.id} value={v.id}>{v.name}</option>)}</Select> : null}
                          <p className="text-xs text-muted-foreground">
                            {p.categoryName ? `${p.categoryName} · ` : ""}
                            {hasPriceInCurrency(p) ? formatAmount(productPrice(p, selectedVariants[p.id])!) : "prix n/a en " + currency}
                            {stockLabel(p)}
                          </p>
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
                        disabled={!hasPriceInCurrency(p) || needsVariant(p)}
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
          <Reveal delay={0.18}>
            <Card title="Client" subtitle="Capturez le numéro WhatsApp du client." icon={Phone}>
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
          </Reveal>

          <Reveal delay={0.22}>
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
                      label={promotionId ? "Remise promotionnelle calculée" : "Remise manuelle (minor units)"}
                      hint={`Montant payé : ${formatAmount(paidMinor)} (total ${formatAmount(totalMinor)})`}
                    >
                      <Input
                        type="number"
                        min={0}
                        value={promotionId ? String(discountMinor) : discountInput}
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
                <Button
                  className="w-full"
                  loading={saveSaleMut.isPending}
                  disabled={!canUseProtectedOperations || cart.length === 0 || !branchId || (paymentMethod === "credit" && (!canSellOnCredit || (!customerId && !customerName.trim())))}
                  onClick={() => saveSaleMut.mutate()}
                >
                  <Check className="size-4" /> Enregistrer la vente
                </Button>
                {lastInvoice && (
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
                              `Facture VANNY — ${lastInvoice.data.customerName} — total ${lastInvoice.data.totalMinor} ${lastInvoice.data.currency}`,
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
                )}
              </div>
            </Card>
          </Reveal>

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
                          {s.status === "completed" && (
                            <>
                              <Button
                                variant="ghost"
                                className="h-8 w-8 p-0"
                                title="Annuler la vente"
                                aria-label="Annuler la vente"
                                onClick={() => saleActionMut.mutate({ id: s.id, action: "cancel" })}
                                disabled={saleActionMut.isPending}
                              >
                                <Undo2 className="size-4" />
                              </Button>
                              <Button
                                variant="ghost"
                                className="h-8 w-8 p-0"
                                title="Rembourser la vente"
                                aria-label="Rembourser la vente"
                                onClick={() => saleActionMut.mutate({ id: s.id, action: "refund" })}
                                disabled={saleActionMut.isPending}
                              >
                                <RotateCcw className="size-4" />
                              </Button>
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
    </div>
  );
}

