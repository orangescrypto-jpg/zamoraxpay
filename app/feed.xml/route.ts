// app/feed.xml/route.ts
// RSS 2.0 feed for the blog at /feed.xml. Lets readers (and
// aggregators) subscribe without checking the site, and gives new
// posts an extra discovery path. force-dynamic: posts come from D1,
// which is not available while `next build` runs on Cloudflare; the
// response is cached at the edge instead.
import { listPublishedPosts } from "@/src/services/blog"

export const dynamic = "force-dynamic"

const CACHE = "public, s-maxage=900, stale-while-revalidate=1800"

const BASE_URL = process.env.NEXT_PUBLIC_APP_URL ?? "https://zamoraxpay.com.ng"

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;")
}

export async function GET() {
  let posts: Awaited<ReturnType<typeof listPublishedPosts>> = []
  try {
    posts = (await listPublishedPosts()).slice(0, 30)
  } catch {
    // D1 unavailable (e.g. a build-time probe): serve an empty but
    // valid feed rather than a 500.
    posts = []
  }

  const items = posts
    .map((post) => {
      const url = `${BASE_URL}/blog/${post.slug}`
      const pubDate = post.publishedAt ? new Date(post.publishedAt).toUTCString() : ""
      return `    <item>
      <title>${escapeXml(post.title)}</title>
      <link>${url}</link>
      <guid isPermaLink="true">${url}</guid>
      ${post.excerpt ? `<description>${escapeXml(post.excerpt)}</description>` : ""}
      ${post.category ? `<category>${escapeXml(post.category)}</category>` : ""}
      ${post.authorName ? `<dc:creator>${escapeXml(post.authorName)}</dc:creator>` : ""}
      ${pubDate ? `<pubDate>${pubDate}</pubDate>` : ""}
    </item>`
    })
    .join("\n")

  const lastBuildDate = new Date().toUTCString()

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:atom="http://www.w3.org/2005/Atom">
  <channel>
    <title>ZamoraxPay Blog</title>
    <link>${BASE_URL}/blog</link>
    <atom:link href="${BASE_URL}/feed.xml" rel="self" type="application/rss+xml" />
    <description>Guides, updates and useful reads from the ZamoraxPay team.</description>
    <language>en-ng</language>
    <lastBuildDate>${lastBuildDate}</lastBuildDate>
${items}
  </channel>
</rss>
`

  return new Response(xml, {
    status: 200,
    headers: { "Content-Type": "application/rss+xml; charset=utf-8", "Cache-Control": CACHE },
  })
}
