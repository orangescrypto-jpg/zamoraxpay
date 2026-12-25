// lib/beneficiaryBuy.ts
// RETENTION FEATURE — one-tap repeat orders. Maps a saved beneficiary to
// its buy page with the form pre-filled via query params (the same
// deep-link contract the airtime and data pages already accept:
// ?network=...&phone=...). Deleting this file + the "Buy" buttons on
// /beneficiaries and the dashboard quick-buy section removes the whole
// feature with no other code depending on it.
import type { NetworkName } from "@/lib/networkDetect"

export interface BeneficiaryLike {
  service_type: string
  network_or_biller: string
  recipient: string
}

// Services whose buy pages accept ?network=&phone= prefill today.
// Other services get a plain link to their page (still one tap closer
// than history). Keep in sync with the pages' useSearchParams support.
const PREFILL_SUPPORTED = new Set(["airtime", "data"])

const SERVICE_PATHS: Record<string, string> = {
  airtime: "/dashboard/services/airtime",
  data: "/dashboard/services/data",
  cable: "/dashboard/services/cable",
  electricity: "/dashboard/services/electricity",
  exam_pin: "/dashboard/services/exam-pin",
  epin: "/dashboard/services/epin",
  betting: "/dashboard/services/betting",
}

const NETWORKS = new Set(["MTN", "Airtel", "Glo", "9mobile"])

/**
 * Returns the buy-page URL for a beneficiary, pre-filled where the
 * target page supports it. Null when the service has no buy page
 * (e.g. wallet-only service types) - callers hide the button then.
 */
export function beneficiaryBuyHref(b: BeneficiaryLike): string | null {
  const path = SERVICE_PATHS[b.service_type]
  if (!path) return null
  if (!PREFILL_SUPPORTED.has(b.service_type)) return path

  const params = new URLSearchParams()
  if (b.network_or_biller && NETWORKS.has(b.network_or_biller)) params.set("network", b.network_or_biller)
  params.set("phone", b.recipient)
  return `${path}?${params.toString()}`
}
