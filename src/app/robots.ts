import type { MetadataRoute } from "next";
import { resolvePublicAppURL } from "@/auth/base-url";

export const dynamic = "force-static";

function origin(): string {
  try {
    return resolvePublicAppURL().replace(/\/$/, "");
  } catch {
    return "https://www.vannymanagerpro.space";
  }
}

/** Public pages are indexable (search engines AND AI assistants); the app itself is not. */
export default function robots(): MetadataRoute.Robots {
  const privateAreas = ["/api/", "/admin", "/platform", "/operator", "/sales", "/vendeur", "/chat", "/onboarding", "/post-auth", "/abonnement"];
  return {
    rules: [{ userAgent: "*", allow: ["/", "/tarifs", "/conditions", "/confidentialite", "/llms.txt"], disallow: privateAreas }],
    sitemap: `${origin()}/sitemap.xml`,
    host: origin(),
  };
}
