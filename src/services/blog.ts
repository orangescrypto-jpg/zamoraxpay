// src/services/blog.ts
// Service abstraction layer — blog posts.

import { cache } from "react"
import { d1Query } from "@/lib/d1"
import { randomUUID } from "crypto"
import { broadcastPushBatched, getVapidDetails } from "@/src/services/pushNotifications"
import { r2Delete, R2_PUBLIC_URL } from "@/lib/r2/client"

export interface BlogPost {
  id: string
  slug: string
  title: string
  excerpt: string | null
  contentMarkdown: string
  coverImageUrl: string | null
  category: string | null
  status: "draft" | "published"
  authorName: string | null
  authorId: string | null
  // Populated only when the query joins blog_authors (see mapRowWithAuthor) —
  // undefined otherwise, distinct from an explicitly-linked-but-inactive author.
  authorSlug?: string | null
  authorPhotoUrl?: string | null
  authorBio?: string | null
  metaDescription: string | null
  publishedAt: string | null
  sendPush: boolean
  pushSentAt: string | null
}

function mapRow(r: any): BlogPost {
  return {
    id: r.id,
    slug: r.slug,
    title: r.title,
    excerpt: r.excerpt,
    contentMarkdown: r.content_markdown,
    coverImageUrl: r.cover_image_url,
    category: r.category,
    status: r.status,
    authorName: r.author_name,
    authorId: r.author_id ?? null,
    metaDescription: r.meta_description,
    publishedAt: r.published_at,
    sendPush: !!r.send_push,
    pushSentAt: r.push_sent_at,
  }
}

// Same as mapRow, plus the linked author's slug/photo when the caller's
// SQL joins blog_authors as `a` (see getPostBySlug). Used so the public
// post page can link the byline to /blog/authors/[slug] and show a photo
// without a second round-trip query.
function mapRowWithAuthor(r: any): BlogPost {
  return {
    ...mapRow(r),
    authorSlug: r.author_slug ?? null,
    authorPhotoUrl: r.author_photo_url ?? null,
    authorBio: r.author_bio ?? null,
  }
}

// Public marketing/blog pages deliberately treat a D1 hiccup as "no content
// right now" instead of letting the throw bubble up: an unhandled throw here
// used to take the whole server component down and show the global
// "Something went wrong" boundary for the homepage and /blog. Admin paths
// keep using their own (throwing) service functions.
export async function listPublishedPosts(category?: string, nativeDB?: any): Promise<BlogPost[]> {
  const sql = category
    ? "SELECT * FROM blog_posts WHERE status = 'published' AND category = ? ORDER BY published_at DESC"
    : "SELECT * FROM blog_posts WHERE status = 'published' ORDER BY published_at DESC"
  try {
    const result = await d1Query(sql, category ? [category] : [], nativeDB)
    return (result.results ?? []).map(mapRow)
  } catch (err) {
    console.error("[blog] listPublishedPosts failed - returning empty list:", err)
    return []
  }
}

export interface PaginatedPosts {
  posts: BlogPost[]
  totalCount: number
  totalPages: number
  page: number
  pageSize: number
}

export async function listPublishedPostsPaginated(
  category?: string,
  page: number = 1,
  pageSize: number = 30,
  nativeDB?: any,
  // Optional full-text-lite search: matches title, excerpt and meta
  // description with a LIKE. Powers the SearchAction contract the root
  // layout advertises (/blog?q=...), so a Google sitelinks search (or
  // any visitor) gets real server-side results instead of an ignored
  // query string. Fully parameterized; only the wildcard is derived.
  searchQuery?: string,
): Promise<PaginatedPosts> {
  const safePage = Math.max(1, page)
  const offset = (safePage - 1) * pageSize
  const term = searchQuery?.trim()
  const like = term ? `%${term.replace(/[%_]/g, (m) => `\\${m}`)}%` : null

  const conditions = ["status = 'published'"]
  const countParams: unknown[] = []
  if (category) {
    conditions.push("category = ?")
    countParams.push(category)
  }
  if (like) {
    conditions.push("(title LIKE ? ESCAPE '\\' OR excerpt LIKE ? ESCAPE '\\' OR meta_description LIKE ? ESCAPE '\\')")
    countParams.push(like, like, like)
  }
  const whereClause = conditions.join(" AND ")

  let totalCount = 0
  try {
    const countSql = `SELECT COUNT(*) as count FROM blog_posts WHERE ${whereClause}`
    const countResult = await d1Query(countSql, countParams, nativeDB)
    totalCount = Number(countResult.results?.[0]?.count ?? 0)
  } catch (err) {
    console.error("[blog] listPublishedPostsPaginated count failed - returning empty page:", err)
    return { posts: [], totalCount: 0, totalPages: 1, page: safePage, pageSize }
  }
  const totalPages = Math.max(1, Math.ceil(totalCount / pageSize))

  // Public blog cards never need the full article body. Keep the BlogPost
  // shape for existing callers, but deliberately omit content_markdown and
  // the admin/push-only fields from the D1 read.
  const sql = `SELECT id, slug, title, excerpt, cover_image_url, category, status,
              author_name, author_id, meta_description, published_at,
              0 AS send_push, NULL AS push_sent_at, '' AS content_markdown
         FROM blog_posts
        WHERE ${whereClause}
        ORDER BY published_at DESC LIMIT ? OFFSET ?`
  const params = [...countParams, pageSize, offset]
  let result: Awaited<ReturnType<typeof d1Query>>
  try {
    result = await d1Query(sql, params, nativeDB)
  } catch (err) {
    console.error("[blog] listPublishedPostsPaginated page read failed - returning empty page:", err)
    return { posts: [], totalCount: 0, totalPages: 1, page: safePage, pageSize }
  }

  return {
    posts: (result.results ?? []).map(mapRow),
    totalCount,
    totalPages,
    page: safePage,
    pageSize,
  }
}

/**
 * Latest published posts for each of the given category slugs, in one
 * batch — used for the homepage's magazine-style "one row per
 * category" layout so it doesn't issue a separate round-trip per
 * category. Categories with zero published posts are simply absent
 * from the returned map (caller decides whether to render the row).
 */
export interface BlogCardPost {
  id: string
  slug: string
  title: string
  excerpt: string | null
  coverImageUrl: string | null
  category: string | null
  publishedAt: string | null
}

/**
 * Homepage-only blog cards. This intentionally does NOT return full article
 * content, and it uses one window-function query for all requested categories.
 * The homepage still renders the same category sections and number of posts,
 * but avoids one D1 query per category and avoids reading content_markdown,
 * metadata, push fields, and other article-only columns.
 */
export async function listLatestPostsByCategories(
  categorySlugs: string[],
  limitPerCategory: number,
  nativeDB?: any,
): Promise<Record<string, BlogCardPost[]>> {
  if (categorySlugs.length === 0 || limitPerCategory <= 0) return {}

  const placeholders = categorySlugs.map(() => "?").join(",")
  // The homepage renders this on every request — a D1 hiccup must degrade to
  // "no blog rows on the homepage", never take the homepage down.
  let result: Awaited<ReturnType<typeof d1Query>>
  try {
    result = await d1Query(
      `SELECT id, slug, title, excerpt, cover_image_url, category, published_at
       FROM (
         SELECT id, slug, title, excerpt, cover_image_url, category, published_at,
                ROW_NUMBER() OVER (PARTITION BY category ORDER BY published_at DESC) AS category_rank
           FROM blog_posts
          WHERE status = 'published'
            AND category IN (${placeholders})
       )
      WHERE category_rank <= ?
      ORDER BY category, published_at DESC`,
      [...categorySlugs, limitPerCategory],
      nativeDB,
    )
  } catch (err) {
    console.error("[blog] listLatestPostsByCategories failed - homepage renders without blog rows:", err)
    return {}
  }

  const byCategory: Record<string, BlogCardPost[]> = {}
  for (const row of result.results ?? []) {
    const slug = row.category as string | null
    if (!slug) continue
    ;(byCategory[slug] ??= []).push({
      id: row.id,
      slug: row.slug,
      title: row.title,
      excerpt: row.excerpt ?? null,
      coverImageUrl: row.cover_image_url ?? null,
      category: slug,
      publishedAt: row.published_at ?? null,
    })
  }

  return byCategory
}

async function getPostBySlugUncached(slug: string, nativeDB?: any): Promise<BlogPost | null> {
  // A D1 failure must read as "post not found" (the page's normal 404), not
  // as an unhandled throw that swaps the article for the global
  // "Something went wrong" screen.
  try {
    const result = await d1Query(
      `SELECT p.*, a.slug as author_slug, a.photo_url as author_photo_url, a.bio as author_bio
       FROM blog_posts p
       LEFT JOIN blog_authors a ON a.id = p.author_id
       WHERE p.slug = ? AND p.status = 'published'`,
      [slug],
      nativeDB,
    )
    const row = result.results?.[0]
    return row ? mapRowWithAuthor(row) : null
  } catch (err) {
    console.error("[blog] getPostBySlug failed for", slug, ":", err)
    return null
  }
}

// PERF FIX (audit finding: no request-level memoization): the blog
// [slug] page calls getPostBySlug twice per render (generateMetadata +
// page body), issuing the same D1 query twice. React's cache() dedupes
// calls with identical arguments within a single server request —
// one query now, same result object for both callers. Admin routes
// pass a nativeDB handle; those keep the uncached path so a write
// followed by a read in the same request can never see a memoized
// stale row.
export const getPostBySlug = cache((slug: string) => getPostBySlugUncached(slug))

export async function getRelatedPosts(post: BlogPost, limit: number, nativeDB?: any): Promise<BlogPost[]> {
  // Related posts are decoration — on a D1 hiccup return nothing rather than
  // crashing a page that already has its article loaded.
  try {
    // Prefer same-category posts first, then fill any remaining slots
    // with the most recent other published posts, so a post in a
    // sparsely-populated category still gets related posts shown.
    const sameCategory = post.category
      ? await d1Query(
          `SELECT * FROM blog_posts
           WHERE status = 'published' AND category = ? AND id != ?
           ORDER BY published_at DESC LIMIT ?`,
          [post.category, post.id, limit],
          nativeDB,
        )
      : { results: [] as any[] }

    const sameCategoryPosts = (sameCategory.results ?? []).map(mapRow)

    if (sameCategoryPosts.length >= limit) {
      return sameCategoryPosts.slice(0, limit)
    }

    const remaining = limit - sameCategoryPosts.length
    const excludeIds = [post.id, ...sameCategoryPosts.map((p: BlogPost) => p.id)]
    const placeholders = excludeIds.map(() => "?").join(",")

    const others = await d1Query(
      `SELECT * FROM blog_posts
       WHERE status = 'published' AND id NOT IN (${placeholders})
       ORDER BY published_at DESC LIMIT ?`,
      [...excludeIds, remaining],
      nativeDB,
    )

    return [...sameCategoryPosts, ...(others.results ?? []).map(mapRow)]
  } catch (err) {
    console.error("[blog] getRelatedPosts failed - rendering article without related posts:", err)
    return []
  }
}

// Minimal id-based lookup used by the admin [id] routes to learn a
// post's slug BEFORE an update/delete, so they can revalidatePath the
// exact /blog/<slug> ISR entry that is about to go stale. Returns only
// the fields needed for purging — deliberately not the full mapped
// post (no need to join authors here).
export async function getPostById(id: string, nativeDB?: any): Promise<{ id: string; slug: string; status: string } | null> {
  const result = await d1Query("SELECT id, slug, status FROM blog_posts WHERE id = ? LIMIT 1", [id], nativeDB)
  const row = result.results?.[0]
  return row ? { id: row.id as string, slug: row.slug as string, status: row.status as string } : null
}

export async function listAllPostsAdmin(nativeDB?: any): Promise<BlogPost[]> {
  const result = await d1Query("SELECT * FROM blog_posts ORDER BY created_at DESC", [], nativeDB)
  return (result.results ?? []).map(mapRow)
}

export async function createPost(
  params: {
    slug: string
    title: string
    excerpt?: string
    contentMarkdown: string
    coverImageUrl?: string
    category?: string
    authorName?: string
    authorId?: string
    metaDescription?: string
    status: "draft" | "published"
    sendPush?: boolean
  },
  adminUserId: string,
  nativeDB?: any,
): Promise<string> {
  const id = randomUUID()
  await d1Query(
    `INSERT INTO blog_posts
      (id, slug, title, excerpt, content_markdown, cover_image_url, category, status, author_name, author_id, meta_description, published_at, created_by, send_push)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      params.slug,
      params.title,
      params.excerpt ?? null,
      params.contentMarkdown,
      params.coverImageUrl ?? null,
      params.category ?? null,
      params.status,
      params.authorName ?? null,
      params.authorId ?? null,
      params.metaDescription ?? null,
      params.status === "published" ? new Date().toISOString() : null,
      adminUserId,
      params.sendPush ? 1 : 0,
    ],
    nativeDB,
  )

  // Blog push broadcasts are NOT sent here anymore. CPU FIX: the old
  // inline broadcast encrypted + sent a push to EVERY subscriber inside
  // this invocation (one ECDH+AES payload encryption and one HTTP
  // subrequest each, all CPU billed to the same Workers invocation even
  // under waitUntil), which alone can blow the CPU and subrequest caps
  // past ~50 subscribers. Instead this just leaves push_sent_at NULL
  // (it starts NULL from the INSERT above) — /api/cron/push-sweep finds
  // published+sendPush posts with a NULL push_sent_at and delivers the
  // broadcast in bounded batches. Not sending inline cannot fail the save.

  return id
}

export async function updatePost(
  id: string,
  updates: Partial<{
    title: string
    excerpt: string
    contentMarkdown: string
    coverImageUrl: string
    category: string
    authorName: string
    authorId: string | null
    metaDescription: string
    status: "draft" | "published"
    sendPush: boolean
  }>,
  nativeDB?: any,
): Promise<void> {
  // Read current status BEFORE the update so we know if this save is
  // keeping the post published (status omitted on this call) vs a
  // fresh publish (status explicitly set to "published" here).
  const before = await d1Query("SELECT status, send_push, push_sent_at FROM blog_posts WHERE id = ?", [id], nativeDB)
  const beforeRow = before.results?.[0] as any
  const wasPublished = beforeRow?.status === "published"

  const sets: string[] = []
  const values: unknown[] = []

  const fieldMap: Record<string, string> = {
    title: "title",
    excerpt: "excerpt",
    contentMarkdown: "content_markdown",
    coverImageUrl: "cover_image_url",
    category: "category",
    authorName: "author_name",
    authorId: "author_id",
    metaDescription: "meta_description",
    status: "status",
  }

  for (const [key, column] of Object.entries(fieldMap)) {
    if ((updates as any)[key] !== undefined) {
      sets.push(`${column} = ?`)
      values.push((updates as any)[key])
    }
  }

  if (updates.sendPush !== undefined) {
    sets.push("send_push = ?")
    values.push(updates.sendPush ? 1 : 0)
  }

  if (updates.status === "published") {
    sets.push("published_at = COALESCE(published_at, datetime('now'))")
  }

  if (sets.length === 0) return

  sets.push("updated_at = datetime('now')")
  values.push(id)

  await d1Query(`UPDATE blog_posts SET ${sets.join(", ")} WHERE id = ?`, values, nativeDB)

  // Broadcast whenever this save leaves the post published AND the admin
  // explicitly checked "send push" on THIS save (updates.sendPush === true).
  // Unlike createPost's one-shot case, edits can re-notify every time the
  // box is checked — the admin controls it directly, so no once-per-post
  // guard here. Carrying over an old checked flag from a previous save
  // does NOT re-fire; only an explicit true on this request does.
  //
  // CPU FIX: this used to run the whole site-wide fan-out inline (via
  // runAfterResponse) — N payload encryptions + N subrequests inside the
  // admin's save invocation. Now it just RESETS push_sent_at to NULL;
  // /api/cron/push-sweep re-sends the broadcast in bounded batches and
  // re-marks push_sent_at when the post is fully delivered.
  const isPublished = updates.status === "published" || (wasPublished && updates.status === undefined)
  const wantsPushNow = updates.sendPush === true

  if (isPublished && wantsPushNow) {
    await d1Query("UPDATE blog_posts SET push_sent_at = NULL WHERE id = ?", [id], nativeDB)
    await d1Query("DELETE FROM blog_push_progress WHERE post_id = ?", [id], nativeDB)
  }
}

// ── Batched broadcast sweep (CPU / SUBREQUEST FIX) ───────────────────
// createPost/updatePost no longer fan pushes out inline: they leave
// push_sent_at NULL, and this sweep — called by /api/cron/push-sweep —
// delivers the broadcast for ONE post per invocation in bounded batches,
// tracking progress in blog_push_progress (migrations/2026-12-cpu-fixes.sql)
// until every subscription has been sent. Only then is push_sent_at set.
//
// Anti-retry-storm contract preserved from the old broadcastPostPublished:
// if VAPID is not configured the post is marked sent immediately, so a
// missing key can't wedge every publish into permanent "pending push"
// (an admin can always re-check the box on a fresh publish). Send errors
// do NOT block progress — the batch advances past them (best-effort by
// contract, same as before).
//
// SUBREQUEST BUDGET: one sweep ≈ 3-4 D1 queries + PUSH_SWEEP_BATCH
// sends (encrypt + fetch each). At the default batch of 30 that is
// ~35 subrequests, inside the Free plan's ~50/invocation cap; a
// subscriber base of N needs ceil(N/30) cron ticks per post, draining
// in the background instead of blowing one invocation.
export const PUSH_SWEEP_BATCH = 30

export async function sweepPendingPostPush(nativeDB?: any): Promise<{
  postHandled: boolean
  sent: number
  total: number
  done: boolean
}> {
  // Oldest pending post first: one per invocation keeps the budget
  // fixed no matter how many posts are queued.
  const pending = await d1Query(
    `SELECT id, title, excerpt, slug, cover_image_url
       FROM blog_posts
      WHERE status = 'published' AND send_push = 1 AND push_sent_at IS NULL
      ORDER BY published_at ASC
      LIMIT 1`,
    [],
    nativeDB,
  )
  const post = pending.results?.[0] as any
  if (!post) return { postHandled: false, sent: 0, total: 0, done: true }

  const vapid = await getVapidDetails(nativeDB)
  if (!vapid) {
    // Not configured — mark sent so we don't retry forever (same
    // semantics as the old inline broadcast's finally block).
    await d1Query("UPDATE blog_posts SET push_sent_at = datetime('now') WHERE id = ?", [post.id], nativeDB)
    return { postHandled: true, sent: 0, total: 0, done: true }
  }

  // Resume (or start) this post's progress cursor.
  const progress = await d1Query("SELECT sent_count FROM blog_push_progress WHERE post_id = ?", [post.id], nativeDB)
  // sent_count holds the last processed subscription rowid (the cursor).
  let cursor = Number(progress.results?.[0]?.sent_count ?? 0) || 0

  const batch = await broadcastPushBatched(
    {
      title: "New on the ZamoraxPay blog",
      body: post.excerpt || post.title,
      url: `/blog/${post.slug}`,
      tag: `blog-${post.id}`,
      image: post.cover_image_url ?? undefined,
    },
    cursor,
    PUSH_SWEEP_BATCH,
    nativeDB,
  )
  cursor = batch.nextCursor

  if (batch.hasMore) {
    await d1Query(
      `INSERT INTO blog_push_progress (post_id, sent_count, total)
       VALUES (?, ?, ?)
       ON CONFLICT(post_id) DO UPDATE SET
         sent_count = excluded.sent_count,
         total = excluded.total,
         updated_at = datetime('now')`,
      [post.id, cursor, batch.total],
      nativeDB,
    )
    return { postHandled: true, sent: batch.sent, total: batch.total, done: false }
  }

  // Fully delivered (or there were no subscriptions left to reach) —
  // finalize the post and clear the cursor row.
  await d1Query("UPDATE blog_posts SET push_sent_at = datetime('now') WHERE id = ?", [post.id], nativeDB)
  await d1Query("DELETE FROM blog_push_progress WHERE post_id = ?", [post.id], nativeDB)
  return { postHandled: true, sent: batch.sent, total: batch.total, done: true }
}

/**
 * Deletes a post. Its cover image is also removed from R2, but only if
 * no OTHER post (any category, any status) still has the same
 * cover_image_url — covers can be reused across posts (e.g. a shared
 * template graphic), so deleting one post must never pull the image
 * out from under another post still displaying it. A post with no
 * cover image, a shared cover image, or a cover URL that isn't an R2
 * object (e.g. an external link pasted by the admin) simply skips the
 * R2 step — the row delete always proceeds regardless.
 */
export async function deletePost(id: string, nativeDB?: any): Promise<void> {
  const row = await d1Query("SELECT cover_image_url FROM blog_posts WHERE id = ?", [id], nativeDB)
  const url: string | null = row.results?.[0]?.cover_image_url ?? null

  await d1Query("DELETE FROM blog_posts WHERE id = ?", [id], nativeDB)

  if (!url) return

  try {
    const publicUrlPrefix = `${R2_PUBLIC_URL()}/`
    if (!url.startsWith(publicUrlPrefix)) return

    const stillUsed = await d1Query(
      "SELECT 1 FROM blog_posts WHERE cover_image_url = ? LIMIT 1",
      [url],
      nativeDB,
    )
    if ((stillUsed.results ?? []).length > 0) return

    const key = url.slice(publicUrlPrefix.length)
    await r2Delete(key, undefined)
  } catch (err) {
    // R2_PUBLIC_URL not configured, or the R2 delete itself failed —
    // either way the post row is already gone; just log it rather
    // than leaving an orphaned image blocking anything.
    console.error(`deletePost: failed to clean up cover image for post ${id}:`, err)
  }
}
