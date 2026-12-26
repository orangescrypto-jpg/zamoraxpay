// components/legal/consent.ts
// Shared client-side cookie-consent helpers.
//
// The consent cookie is the source of truth for what the browser is
// allowed to load (see CookieConsentBanner for how it is set, and
// AdSenseLoader/AdSenseSlot for how it gates the ad script).
//
// Cookie value formats:
//   accepted_all                          everything, including ads
//   rejected_non_essential                essential only
//   custom:analytics=1:ads=0              granular choices ( customize )

export const CONSENT_COOKIE_NAME = "zamoraxpay_cookie_consent"
export const CONSENT_CHANGED_EVENT = "zamoraxpay:consent-changed"

export interface ConsentCategories {
  analytics: boolean
  ads: boolean
}

/** Reads the raw consent cookie value (client only). */
export function readConsentCookie(): string | null {
  if (typeof document === "undefined") return null
  try {
    const match = document.cookie.match(new RegExp(`(^| )${CONSENT_COOKIE_NAME}=([^;]+)`))
    return match ? decodeURIComponent(match[2]) : null
  } catch {
    return null
  }
}

/** Parses the granular categories out of a consent cookie value. */
export function parseConsentCategories(value: string | null): ConsentCategories {
  if (!value) return { analytics: false, ads: false }
  if (value === "accepted_all") return { analytics: true, ads: true }
  if (value === "rejected_non_essential") return { analytics: false, ads: false }
  if (value.startsWith("custom:")) {
    const flags: ConsentCategories = { analytics: false, ads: false }
    for (const part of value.split(":").slice(1)) {
      const [key, val] = part.split("=")
      if (key === "analytics") flags.analytics = val === "1"
      if (key === "ads") flags.ads = val === "1"
    }
    return flags
  }
  return { analytics: false, ads: false }
}

/**
 * Whether personalized ad slots may load for this visitor. Ads count as
 * advertising cookies, so they need explicit consent (Google's EU user
 * consent policy and Nigeria's NDPR both treat them as non-essential).
 */
export function adsAllowedByConsent(value: string | null): boolean {
  return parseConsentCategories(value).ads
}

/** Notifies consent-gated components on this page to re-check. */
export function notifyConsentChanged(): void {
  if (typeof window === "undefined") return
  window.dispatchEvent(new Event(CONSENT_CHANGED_EVENT))
}
