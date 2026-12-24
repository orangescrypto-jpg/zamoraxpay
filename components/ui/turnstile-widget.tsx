// components/ui/turnstile-widget.tsx
// Renders the Cloudflare Turnstile CAPTCHA widget and reports the
// resulting token to the parent via onVerify. Used on the signup form
// (app/(auth)/signup/page.tsx) — see lib/turnstile.ts for the matching
// server-side check and the env vars this needs.
//
// Loads Cloudflare's script itself (no package to install) and renders
// into a div it controls, so it's safe to mount/unmount with the rest of
// the form.
"use client"

import { useEffect, useId, useRef, useState } from "react"

declare global {
  interface Window {
    turnstile?: {
      render: (
        container: HTMLElement,
        options: {
          sitekey: string
          callback: (token: string) => void
          "expired-callback"?: () => void
          "error-callback"?: () => void
          theme?: "light" | "dark" | "auto"
        },
      ) => string
      reset: (widgetId?: string) => void
      remove: (widgetId?: string) => void
    }
    onloadTurnstileCallback?: () => void
  }
}

const SCRIPT_SRC = "https://challenges.cloudflare.com/turnstile/v0/api.js?onload=onloadTurnstileCallback"

let scriptLoadingPromise: Promise<void> | null = null

function loadTurnstileScript(): Promise<void> {
  if (typeof window === "undefined") return Promise.resolve()
  if (window.turnstile) return Promise.resolve()
  if (scriptLoadingPromise) return scriptLoadingPromise

  scriptLoadingPromise = new Promise((resolve) => {
    window.onloadTurnstileCallback = () => resolve()
    const existing = document.querySelector(`script[src^="https://challenges.cloudflare.com/turnstile"]`)
    if (existing) return
    const script = document.createElement("script")
    script.src = SCRIPT_SRC
    script.async = true
    script.defer = true
    document.head.appendChild(script)
  })
  return scriptLoadingPromise
}

export function TurnstileWidget({
  onVerify,
  onExpire,
  resetSignal,
  siteKey,
}: {
  onVerify: (token: string) => void
  onExpire?: () => void
  /**
   * Bump this (e.g. a counter) to force the widget to reset and issue a
   * fresh token — needed after a failed submit, since Turnstile tokens
   * are single-use and the stale one would just be rejected again.
   */
  resetSignal?: number
  /**
   * The Turnstile SITE key (public). Fetched by the parent page from
   * GET /api/signup-config at request time — see that route's comment
   * for why this isn't read from process.env here anymore: inlined
   * NEXT_PUBLIC_* vars depend on the *build* environment having the key
   * set, which silently disabled this widget when it didn't.
   * Pass undefined while still loading; null/"" means "not configured".
   */
  siteKey: string | null | undefined
}) {
  const containerRef = useRef<HTMLDivElement>(null)
  const widgetIdRef = useRef<string | undefined>(undefined)
  const reactId = useId()
  const missingSiteKey = siteKey === null || siteKey === ""

  useEffect(() => {
    if (widgetIdRef.current && window.turnstile) {
      window.turnstile.reset(widgetIdRef.current)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resetSignal])

  useEffect(() => {
    // siteKey === undefined means the parent's /api/signup-config fetch
    // hasn't resolved yet — wait rather than treating it as "not configured".
    if (siteKey === undefined) return

    if (missingSiteKey) {
      // Genuinely not configured (admin hasn't set a site key yet, and no
      // env var fallback either) — don't block the form, just skip
      // rendering. Production should always have one configured (see
      // lib/turnstile.ts, which fails closed server-side on the secret
      // key if it's missing).
      console.warn("[turnstile] No site key configured (admin Settings or NEXT_PUBLIC_TURNSTILE_SITE_KEY) — CAPTCHA widget not rendered.")
      return
    }

    let cancelled = false

    loadTurnstileScript().then(() => {
      if (cancelled || !containerRef.current || !window.turnstile) return
      widgetIdRef.current = window.turnstile.render(containerRef.current, {
        sitekey: siteKey as string,
        callback: onVerify,
        "expired-callback": onExpire,
        theme: "auto",
      })
    })

    return () => {
      cancelled = true
      if (widgetIdRef.current && window.turnstile) {
        window.turnstile.remove(widgetIdRef.current)
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [missingSiteKey, siteKey])

  if (siteKey === undefined || missingSiteKey) return null

  return <div ref={containerRef} id={`turnstile-${reactId}`} className="flex justify-center" />
}
