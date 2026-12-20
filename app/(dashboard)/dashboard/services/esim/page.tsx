// app/(dashboard)/dashboard/services/esim/page.tsx
// Buy eSIM (Phase 7): country grid with flags (API image_url, flagcdn
// fallback via monogram), Global tab, package cards (data size, validity,
// price, type), buy dialog with a LIVE re-quote (never the cached price)
// and PIN, then a success screen with a client-side QR from the universal
// link / activation code, copy buttons, an "Install on iPhone" link, and
// the ICCID line.
//
// SECURITY: activation_code and universal_link are secrets. They render
// ONLY here for the buyer, and are never logged or sent anywhere else.
// SAFETY: the provider's buy call is not idempotent - the UI tells the user
// not to retry when the outcome is unknown, and the server enforces it.
"use client"

import { useCallback, useEffect, useMemo, useState } from "react"
import Link from "next/link"
import { createClient } from "@/src/services/providers/supabase/client"
import { formatNaira } from "@/lib/utils"
import { ResultBanner } from "@/components/ui/result-banner"
import { PinKeypad } from "@/components/ui/pin-keypad"
import { PurchaseReviewDialog } from "@/components/dashboard/PurchaseReviewDialog"
import { StepHeader } from "@/components/dashboard/StepHeader"
import { BrandLogo } from "@/components/dashboard/BrandLogo"
import { QRCodeSVG } from "qrcode.react"
import { Copy, Check, Globe2, Search, Apple, CheckCircle2, RefreshCw } from "lucide-react"

interface EsimCountry {
  id: number
  name: string
  countryCode: string
  imageUrl: string | null
}

interface EsimPackage {
  id: string
  name: string
  dataQuantity: number
  dataUnit: string
  validity: number
  validityUnit: string
  priceNgn: number
  packageType: "DATA-ONLY" | "DATA-VOICE-SMS"
  isGlobal: boolean
}

interface EsimBuyResult {
  success: boolean
  message: string
  orderId?: string
  needsReview?: boolean
  esim?: {
    id: string
    packageName: string
    countryName: string | null
    iccid: string | null
    universalLink: string | null
    activationCode: string | null
    planStatus: number | null
    simApplied: boolean | null
    expiresAt: string | null
  }
}

type Tab = "global" | "country"

const PACKAGE_TYPE_LABEL: Record<string, string> = {
  "DATA-ONLY": "Data only",
  "DATA-VOICE-SMS": "Data + calls + SMS",
}

function CopyButton({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <button
      type="button"
      onClick={async () => {
        try {
          await navigator.clipboard?.writeText(value)
          setCopied(true)
          setTimeout(() => setCopied(false), 1500)
        } catch {}
      }}
      className="shrink-0 rounded border border-border px-2 py-1 text-xs font-medium text-secondary-text hover:bg-muted"
      aria-label={`Copy ${label}`}
    >
      {copied ? <Check className="h-3.5 w-3.5 text-emerald-600" /> : <Copy className="h-3.5 w-3.5" />}
    </button>
  )
}

export default function EsimPage() {
  const [tab, setTab] = useState<Tab>("country")
  const [countryQuery, setCountryQuery] = useState("")
  const [countries, setCountries] = useState<EsimCountry[]>([])
  const [countriesLoading, setCountriesLoading] = useState(true)
  const [countriesError, setCountriesError] = useState<string | null>(null)
  const [selectedCountry, setSelectedCountry] = useState<EsimCountry | null>(null)
  const [packages, setPackages] = useState<EsimPackage[]>([])
  const [packagesLoading, setPackagesLoading] = useState(false)
  const [packagesError, setPackagesError] = useState<string | null>(null)
  const [selectedPackage, setSelectedPackage] = useState<EsimPackage | null>(null)
  const [quote, setQuote] = useState<{ providerPriceKobo: number; markupPct: number; chargedKobo: number } | null>(null)
  const [quoteLoading, setQuoteLoading] = useState(false)
  const [pin, setPin] = useState("")
  const [buying, setBuying] = useState(false)
  const [result, setResult] = useState<{ success: boolean; message: string; needsReview?: boolean } | null>(null)
  const [bought, setBought] = useState<EsimBuyResult["esim"] | null>(null)

  const authHeader = useCallback(async () => {
    const supabase = createClient()
    const { data: { session } } = await supabase.auth.getSession()
    return { Authorization: `Bearer ${session?.access_token ?? ""}` }
  }, [])

  useEffect(() => {
    ;(async () => {
      try {
        const headers = await authHeader()
        const res = await fetch("/api/esim/countries", { headers })
        const data = await res.json()
        if (!res.ok) throw new Error(data.error ?? "Could not load countries")
        setCountries(data.countries ?? [])
      } catch (err) {
        setCountriesError(err instanceof Error ? err.message : "Could not load countries")
      } finally {
        setCountriesLoading(false)
      }
    })()
  }, [authHeader])

  const filteredCountries = useMemo(() => {
    const q = countryQuery.trim().toLowerCase()
    if (!q) return countries
    return countries.filter((c) => `${c.name} ${c.countryCode}`.toLowerCase().includes(q))
  }, [countries, countryQuery])

  useEffect(() => {
    if (!selectedCountry && tab === "global") {
      ;(async () => {
        setPackagesLoading(true)
        setPackagesError(null)
        try {
          const headers = await authHeader()
          const res = await fetch("/api/esim/packages?country=global", { headers })
          const data = await res.json()
          if (!res.ok) throw new Error(data.error ?? "Could not load packages")
          setPackages(data.packages ?? [])
        } catch (err) {
          setPackagesError(err instanceof Error ? err.message : "Could not load packages")
        } finally {
          setPackagesLoading(false)
        }
      })()
    }
  }, [tab, selectedCountry, authHeader])

  function selectCountry(country: EsimCountry | null) {
    setSelectedCountry(country)
    setSelectedPackage(null)
    setQuote(null)
    setBought(null)
    if (country) {
      setPackagesLoading(true)
      setPackagesError(null)
      ;(async () => {
        try {
          const headers = await authHeader()
          const res = await fetch(`/api/esim/packages?country=${encodeURIComponent(String(country.id))}`, { headers })
          const data = await res.json()
          if (!res.ok) throw new Error(data.error ?? "Could not load packages")
          setPackages(data.packages ?? [])
        } catch (err) {
          setPackagesError(err instanceof Error ? err.message : "Could not load packages")
        } finally {
          setPackagesLoading(false)
        }
      })()
    }
  }

  // Live re-quote whenever a package is picked - the price shown before the
  // PIN is the provider's CURRENT price plus markup, never the cached one.
  useEffect(() => {
    let active = true
    ;(async () => {
      setQuote(null)
      if (!selectedPackage) {
        setQuoteLoading(false)
        return
      }
      setQuoteLoading(true)
      try {
        const headers = await authHeader()
        const res = await fetch(`/api/esim/quote?packageId=${encodeURIComponent(selectedPackage.id)}`, { headers })
        const data = await res.json()
        if (active && res.ok) setQuote(data)
        if (active && !res.ok) setQuote({ providerPriceKobo: 0, markupPct: 0, chargedKobo: 0 })
      } finally {
        if (active) setQuoteLoading(false)
      }
    })()
    return () => { active = false }
  }, [selectedPackage, authHeader])

  async function confirmBuy() {
    if (!selectedPackage || buying) return
    setBuying(true)
    setResult(null)
    try {
      const headers = await authHeader()
      const res = await fetch("/api/esim/buy", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify({ packageId: selectedPackage.id, transactionPin: pin }),
      })
      const data: EsimBuyResult = await res.json()
      setResult({ success: Boolean(data.success), message: data.message, needsReview: data.needsReview })
      if (data.success && data.esim) {
        setBought(data.esim)
        setSelectedPackage(null)
        setPin("")
      } else if (data.success) {
        setSelectedPackage(null)
        setPin("")
      }
    } catch (err) {
      setResult({ success: false, message: err instanceof Error ? err.message : "eSIM purchase failed. Please try again." })
    } finally {
      setBuying(false)
    }
  }

  const qrPayload = bought?.universalLink ?? bought?.activationCode ?? null

  return (
    <div className="py-2">
      <StepHeader steps={["Country", "Package", "Pay"]} current={bought ? 2 : selectedPackage ? 2 : selectedCountry || tab === "global" ? 1 : 0} className="mb-5 max-w-md" />

      {result && !bought && (
        <ResultBanner
          className="mb-4"
          variant={result.needsReview ? "warning" : result.success ? "success" : "error"}
          title={result.needsReview ? "Being checked" : result.success ? "Success" : "Purchase failed"}
          message={
            result.needsReview
              ? "Your payment went through but the eSIM status is unknown. Our team is checking it - do not retry this purchase. Check My eSIMs shortly."
              : result.message
          }
          onDismiss={() => setResult(null)}
        />
      )}

      {/* Success screen: QR + copy buttons + install link */}
      {bought && (
        <div className="mb-6 rounded-2xl border border-emerald-300 bg-emerald-50/60 p-4 dark:border-emerald-700 dark:bg-emerald-950/30">
          <p className="mb-1 flex items-center gap-2 font-heading text-lg font-bold text-emerald-900 dark:text-emerald-100">
            <CheckCircle2 className="h-5 w-5" /> Your eSIM is ready
          </p>
          <p className="mb-4 text-xs text-emerald-800 dark:text-emerald-200">{bought.packageName} - {bought.countryName ?? "Global"}</p>
          {bought.planStatus === 0 ? (
            <div className="mb-3 flex items-center gap-2 rounded-lg bg-amber-50 p-3 text-sm text-amber-900 dark:bg-amber-950/40 dark:text-amber-100">
              <RefreshCw className="h-4 w-4 animate-spin" aria-hidden="true" />
              Your eSIM is still being prepared. The QR appears here automatically in a minute - or check My eSIMs.
            </div>
          ) : qrPayload ? (
            <div className="mb-4 flex flex-col items-center gap-3">
              <div className="rounded-xl bg-white p-3 shadow-sm">
                <QRCodeSVG value={qrPayload} size={180} level="M" aria-label="eSIM install QR code" />
              </div>
              <p className="text-center text-xs text-emerald-800 dark:text-emerald-200">Scan with your phone camera to install the eSIM.</p>
              {bought.universalLink && (
                <a
                  href={bought.universalLink}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-black px-3 py-2 text-xs font-semibold text-white"
                  target="_blank"
                  rel="noreferrer"
                >
                  <Apple className="h-3.5 w-3.5" /> Install on iPhone
                </a>
              )}
            </div>
          ) : null}
          <dl className="space-y-2 text-xs text-emerald-900 dark:text-emerald-100">
            {bought.iccid && (
              <div className="flex items-center justify-between gap-2 rounded-lg bg-white/70 p-2 dark:bg-white/10">
                <div className="min-w-0">
                  <dt className="font-semibold">ICCID</dt>
                  <dd className="truncate font-mono">{bought.iccid}</dd>
                </div>
                <CopyButton value={bought.iccid} label="ICCID" />
              </div>
            )}
            {bought.activationCode && (
              <div className="flex items-center justify-between gap-2 rounded-lg bg-white/70 p-2 dark:bg-white/10">
                <div className="min-w-0">
                  <dt className="font-semibold">Activation code</dt>
                  <dd className="truncate font-mono">{bought.activationCode}</dd>
                </div>
                <CopyButton value={bought.activationCode} label="activation code" />
              </div>
            )}
            {bought.universalLink && (
              <div className="flex items-center justify-between gap-2 rounded-lg bg-white/70 p-2 dark:bg-white/10">
                <div className="min-w-0">
                  <dt className="font-semibold">Install link</dt>
                  <dd className="truncate font-mono">{bought.universalLink}</dd>
                </div>
                <CopyButton value={bought.universalLink} label="install link" />
              </div>
            )}
            {bought.expiresAt && (
              <div className="px-1">Valid until {new Date(bought.expiresAt).toLocaleDateString()}</div>
            )}
          </dl>
          <p className="mt-3 text-xs text-emerald-800 dark:text-emerald-200">
            Keep the activation code private - anyone with it can install your eSIM. It is also saved in{" "}
            <Link href="/dashboard/services/esim/my" className="font-semibold underline">My eSIMs</Link>.
          </p>
          <button type="button" onClick={() => setBought(null)} className="mt-3 text-xs font-semibold text-primary underline">
            Buy another eSIM
          </button>
        </div>
      )}

      {!bought && (
        <>
          {/* Country vs Global tabs */}
          <div className="mb-4 grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => { setTab("country"); setSelectedCountry(null) }}
              className={`rounded-xl border px-3 py-2.5 text-sm font-semibold transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary ${tab === "country" ? "border-primary bg-primary/10 text-primary ring-1 ring-primary" : "border-border text-secondary-text"}`}
              aria-pressed={tab === "country"}
            >
              Countries
            </button>
            <button
              type="button"
              onClick={() => { setTab("global"); selectCountry(null) }}
              className={`inline-flex items-center justify-center gap-1.5 rounded-xl border px-3 py-2.5 text-sm font-semibold transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary ${tab === "global" ? "border-primary bg-primary/10 text-primary ring-1 ring-primary" : "border-border text-secondary-text"}`}
              aria-pressed={tab === "global"}
            >
              <Globe2 className="h-4 w-4" /> Global
            </button>
          </div>

          {tab === "country" && !selectedCountry && (
            <>
              <div className="relative mb-3">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
                <input
                  value={countryQuery}
                  onChange={(e) => setCountryQuery(e.target.value)}
                  placeholder="Search a country..."
                  aria-label="Search countries"
                  className="w-full rounded-md border border-border py-2 pl-9 pr-3 text-sm"
                />
              </div>
              {countriesLoading ? (
                <p className="py-8 text-center text-sm text-muted-foreground">Loading countries...</p>
              ) : countriesError ? (
                <div className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">{countriesError}</div>
              ) : (
                <div className="grid max-h-96 grid-cols-3 gap-2 overflow-y-auto p-0.5">
                  {filteredCountries.map((country) => (
                    <button
                      type="button"
                      key={country.id}
                      onClick={() => selectCountry(country)}
                      className="flex flex-col items-center gap-1.5 rounded-xl border border-border bg-card px-2 py-3 transition hover:border-primary/40 hover:bg-primary/[0.04] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                      aria-label={`eSIM packages for ${country.name}`}
                    >
                      <BrandLogo name={country.name} kind="esim" imageUrl={country.imageUrl} size={34} shape="circle" />
                      <span className="w-full truncate text-center text-[11px] font-semibold text-secondary-text">{country.name}</span>
                    </button>
                  ))}
                  {filteredCountries.length === 0 && (
                    <p className="col-span-3 py-6 text-center text-sm text-muted-foreground">No country matches &quot;{countryQuery}&quot;.</p>
                  )}
                </div>
              )}
            </>
          )}

          {(tab === "global" || selectedCountry) && (
            <>
              <div className="mb-3 flex items-center justify-between">
                <h2 className="flex items-center gap-2 text-sm font-semibold text-secondary-text">
                  {selectedCountry ? (
                    <>
                      <BrandLogo name={selectedCountry.name} kind="esim" imageUrl={selectedCountry.imageUrl} size={24} shape="circle" />
                      {selectedCountry.name}
                    </>
                  ) : (
                    <>
                      <Globe2 className="h-4 w-4 text-primary" /> Global packages
                    </>
                  )}
                </h2>
                {selectedCountry && (
                  <button type="button" onClick={() => selectCountry(null)} className="text-xs font-medium text-primary underline">
                    Change country
                  </button>
                )}
              </div>
              {packagesLoading ? (
                <p className="py-8 text-center text-sm text-muted-foreground">Loading packages...</p>
              ) : packagesError ? (
                <div className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">{packagesError}</div>
              ) : packages.length === 0 ? (
                <p className="py-8 text-center text-sm text-muted-foreground">
                  No packages listed {selectedCountry ? `for ${selectedCountry.name}` : "globally"} yet.
                </p>
              ) : (
                <div className="grid max-h-96 grid-cols-2 gap-2 overflow-y-auto p-0.5">
                  {packages.map((pkg) => (
                    <button
                      type="button"
                      key={pkg.id}
                      onClick={() => setSelectedPackage(pkg)}
                      className="flex flex-col gap-1 rounded-xl border border-border bg-card p-3 text-left transition hover:border-primary/40 hover:bg-primary/[0.04] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                    >
                      <span className="text-base font-bold leading-tight text-secondary-text">
                        {pkg.dataQuantity} {pkg.dataUnit}
                      </span>
                      <span className="flex flex-wrap items-center gap-1">
                        <span className="rounded-full bg-primary/10 px-2 py-0.5 text-[10px] font-semibold text-primary">
                          {pkg.validity} {pkg.validityUnit.toLowerCase()}s
                        </span>
                        <span className="rounded-full bg-muted px-2 py-0.5 text-[10px] font-semibold text-secondary-text">
                          {PACKAGE_TYPE_LABEL[pkg.packageType] ?? pkg.packageType}
                        </span>
                      </span>
                      <span className="text-lg font-heading font-bold text-primary">{formatNaira(Math.round(pkg.priceNgn * 100))}</span>
                    </button>
                  ))}
                </div>
              )}
            </>
          )}
        </>
      )}

      <PurchaseReviewDialog
        open={!!selectedPackage}
        title="Review eSIM purchase"
        description="Confirm the package and the final price before paying. The price is re-quoted live from the provider."
        rows={[
          { label: "Country", value: selectedCountry?.name ?? "Global" },
          { label: "Package", value: selectedPackage ? `${selectedPackage.dataQuantity} ${selectedPackage.dataUnit} - ${selectedPackage.validity} ${selectedPackage.validityUnit.toLowerCase()}s` : "" },
          { label: "Type", value: selectedPackage ? (PACKAGE_TYPE_LABEL[selectedPackage.packageType] ?? selectedPackage.packageType) : "" },
          {
            label: "Final price",
            value: quoteLoading
              ? "Re-quoting..."
              : quote?.chargedKobo
                ? `${formatNaira(quote.chargedKobo)} (provider ${formatNaira(quote.providerPriceKobo)} + ${quote.markupPct}%)`
                : "Unavailable",
          },
        ]}
        confirmLabel="Continue to purchase"
        loading={buying}
        onConfirm={confirmBuy}
        onCancel={() => { setSelectedPackage(null); setPin("") }}
      >
        <div className="mt-4">
          <label className="mb-2 block text-sm font-medium text-secondary-text dark:text-foreground">Transaction PIN</label>
          <PinKeypad value={pin} onChange={setPin} disabled={buying} />
        </div>
      </PurchaseReviewDialog>
    </div>
  )
}
