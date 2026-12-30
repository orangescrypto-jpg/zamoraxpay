// lib/publicPageContent.ts
// Shared resilient lookup for the public server pages that render content
// from D1 (site_pages / service_pages): /about, /contact, the policy pages
// and /services/[slug].
//
// These pages are server components — an unhandled d1Query throw swaps the
// whole page for the global "Something went wrong" boundary (app/error.tsx).
// A D1 hiccup is transient and NOT the same as "this page does not exist",
// so it is reported distinctly: the caller renders fallback content for
// d1Failed, and keeps its normal notFound() for a genuinely missing row.
import { d1Query } from "@/lib/db"

export interface SitePageLookup {
  row: Record<string, any> | null
  d1Failed: boolean
}

export async function lookupSitePage(
  table: "site_pages" | "service_pages",
  slug: string,
): Promise<SitePageLookup> {
  try {
    const result = await d1Query(`SELECT * FROM ${table} WHERE slug = ?`, [slug])
    return { row: result.results?.[0] ?? null, d1Failed: false }
  } catch (err) {
    console.error(`[public page] ${table}/${slug} lookup failed - rendering fallback content:`, err)
    return { row: null, d1Failed: true }
  }
}
