// app/(admin)/admin/feature-flags/page.tsx
"use client"

import { useEffect, useState } from "react"
import { createClient } from "@/src/services/providers/supabase/client"
import type { FeatureFlag } from "@/src/types"

export default function AdminFeatureFlagsPage() {
  const [flags, setFlags] = useState<FeatureFlag[]>([])
  const [loading, setLoading] = useState(true)
  // Per-flag save feedback - "saved" clears itself after 2s, "error"
  // stays until the next toggle attempt (so a failed save doesn't
  // silently look the same as a successful one, which is exactly what
  // was happening before: the switch flipped optimistically and that
  // was the only feedback, saved or not).
  const [status, setStatus] = useState<Record<string, "saved" | "error">>({})

  async function getAuthHeader() {
    const supabase = createClient()
    const { data: { session } } = await supabase.auth.getSession()
    return { Authorization: `Bearer ${session?.access_token}` }
  }

  async function load() {
    const headers = await getAuthHeader()
    const res = await fetch("/api/admin/feature-flags", { headers })
    const data = await res.json()
    setFlags(data.flags ?? [])
    setLoading(false)
  }

  useEffect(() => {
    load()
  }, [])

  async function toggle(flag: FeatureFlag) {
    const nextEnabled = !flag.isEnabled
    setFlags((prev) => prev.map((f) => (f.key === flag.key ? { ...f, isEnabled: nextEnabled } : f)))
    setStatus((prev) => ({ ...prev, [flag.key]: undefined as any }))

    const headers = await getAuthHeader()
    try {
      const res = await fetch("/api/admin/feature-flags", {
        method: "PATCH",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify({ key: flag.key, isEnabled: nextEnabled }),
      })
      if (!res.ok) throw new Error("Save failed")

      setStatus((prev) => ({ ...prev, [flag.key]: "saved" }))
      setTimeout(() => {
        setStatus((prev) => {
          const { [flag.key]: _, ...rest } = prev
          return rest
        })
      }, 2000)
    } catch {
      // Roll the switch back - the toggle didn't actually take, so the
      // UI shouldn't keep showing it as flipped.
      setFlags((prev) => prev.map((f) => (f.key === flag.key ? { ...f, isEnabled: !nextEnabled } : f)))
      setStatus((prev) => ({ ...prev, [flag.key]: "error" }))
    }
  }

  return (
    <div className="p-6">
      <h1 className="mb-6 text-2xl font-heading font-bold">Feature Flags</h1>

      {loading ? (
        <p className="text-muted-foreground">Loading...</p>
      ) : (
        <div className="max-w-2xl space-y-2">
          {flags.map((flag) => (
            <div key={flag.key} className="flex items-center justify-between rounded-lg border border-border bg-white p-4">
              <div>
                <p className="text-sm font-medium text-secondary">{flag.label}</p>
                {flag.description && <p className="text-xs text-muted-foreground">{flag.description}</p>}
              </div>
              <div className="flex items-center gap-2">
                {status[flag.key] === "saved" && <span className="text-xs font-medium text-accent">Saved</span>}
                {status[flag.key] === "error" && (
                  <span className="text-xs font-medium text-red-600">Failed to save</span>
                )}
                <button
                  onClick={() => toggle(flag)}
                  className={`h-6 w-11 rounded-full transition-colors ${flag.isEnabled ? "bg-accent" : "bg-muted"}`}
                >
                  <span
                    className={`block h-5 w-5 translate-x-0.5 rounded-full bg-white transition-transform ${
                      flag.isEnabled ? "translate-x-5" : ""
                    }`}
                  />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
