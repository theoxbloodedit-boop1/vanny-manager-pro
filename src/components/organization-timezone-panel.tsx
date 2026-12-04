"use client";

import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Clock3 } from "lucide-react";
import { ApiErrorText, Button, Card, Field, Input } from "@/components/ui";

export function OrganizationTimezonePanel({ timezone }: { timezone: string }) {
  const qc = useQueryClient();
  const [value, setValue] = useState(timezone);
  const [savedTimezone, setSavedTimezone] = useState(timezone);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [saving, setSaving] = useState(false);

  async function save() {
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const res = await fetch("/api/organization/timezone", {
        method: "PATCH", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ timezone: value.trim() }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.message || "Impossible d’enregistrer le fuseau horaire.");
      setValue(body.timezone);
      setSavedTimezone(body.timezone);
      setNotice("Fuseau horaire enregistré. Les rapports calendaires utiliseront ce réglage.");
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["me"] }),
        qc.invalidateQueries({ queryKey: ["reports"] }),
      ]);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Erreur inattendue.");
    } finally {
      setSaving(false);
    }
  }

  return <Card title="Fuseau horaire de l’entreprise" subtitle="Les limites jour, semaine, mois et année des rapports suivent le calendrier local de votre organisation." icon={Clock3}>
    <div className="max-w-xl space-y-3">
      <Field label="Identifiant IANA" hint="Exemples : Africa/Kinshasa, Africa/Lubumbashi, America/New_York. La valeur est validée côté serveur.">
        <Input value={value} maxLength={64} onChange={(e) => setValue(e.target.value)} placeholder="Africa/Kinshasa" />
      </Field>
      <Button type="button" loading={saving} disabled={!value.trim() || value.trim() === savedTimezone} onClick={save}>Enregistrer le fuseau</Button>
      <ApiErrorText error={error} />
      {notice ? <p role="status" className="text-sm text-success">{notice}</p> : null}
    </div>
  </Card>;
}
