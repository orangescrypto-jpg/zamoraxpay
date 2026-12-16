// app/api/cron/push-sweep/route.ts
// Delivers pending blog-broadcast pushes in bounded batches.
//
// WHY THIS EXISTS (CPU / SUBREQUEST FIX)
// Publishing a post used to run the whole site-wide fan-out inside the
// publish request (and later, inside its own invocation via
// ctx.waitUntil): one ECDH+HKDF+AES-GCM payload encryption plus one
// HTTP subrequest PER SUBSCRIBER, all CPU billed to the same Workers
// invocation. Past ~50 subscribers that trips the Free plan's ~10ms CPU
// cap (Error 1102) and its 50-subrequests/invocation cap, and the
// broadcast either dies or drags the whole request down with it.
//
// Now createPost/updatePost only leave push_sent_at NULL, and this cron
// sweeps ONE pending post per run, sending up to PUSH_SWEEP_BATCH
// (30) subscriptions per invocation with a resume cursor in
// blog_push_progress (migrations/2026-12-cpu-fixes.sql). A subscriber
// base of any size drains across ceil(N/30) runs instead of blowing one.
//
// Schedule: every 5 minutes (can share the scheduler that hits
// /api/cron/reconcile-pending-orders). Raise PUSH_SWEEP_BATCH in
// src/services/blog.ts on the Paid plan.

import { NextRequest, NextResponse } from "next/server"
import { verifyCronAuth } from "@/src/services/cronAuth"
import { sweepPendingPostPush } from "@/src/services/blog"

export async function GET(req: NextRequest) {
  const authError = await verifyCronAuth(req)
  if (authError) return authError

  const result = await sweepPendingPostPush()

  return NextResponse.json({
    ...result,
    // Surfaced in the cron-job.org response history so progress on a
    // large subscriber base is visible without opening the admin panel.
    note: result.done
      ? result.postHandled
        ? "Post broadcast complete"
        : "No pending post broadcasts"
      : "Batch sent - more subscribers remain for this post",
  })
}
