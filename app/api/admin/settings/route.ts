// app/api/admin/settings/route.ts
import { NextRequest, NextResponse } from "next/server"
import { revalidatePath } from "next/cache"
import { requireAdmin } from "@/lib/auth-server"
import { getAllSettings, updateSetting } from "@/src/services/siteSettings"

// Guard rails for the settings that drive money on the newer services. The
// generic endpoint accepts any string, so a typo here (a negative price, a
// payout rate of 0 or 800) would go straight into live charges and credits.
const NUMERIC_RULES: Record<string, { min: number; max?: number; integer?: boolean; label: string }> = {
  bulk_sms_price_per_unit_kobo: { min: 0, integer: true, label: "Bulk SMS price per unit" },
  bulk_sms_max_recipients: { min: 1, max: 5000, integer: true, label: "Bulk SMS max recipients" },
  esim_markup_pct: { min: 0, max: 200, label: "eSIM markup" },
  airtime_to_cash_discount_percent: { min: 1, max: 100, label: "Airtime to Cash payout rate" },
  mysubwallet_low_balance_threshold_kobo: { min: 0, integer: true, label: "mySubwallet low balance threshold" },
  a2c_withdrawal_min_amount_kobo: { min: 0, integer: true, label: "A2C withdrawal minimum amount" },
  a2c_withdrawal_fee_kobo: { min: 0, integer: true, label: "A2C withdrawal fee" },
  rewards_withdrawal_min_amount_kobo: { min: 0, integer: true, label: "Rewards withdrawal minimum amount" },
  rewards_withdrawal_fee_kobo: { min: 0, integer: true, label: "Rewards withdrawal fee" },
  refund_withdrawal_monthly_limit: { min: 0, integer: true, label: "Refund withdrawal monthly request limit" },
}

function validateNumericSetting(key: string, value: unknown): string | null {
  const rule = NUMERIC_RULES[key]
  if (!rule) return null
  const n = Number(value)
  if (!Number.isFinite(n)) return `${rule.label} must be a number`
  if (n < rule.min) return `${rule.label} cannot be below ${rule.min}`
  if (rule.max !== undefined && n > rule.max) return `${rule.label} cannot be above ${rule.max}`
  if (rule.integer && !Number.isInteger(n)) return `${rule.label} must be a whole number`
  return null
}

export async function GET(req: NextRequest) {
  const auth = await requireAdmin(req)
  if (!auth.ok) return auth.error

  const settings = await getAllSettings()
  return NextResponse.json({ settings })
}

export async function PATCH(req: NextRequest) {
  const auth = await requireAdmin(req)
  if (!auth.ok) return auth.error

  try {
    const { key, value } = await req.json()
    if (!key || value === undefined) {
      return NextResponse.json({ error: "key and value are required" }, { status: 400 })
    }

    // Retention windows are edited only from /admin/retention, which validates
    // the value and enforces each job's safe minimum. Keeping them out of this
    // generic endpoint means there is exactly one path that can change them.
    if (typeof key === "string" && key.startsWith("retention_")) {
      return NextResponse.json({ error: "Retention settings are edited on the Data Retention page" }, { status: 400 })
    }

    const invalid = typeof key === "string" ? validateNumericSetting(key, value) : null
    if (invalid) {
      return NextResponse.json({ error: invalid }, { status: 400 })
    }

    await updateSetting(key, String(value), auth.uid)

    // The homepage is ISR-cached (revalidate = 900s) and reads settings
    // like homepage_post_count at render time, so without this the
    // admin's change wouldn't show up until the cache naturally expired.
    revalidatePath("/")

    return NextResponse.json({ success: true })
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Update failed" }, { status: 500 })
  }
}
