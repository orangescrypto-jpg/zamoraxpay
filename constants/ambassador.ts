// constants/ambassador.ts
// Shared, client-safe vocabulary for the Ambassador Program. Imported
// by BOTH the user-facing pages (/ambassador/*) and the admin panel
// (/admin/ambassadors), so the form, the application review view and
// the stored JSON all agree on the same option keys. Deliberately kept
// out of src/services/ambassador.ts: that module imports server-only
// code (lib/d1), and these constants are needed in client components.

export const AMBASSADOR_PROMOTION_METHODS = [
  { value: "social_media", label: "Social media" },
  { value: "whatsapp", label: "WhatsApp groups/status" },
  { value: "youtube", label: "YouTube/content creation" },
  { value: "campus", label: "Campus/community network" },
  { value: "business", label: "Existing business/customer base" },
  { value: "other", label: "Other" },
] as const

export const AMBASSADOR_PROMOTION_VALUES = AMBASSADOR_PROMOTION_METHODS.map((m) => m.value)

export function ambassadorPromotionLabel(value: string): string {
  return AMBASSADOR_PROMOTION_METHODS.find((m) => m.value === value)?.label ?? value
}

export const AMBASSADOR_AUDIENCE_RANGES = ["<500", "500-2k", "2k-10k", "10k+"] as const

export type AmbassadorAudienceRange = (typeof AMBASSADOR_AUDIENCE_RANGES)[number]

export const AMBASSADOR_AUDIENCE_LABELS: Record<AmbassadorAudienceRange, string> = {
  "<500": "Under 500",
  "500-2k": "500 to 2k",
  "2k-10k": "2k to 10k",
  "10k+": "10k+",
}

// The exact agreement sentence shown (and required) on the application
// form. Plain inline sentences by design: no external terms link.
export const AMBASSADOR_AGREEMENT_TEXT =
  "I understand that my commission rate and bonuses may change over time, that becoming an Ambassador does not guarantee any fixed income, and that ZamoraxPay may suspend my Ambassador status for abuse or fraudulent referral activity."
