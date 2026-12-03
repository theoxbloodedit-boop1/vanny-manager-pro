const APPROVAL_ERROR = /(?:this account[’']s verification|manual approval).*(?:not in effect|not active)|verification.*manual approval.*not active/i;

/** Convert legacy English approval errors into a clear French next step. */
export function userFacingError(message: string): string {
  if (APPROVAL_ERROR.test(message)) {
    return "La vérification ou l’approbation de ce compte n’est pas active. Demandez à l’équipe VANNY de vérifier son statut; les données restent protégées jusqu’à validation.";
  }
  return message;
}
