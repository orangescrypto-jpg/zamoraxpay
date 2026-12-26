// components/legal/CookieConsentBanner.tsx
"use client"

// Cookie consent with three choices: accept everything, essential
// only, or a granular "Customize" pick (analytics / advertising). The
// Advertising toggle is what gates the AdSense script (see
// components/legal/consent.ts and AdSenseLoader), which makes the
// "or customize your preferences" promise in the Cookie Policy real.
// The choice is stored in a first-party cookie and recorded to
// /api/consent (the cookie_consents table already has a 'custom'
// choice + categories_json for exactly this).

import { useEffect, useState } from "react"
import {
  CONSENT_COOKIE_NAME,
  notifyConsentChanged,
  type ConsentCategories,
} from "./consent"

const ANON_ID_COOKIE_NAME = "zamoraxpay_anon_id"

function getCookie(name: string): string | null {
  const match = document.cookie.match(new RegExp(`(^| )${name}=([^;]+)`))
  return match ? match[2] : null
}

function setCookie(name: string, value: string, days: number) {
  const expires = new Date(Date.now() + days * 86400000).toUTCString()
  // Secure: the site is HTTPS-only, so the consent cookie should be too.
  document.cookie = `${name}=${value}; expires=${expires}; path=/; SameSite=Lax; Secure`
}

function generateAnonId(): string {
  return "anon_" + Math.random().toString(36).slice(2) + Date.now().toString(36)
}

export function CookieConsentBanner() {
  const [visible, setVisible] = useState(false)
  const [customizing, setCustomizing] = useState(false)
  const [categories, setCategories] = useState<ConsentCategories>({ analytics: false, ads: false })

  useEffect(() => {
    const existing = getCookie(CONSENT_COOKIE_NAME)
    if (!existing) setVisible(true)
  }, [])

  async function recordConsent(choice: "accepted_all" | "rejected_non_essential" | "custom", savedCategories?: ConsentCategories) {
    let anonId = getCookie(ANON_ID_COOKIE_NAME)
    if (!anonId) {
      anonId = generateAnonId()
      setCookie(ANON_ID_COOKIE_NAME, anonId, 365)
    }

    const cookieValue =
      choice === "custom" && savedCategories
        ? `custom:analytics=${savedCategories.analytics ? 1 : 0}:ads=${savedCategories.ads ? 1 : 0}`
        : choice
    setCookie(CONSENT_COOKIE_NAME, cookieValue, 365)
    setVisible(false)
    setCustomizing(false)
    // Consent-gated components (AdSense slots) re-check on this event.
    notifyConsentChanged()

    try {
      await fetch("/api/consent", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          anonymousId: anonId,
          choice,
          categories: choice === "custom" && savedCategories ? savedCategories : undefined,
        }),
      })
    } catch {
      // Non-blocking, the cookie itself is the source of truth for the UI
    }
  }

  if (!visible) return null

  return (
    <div className="fixed bottom-0 left-0 right-0 z-50 border-t border-border bg-white p-4 shadow-lg">
      <div className="container flex flex-col items-start justify-between gap-3 sm:flex-row sm:items-center">
        <p className="text-sm text-secondary">
          We use cookies to keep you signed in and improve your experience. See our{" "}
          <a href="/cookie-policy" className="text-primary underline">
            Cookie Policy
          </a>{" "}
          for details.
        </p>
        {!customizing ? (
          <div className="flex shrink-0 flex-wrap gap-2">
            <button
              onClick={() => recordConsent("rejected_non_essential")}
              className="rounded-md border border-border px-4 py-2 text-sm font-medium hover:bg-muted"
            >
              Reject non-essential
            </button>
            <button
              onClick={() => setCustomizing(true)}
              className="rounded-md border border-border px-4 py-2 text-sm font-medium hover:bg-muted"
            >
              Customize
            </button>
            <button
              onClick={() => recordConsent("accepted_all")}
              className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90"
            >
              Accept all
            </button>
          </div>
        ) : (
          <div className="w-full max-w-md shrink-0 rounded-xl border border-border bg-card p-3">
            <p className="text-sm font-semibold text-secondary">Cookie preferences</p>
            <label className="mt-2 flex items-start gap-2 text-sm text-secondary">
              <input type="checkbox" checked disabled className="mt-0.5" />
              <span>
                <span className="font-medium">Essential</span> (always on). Keeps you signed in and secures your session.
              </span>
            </label>
            <label className="mt-2 flex items-start gap-2 text-sm text-secondary">
              <input
                type="checkbox"
                checked={categories.analytics}
                onChange={(e) => setCategories((c) => ({ ...c, analytics: e.target.checked }))}
                className="mt-0.5"
              />
              <span>
                <span className="font-medium">Analytics</span> (optional). Helps us understand which pages are useful.
              </span>
            </label>
            <label className="mt-2 flex items-start gap-2 text-sm text-secondary">
              <input
                type="checkbox"
                checked={categories.ads}
                onChange={(e) => setCategories((c) => ({ ...c, ads: e.target.checked }))}
                className="mt-0.5"
              />
              <span>
                <span className="font-medium">Advertising</span> (optional). Allows ads and ad personalization from Google and its partners.
              </span>
            </label>
            <div className="mt-3 flex justify-end gap-2">
              <button
                onClick={() => {
                  setCustomizing(false)
                  setVisible(false)
                  // Nothing saved; the banner reappears on the next page load.
                }}
                className="rounded-md border border-border px-4 py-2 text-sm font-medium hover:bg-muted"
              >
                Cancel
              </button>
              <button
                onClick={() => recordConsent("custom", categories)}
                className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90"
              >
                Save preferences
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
