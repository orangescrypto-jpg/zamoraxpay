// app/api/wallet/fund/callback/[reference]/route.ts
// Query-less return URL handed to hosted-checkout providers (Nomba) as
// callbackUrl. Nomba appends ?orderId=...&orderReference=... to whatever
// callbackUrl it is given; when our callbackUrl already carried its own
// query string (?funding=complete&reference=...), the redirect back to the
// site broke or mangled the reference. A path-only callbackUrl can't
// collide with anything the provider appends, so this route accepts the
// return and forwards the browser to the wallet page with the params the
// wallet page's verify poll expects.
//
// No auth here on purpose: it only redirects. /wallet itself is protected
// by middleware, and /api/wallet/fund/verify requires auth.

import { NextRequest, NextResponse } from "next/server"

const REFERENCE_RE = /^ZPWF-[0-9a-fA-F-]{36}$/

function appBase(req: NextRequest): string {
  return (process.env.NEXT_PUBLIC_APP_URL || req.nextUrl.origin).replace(/\/+$/, "")
}

export async function GET(req: NextRequest, { params }: { params: Promise<{ reference: string }> }) {
  const { reference } = await params
  const base = appBase(req)

  if (!REFERENCE_RE.test(reference)) {
    return NextResponse.redirect(`${base}/wallet`, 302)
  }

  return NextResponse.redirect(`${base}/wallet?funding=complete&reference=${encodeURIComponent(reference)}`, 302)
}
