// components/shared/ReferralCapture.tsx
// RETENTION FEATURE (localStorage only): capture a referral code from
// ANY landing URL, not just the signup page.
//
// Before this, ?ref= only counted if the visitor signed up on the very
// same page view (signup/page.tsx read the live query param). Real
// referrals rarely convert instantly: a person taps a shared link,
// reads the site, and signs up days later from the homepage. This
// component stores the code locally (30 days, sliding TTL on re-visit)
// and the signup page falls back to it when the URL has no ?ref=.
//
// Renders nothing; mount once in the root layout.
"use client"

import { useEffect } from "react"
import { getJSON, setJSON, storageKey } from "@/lib/storage"

const REFERRAL_KEY = storageKey("referral-code")
const REFERRAL_TTL_MS = 30 * 24 * 60 * 60 * 1000 // 30 days

/** Read by the signup page as the fallback referrer code. */
export function getStoredReferralCode(): string | null {
  const value = getJSON<{ code?: string } | null>(REFERRAL_KEY, null)
  const code = typeof value?.code === "string" ? value.code.trim() : ""
  return /^[A-Za-z0-9_-]{3,32}$/.test(code) ? code : null
}

export default function ReferralCapture() {
  useEffect(() => {
    try {
      const params = new URLSearchParams(window.location.search)
      const raw = (params.get("ref") ?? params.get("r") ?? "").trim()
      if (!/^[A-Za-z0-9_-]{3,32}$/.test(raw)) return
      // Normalize the same way signup does (lowercase: referral codes
      // are case-insensitive handles). Sliding window: every fresh
      // visit with the code resets the 30-day TTL.
      const code = raw.toLowerCase()
      setJSON(REFERRAL_KEY, { code }, REFERRAL_TTL_MS)
    } catch {}
  }, [])

  return null
}
