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

export default function sitemap(): MetadataRoute.Sitemap {
  const o = origin();
  const now = new Date();
  return [
    { url: `${o}/`, lastModified: now, changeFrequency: "weekly", priority: 1 },
    { url: `${o}/tarifs`, lastModified: now, changeFrequency: "monthly", priority: 0.8 },
    { url: `${o}/conditions`, lastModified: now, changeFrequency: "yearly", priority: 0.3 },
    { url: `${o}/confidentialite`, lastModified: now, changeFrequency: "yearly", priority: 0.3 },
  ];
}
