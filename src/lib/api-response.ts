/** Safely decode JSON API responses without leaking browser parser errors. */
export async function readApiResponse<T>(response: Response, fallback: string): Promise<T | null> {
  const text = await response.text();
  let payload: unknown = null;

  if (text.trim()) {
    try {
      payload = JSON.parse(text) as unknown;
    } catch {
      if (response.ok) {
        throw new Error("Le serveur a renvoyé une réponse illisible. Actualisez les données avant de réessayer.");
      }
    }
  }

  if (!response.ok) {
    const message =
      payload && typeof payload === "object" && "message" in payload &&
      typeof payload.message === "string"
        ? payload.message
        : `${fallback} (HTTP ${response.status}).`;
    throw new Error(message);
  }

  return payload as T | null;
}
