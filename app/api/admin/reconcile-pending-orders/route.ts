// app/api/admin/reconcile-pending-orders/route.ts
import { NextRequest, NextResponse } from "next/server"
import { randomUUID } from "crypto"
import { requireAdmin } from "@/lib/auth-server"
import { d1Query } from "@/lib/db"
import { getCronSecret } from "@/src/services/siteSettings"
import { GET as reconcilePendingOrdersCron } from "@/app/api/cron/reconcile-pending-orders/route"

// Admin manual-trigger gap: this project had no admin UI at all for
// the pending-orders reconciliation sweep. Unlike re-engagement, this
// job only exists as a cron route export (no standalone service
// function to call directly), so this calls the cron route's own
// exported GET handler in-process — constructing a NextRequest
// carrying the same Bearer-secret header verifyCronAuth() checks, via
// getCronSecret() from src/services/siteSettings.ts, so no sweep
// logic is duplicated here.
//
// TWO PHASES IN ONE CLICK (no external cron needed)
// The cron route is split into CHECK (requery providers, stage
// terminal outcomes) and RESOLVE (apply refund/cashback/status-flip
// for whatever got staged) phases, alternating per invocation so a
// *scheduled* every-5-minutes cron never exceeds the subrequest cap.
// Without that scheduler, one click here would otherwise only ever
// run CHECK - the provider gets requeried and an order lands in
// "Staged", but nothing is ever actually resolved (no refund, no
// cashback, status still "pending") because RESOLVE never gets a
// second invocation to run in.
//
// So this route calls the cron handler, and if the first call came
// back as a CHECK phase that staged anything, it immediately calls it
// a second time (now there's staged work, so it runs RESOLVE). Two
// calls, same request, same click. Combined worst case is still
// CHECK_BATCH + RESOLVE_BATCH orders (12 + 4 by current limits) - well
// under the subrequest cap for an occasional manual click, even
// though it would be too much for an automatic every-5-minute cron.
export async function POST(req: NextRequest) {
  const auth = await requireAdmin(req)
  if (!auth.ok) return auth.error

  try {
    const secret = (await getCronSecret()) || process.env.CRON_SECRET
    if (!secret) {
      return NextResponse.json({ error: "Cron secret is not configured; cannot run this job." }, { status: 500 })
    }

    const callCron = async () => {
      const cronReq = new NextRequest(new URL("/api/cron/reconcile-pending-orders", req.url), {
        headers: { authorization: `Bearer ${secret}` },
      })
      const cronRes = await reconcilePendingOrdersCron(cronReq)
      return { status: cronRes.status, body: await cronRes.json() }
    }

    const first = await callCron()

    // Only chase a second call when the first was a CHECK phase that
    // actually staged something to resolve - an empty check (nothing
    // pending) or a RESOLVE phase (nothing left staged after) needs no
    // follow-up.
    const stagedCount = Array.isArray(first.body?.results)
      ? first.body.results.filter((r: any) => r.resolvedTo === "staged").length
      : 0
    const shouldChase = first.status === 200 && first.body?.phase === "check" && stagedCount > 0

    const second = shouldChase ? await callCron() : null

    // Flat shape ({ checked, results }), same as the single-phase
    // response this route always returned - the admin Cron Jobs page
    // reads result.checked and result.results directly and has no
    // idea there are two phases. When we chase a RESOLVE call, its
    // results replace the matching "staged" entries from CHECK with
    // the real outcome (success/failed/error), so the admin sees what
    // actually happened to each order instead of just "staged".
    const checkResults: Array<{ orderId: string; resolvedTo: string; message?: string }> =
      first.body?.results ?? []
    const resolveResults: Array<{ orderId: string; resolvedTo: string; message?: string }> =
      second?.body?.results ?? []
    const resolvedIds = new Set(resolveResults.map((r) => r.orderId))
    const mergedResults = [...checkResults.filter((r) => !resolvedIds.has(r.orderId)), ...resolveResults]

    const result = {
      checked: first.body?.checked ?? mergedResults.length,
      results: mergedResults,
    }

    await d1Query(
      `INSERT INTO admin_audit_log (id, admin_user_id, action, target_table, target_id, before_json, after_json)
       VALUES (?, ?, 'reconcile_pending_orders.manual_run', 'vtu_orders', NULL, NULL, ?)`,
      [randomUUID(), auth.uid, JSON.stringify(result)],
    )

    return NextResponse.json(result, { status: second?.status ?? first.status })
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Reconcile run failed" }, { status: 500 })
  }
}
