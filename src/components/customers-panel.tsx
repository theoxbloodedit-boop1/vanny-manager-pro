"use client";

import { useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Banknote, Phone, Search, UserRoundPlus, Users } from "lucide-react";
import { formatMinor, type Currency } from "@/lib/money";
import { parseMajorAmount } from "@/lib/receivables";
import { ApiErrorText, Avatar, Button, Card, EmptyState, Field, Input, Spinner } from "@/components/ui";

interface Customer {
  id: string;
  name: string;
  phone: string | null;
  note?: string | null;
  creditMinor: string | number;
  creditUsdMinor?: string | number;
  creditCdfMinor?: string | number;
}

async function getCustomers(): Promise<Customer[]> {
  const res = await fetch("/api/customers", { cache: "no-store" });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.message || "Impossible de charger les clients.");
  return body as Customer[];
}

interface BranchOption { id: string; name: string }
interface ReceivableRow {
  saleId: string; customerId: string; customerName: string; branchId: string;
  currency: Currency; dueMinor: number; paidMinor: number; createdAt: string;
}

async function getBranches(): Promise<BranchOption[]> {
  const res = await fetch("/api/branches", { cache: "no-store" });
  const body = await res.json().catch(() => []);
  if (!res.ok) throw new Error("Impossible de charger les succursales.");
  return body as BranchOption[];
}

async function getReceivables(branchId: string): Promise<ReceivableRow[]> {
  const res = await fetch(`/api/receivables?branchId=${encodeURIComponent(branchId)}`, { cache: "no-store" });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.message || "Impossible de charger les créances.");
  return body as ReceivableRow[];
}

export function CustomersPanel({ permissions }: { permissions: string[] }) {
  const qc = useQueryClient();
  const [search, setSearch] = useState("");
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [notice, setNotice] = useState("");
  const [branchId, setBranchId] = useState("");
  const [settlementAmounts, setSettlementAmounts] = useState<Record<string, string>>({});
  const [settlementMethods, setSettlementMethods] = useState<Record<string, "cash" | "card" | "transfer">>({});
  const idempotencyKeys = useRef(new Map<string, { fingerprint: string; key: string }>());
  const [settlementNotice, setSettlementNotice] = useState("");
  const branchesQuery = useQuery({ queryKey: ["branches"], queryFn: getBranches });
  const activeBranchId = branchId || branchesQuery.data?.[0]?.id || "";
  const receivablesQuery = useQuery({
    queryKey: ["receivables", activeBranchId], queryFn: () => getReceivables(activeBranchId), enabled: Boolean(activeBranchId),
  });
  const query = useQuery({ queryKey: ["customers"], queryFn: getCustomers });
  const canManage = permissions.includes("customers.manage");
  const visible = useMemo(() => (query.data ?? []).filter((c) =>
    `${c.name} ${c.phone ?? ""}`.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()),
  ), [query.data, search]);
  const create = useMutation({
    mutationFn: async () => {
      const res = await fetch("/api/customers", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: name.trim(), phone: phone.trim() || undefined }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.message || "Impossible d’enregistrer ce client.");
      return body;
    },
    onSuccess: async () => {
      setName("");
      setPhone("");
      setNotice("Client enregistré dans l’espace de cette entreprise.");
      await qc.invalidateQueries({ queryKey: ["customers"] });
    },
  });
  const settle = useMutation({
    mutationFn: async (input: { saleId: string; amountMinor: number; paymentMethod: "cash" | "card" | "transfer"; idempotencyKey: string }) => {
      const res = await fetch(`/api/sales/${input.saleId}/payments`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ amountMinor: input.amountMinor, paymentMethod: input.paymentMethod, idempotencyKey: input.idempotencyKey }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.message || "Impossible d’enregistrer le règlement.");
      return body;
    },
    onSuccess: async (_, input) => {
      setSettlementNotice("Règlement enregistré. Le solde restant est recalculé depuis le registre.");
      idempotencyKeys.current.delete(input.saleId);
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["receivables", activeBranchId] }),
        qc.invalidateQueries({ queryKey: ["customers"] }),
      ]);
    },
  });
  const submitSettlement = (row: ReceivableRow) => {
    const amountMinor = parseMajorAmount(settlementAmounts[row.saleId] ?? "", row.currency);
    if (amountMinor == null || amountMinor <= 0 || amountMinor > row.dueMinor) return;
    const paymentMethod = settlementMethods[row.saleId] ?? "transfer";
    const fingerprint = `${row.saleId}:${amountMinor}:${paymentMethod}`;
    const prior = idempotencyKeys.current.get(row.saleId);
    const idempotencyKey = prior?.fingerprint === fingerprint ? prior.key : crypto.randomUUID();
    idempotencyKeys.current.set(row.saleId, { fingerprint, key: idempotencyKey });
    setSettlementNotice("");
    settle.mutate({ saleId: row.saleId, amountMinor, paymentMethod, idempotencyKey });
  };

  return (
    <div className="space-y-5">
      <header>
        <h1 className="text-lg font-extrabold tracking-tight">Clients</h1>
        <p className="text-sm text-muted-foreground">Les fiches client et leurs coordonnées sont enregistrées dans cette entreprise et réutilisées au point de vente.</p>
      </header>
      <Card title="Répertoire clients" subtitle={`${query.data?.length ?? 0} fiche(s)`} icon={Users}>
        <Field label="Rechercher un client">
          <div className="relative">
            <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input className="pl-9" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Nom ou téléphone" />
          </div>
        </Field>
        {query.isLoading ? <div className="flex justify-center py-8"><Spinner /></div>
          : query.isError ? <div className="mt-4"><ApiErrorText error={query.error instanceof Error ? query.error.message : "Erreur de chargement."} /></div>
          : visible.length === 0 ? <div className="mt-4"><EmptyState icon={Users} title={search ? "Aucun résultat" : "Aucun client enregistré"} hint={search ? "Essayez un autre nom ou numéro." : "Les clients créés au point de vente apparaîtront ici."} /></div>
          : <ul className="mt-4 divide-y divide-border">
            {visible.map((c) => <li key={c.id} className="flex items-center justify-between gap-3 py-3">
              <div className="flex min-w-0 items-center gap-3"><Avatar name={c.name} className="size-9" /><div className="min-w-0"><p className="truncate text-sm font-semibold">{c.name}</p><p className="flex items-center gap-1 text-xs text-muted-foreground"><Phone className="size-3" />{c.phone || "Pas de téléphone"}</p>{c.note ? <p className="truncate text-xs text-muted-foreground">{c.note}</p> : null}</div></div>
              <div className="flex shrink-0 flex-col items-end gap-1">
                {Number(c.creditUsdMinor ?? 0) > 0 ? <span className="rounded-pill bg-warning-soft px-2.5 py-1 text-xs font-semibold text-warning">{formatMinor(Number(c.creditUsdMinor), "USD")}</span> : null}
                {Number(c.creditCdfMinor ?? 0) > 0 ? <span className="rounded-pill bg-warning-soft px-2.5 py-1 text-xs font-semibold text-warning">CDF · {new Intl.NumberFormat("fr-FR").format(Number(c.creditCdfMinor))}</span> : null}
                {Number(c.creditMinor) > 0 ? <span className="rounded-pill bg-muted px-2.5 py-1 text-xs font-medium text-muted-foreground" title="Ancien solde sans devise fiable; non inclus dans les soldes USD/CDF">Ancien solde non ventilé · {new Intl.NumberFormat("fr-FR").format(Number(c.creditMinor))}</span> : null}
              </div>
            </li>)}
          </ul>}
      </Card>
      {permissions.includes("sales.credit") ? <Card title="Créances et règlements partiels" subtitle="Chaque versement est enregistré séparément et protégé contre les doublons." icon={Banknote}>
        {(branchesQuery.data?.length ?? 0) > 1 ? (
          <Field label="Succursale (boutique)" hint="Choisissez la boutique dont vous voulez voir les crédits clients.">
            <select className="h-11 w-full rounded-control border border-border bg-surface px-3 text-sm" value={activeBranchId} onChange={(e) => setBranchId(e.target.value)}>
              {(branchesQuery.data ?? []).map((branch) => <option key={branch.id} value={branch.id}>{branch.name}</option>)}
            </select>
          </Field>
        ) : branchesQuery.data?.[0] ? (
          <p className="text-sm text-muted-foreground">Boutique : <b className="text-foreground">{branchesQuery.data[0].name}</b></p>
        ) : null}
        {branchesQuery.isError ? <ApiErrorText error="Impossible de charger les succursales." /> : null}
        {receivablesQuery.isLoading ? <div className="flex justify-center py-6"><Spinner /></div>
          : receivablesQuery.isError ? <div className="mt-3"><ApiErrorText error={receivablesQuery.error instanceof Error ? receivablesQuery.error.message : "Erreur de chargement."} /></div>
          : (receivablesQuery.data?.length ?? 0) === 0 ? <p className="mt-4 text-sm text-muted-foreground">Aucune créance ouverte dans cette succursale.</p>
          : <ul className="mt-3 divide-y divide-border">
            {receivablesQuery.data?.map((row) => {
              const amountMinor = parseMajorAmount(settlementAmounts[row.saleId] ?? "", row.currency);
              const method = settlementMethods[row.saleId] ?? "transfer";
              return <li key={row.saleId} className="space-y-2 py-3">
                <div className="flex items-start justify-between gap-3">
                  <div><p className="text-sm font-semibold">{row.customerName}</p><p className="text-xs text-muted-foreground">Vente · {new Date(row.createdAt).toLocaleDateString("fr-FR")}</p></div>
                  <div className="text-right"><p className="text-sm font-bold text-warning">Solde · {formatMinor(row.dueMinor, row.currency)}</p><p className="text-xs text-muted-foreground">Déjà réglé · {formatMinor(row.paidMinor, row.currency)}</p></div>
                </div>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_1fr_auto]">
                  <Input type="number" min="0" step={row.currency === "USD" ? "0.01" : "1"} value={settlementAmounts[row.saleId] ?? ""} onChange={(e) => setSettlementAmounts((current) => ({ ...current, [row.saleId]: e.target.value }))} placeholder={`Montant en ${row.currency}`} aria-label={`Montant du règlement ${row.currency}`} />
                  <select className="h-10 rounded-control border border-border bg-surface px-3 text-sm" value={method} onChange={(e) => setSettlementMethods((current) => ({ ...current, [row.saleId]: e.target.value as "cash" | "card" | "transfer" }))} aria-label="Mode de règlement">
                    <option value="transfer">Virement</option><option value="card">Carte / Mobile Money</option><option value="cash">Espèces</option>
                  </select>
                  <Button type="button" disabled={settle.isPending || amountMinor == null || amountMinor <= 0 || amountMinor > row.dueMinor} loading={settle.isPending} onClick={() => submitSettlement(row)}>Enregistrer</Button>
                </div>
              </li>;
            })}
          </ul>}
        <div className="mt-2"><ApiErrorText error={settle.error instanceof Error ? settle.error.message : ""} />{settlementNotice ? <p role="status" className="text-sm text-success">{settlementNotice}</p> : null}</div>
      </Card> : null}
      {canManage ? <Card title="Ajouter un client" subtitle="Vous pouvez aussi créer une fiche directement depuis une vente." icon={UserRoundPlus}>
        <form className="grid gap-3 sm:grid-cols-2" onSubmit={(e) => { e.preventDefault(); create.mutate(); }}>
          <Field label="Nom"><Input required maxLength={120} value={name} onChange={(e) => setName(e.target.value)} placeholder="Nom du client" /></Field>
          <Field label="WhatsApp (facultatif)"><Input maxLength={32} value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="+243…" /></Field>
          <div className="sm:col-span-2"><Button type="submit" loading={create.isPending} disabled={!name.trim()}><UserRoundPlus className="size-4" /> Enregistrer le client</Button></div>
        </form>
        <div className="mt-3"><ApiErrorText error={create.error instanceof Error ? create.error.message : ""} />{notice ? <p role="status" className="text-sm text-success">{notice}</p> : null}</div>
      </Card> : null}
    </div>
  );
}
