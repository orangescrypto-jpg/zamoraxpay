// app/api/wallet/fund/providers/route.ts
// Lets the wallet funding UI show which payment providers are
// currently enabled, so the user can pick one (e.g. Korapay vs Nomba)
// instead of the backend always auto-selecting by priority. Mirrors
// getActivePaymentProviders() in src/services/config.ts, but strips
// admin-only fields (priority) before returning to a regular user.

import { NextRequest, NextResponse } from "next/server"
import { requireAuth } from "@/lib/auth-server"
import { getActivePaymentProviders } from "@/src/services/config"

export async function GET(req: NextRequest) {
  const auth = await requireAuth(req)
  if (!auth.ok) return auth.error

  const providers = await getActivePaymentProviders()

  return NextResponse.json({
    providers: providers.map((p) => ({
      providerKey: p.providerKey,
      label: p.label,
    })),
  })
}
