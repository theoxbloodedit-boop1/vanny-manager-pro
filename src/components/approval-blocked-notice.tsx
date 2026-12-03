import { ShieldAlert } from "lucide-react";

/** Explique le blocage de sécurité sans exposer de message API technique. */
export function ApprovalBlockedNotice() {
  return (
    <section
      role="alert"
      className="flex items-start gap-3 rounded-card border border-warning/30 bg-warning-soft p-4 text-foreground"
    >
      <ShieldAlert className="mt-0.5 size-5 shrink-0 text-warning" aria-hidden />
      <div className="space-y-1">
        <h2 className="text-sm font-extrabold">Compte en attente de vérification</h2>
        <p className="text-sm leading-6">
          Le catalogue, le stock et les ventes sont temporairement bloqués, car aucune vérification de compte active n’est enregistrée. Vos données ne sont pas supprimées.
        </p>
        <p className="text-sm leading-6">
          Demandez à l’équipe VANNY de vérifier le statut du compte. Cette validation est effectuée par un opérateur habilité; le propriétaire de la boutique ne peut pas la contourner.
        </p>
      </div>
    </section>
  );
}
