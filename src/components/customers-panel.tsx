"use client";

import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Phone, Search, UserRoundPlus, Users } from "lucide-react";
import { ApiErrorText, Avatar, Button, Card, EmptyState, Field, Input, Spinner } from "@/components/ui";

interface Customer {
  id: string;
  name: string;
  phone: string | null;
  note?: string | null;
  creditMinor: string | number;
}

async function getCustomers(): Promise<Customer[]> {
  const res = await fetch("/api/customers", { cache: "no-store" });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.message || "Impossible de charger les clients.");
  return body as Customer[];
}

export function CustomersPanel({ permissions }: { permissions: string[] }) {
  const qc = useQueryClient();
  const [search, setSearch] = useState("");
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [notice, setNotice] = useState("");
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
              {Number(c.creditMinor) > 0 ? <span className="shrink-0 rounded-pill bg-warning-soft px-2.5 py-1 text-xs font-semibold text-warning" title="Solde historique affiché tel qu’enregistré">Crédit enregistré · {new Intl.NumberFormat("fr-FR").format(Number(c.creditMinor))}</span> : null}
            </li>)}
          </ul>}
      </Card>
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
