// components/dashboard/BrandLogo.tsx
// Brand + catalog logo with a monogram fallback (Phase 10 redesign).
//
// Two rendering paths:
//  1. KNOWN brands (MTN, Airtel, Glo, 9mobile, DSTV, GOtv, StarTimes,
//     Showmax, the discos, exam boards) resolve to local SVG badges under
//     /public/brands/ - clean brand-colour rounded squares with a wordmark
//     or monogram. Nothing is hotlinked and no trademarked artwork was
//     copied; the badges are original brand-colour marks.
//  2. DYNAMIC catalogs (betting billers, discos when the API returns logos,
//     eSIM country flags) use the image URL the API returns via next/image
//     (hosts whitelisted in next.config.js remotePatterns), falling back to
//     a monogram tile when the image fails or is missing.
//
// Accessibility: every logo gets alt text; when used inside a button the
// button carries its own aria-label (see NetworkPicker/BillerPicker).
"use client"

import Image from "next/image"
import { useState } from "react"
import { cn } from "@/lib/utils"

export type BrandKind = "network" | "cable" | "disco" | "betting" | "exam" | "epin" | "esim"

// Normalizes any label ("9mobile", "9MOBILE", "9 Mobile", "StarTimes",
// "STARTIME", "PHEDC", "Port Harcourt Electricity") to a brand slug.
const BRAND_SLUGS: Record<string, string> = {
  mtn: "mtn",
  airtel: "airtel",
  glo: "glo",
  "9mobile": "9mobile",
  etisalat: "9mobile",
  t2: "9mobile",
  dstv: "dstv",
  gotv: "gotv",
  startimes: "startimes",
  startime: "startimes",
  showmax: "showmax",
  ikedc: "ikeja",
  eko: "eko",
  ekedc: "eko",
  aedc: "abuja",
  phedc: "port-harcourt",
  ibedc: "ibadan",
  kedco: "kano",
  kaedco: "kaduna",
  jed: "jos",
  eedc: "enugu",
  bedc: "benin",
  yedc: "yola",
  bet9ja: "bet9ja",
  sportybet: "sportybet",
  nairabet: "nairabet",
  betking: "betking",
  "1xbet": "1xbet",
  msport: "msport",
  waec: "waec",
  neco: "neco",
  jamb: "jamb",
  nabteb: "nabteb",
  bulk_sms: "bulksms",
  esim: "esim",
}

// Brand colours drive the monogram fallback tiles (and are the same colours
// baked into the local SVG badges, so a fallback never clashes).
const BRAND_COLORS: Record<string, { bg: string; fg: string; mono: string }> = {
  mtn: { bg: "#FFCB05", fg: "#1A1A1A", mono: "MTN" },
  airtel: { bg: "#E4002B", fg: "#FFFFFF", mono: "airtel" },
  glo: { bg: "#00A651", fg: "#FFFFFF", mono: "glo" },
  "9mobile": { bg: "#0A7B3E", fg: "#FFFFFF", mono: "9mob" },
  dstv: { bg: "#003399", fg: "#FFFFFF", mono: "DStv" },
  gotv: { bg: "#1C3F94", fg: "#FFFFFF", mono: "GOtv" },
  startimes: { bg: "#ED1C24", fg: "#FFFFFF", mono: "Star" },
  showmax: { bg: "#00A0DC", fg: "#FFFFFF", mono: "SM" },
  "port-harcourt": { bg: "#0B7285", fg: "#FFFFFF", mono: "PH" },
  ikeja: { bg: "#0066B3", fg: "#FFFFFF", mono: "IKJ" },
  eko: { bg: "#E94E1B", fg: "#FFFFFF", mono: "EKO" },
  abuja: { bg: "#007A33", fg: "#FFFFFF", mono: "ABJ" },
  ibadan: { bg: "#6A1B9A", fg: "#FFFFFF", mono: "IBD" },
  kano: { bg: "#C62828", fg: "#FFFFFF", mono: "KAN" },
  kaduna: { bg: "#1565C0", fg: "#FFFFFF", mono: "KAD" },
  jos: { bg: "#2E7D32", fg: "#FFFFFF", mono: "JOS" },
  enugu: { bg: "#8D6E63", fg: "#FFFFFF", mono: "ENU" },
  benin: { bg: "#00838F", fg: "#FFFFFF", mono: "BEN" },
  yola: { bg: "#B71C1C", fg: "#FFFFFF", mono: "YOL" },
  bet9ja: { bg: "#0F9D58", fg: "#FFFFFF", mono: "B9" },
  sportybet: { bg: "#E1121F", fg: "#FFFFFF", mono: "SB" },
  nairabet: { bg: "#0B5ED7", fg: "#FFFFFF", mono: "NB" },
  betking: { bg: "#F5A800", fg: "#1A1A1A", mono: "BK" },
  "1xbet": { bg: "#0B6E4F", fg: "#FFFFFF", mono: "1x" },
  msport: { bg: "#7C3AED", fg: "#FFFFFF", mono: "MS" },
  waec: { bg: "#1E5AA8", fg: "#FFFFFF", mono: "W" },
  neco: { bg: "#2E7D32", fg: "#FFFFFF", mono: "N" },
  jamb: { bg: "#00695C", fg: "#FFFFFF", mono: "J" },
  nabteb: { bg: "#AD1457", fg: "#FFFFFF", mono: "NAB" },
  bulksms: { bg: "#2563EB", fg: "#FFFFFF", mono: "SMS" },
  esim: { bg: "#7C3AED", fg: "#FFFFFF", mono: "eSIM" },
}

function slugFor(name: string): string {
  const key = String(name ?? "").trim().toLowerCase().replace(/[^a-z0-9]/g, "")
  if (BRAND_SLUGS[key]) return BRAND_SLUGS[key]
  // A few multi-word forms ("port harcourt", "9 mobile").
  const spaced = String(name ?? "").trim().toLowerCase()
  if (spaced.includes("port harcourt") || spaced.includes("portharcourt")) return "port-harcourt"
  if (spaced.includes("9 mobile")) return "9mobile"
  return key
}

export function brandColor(name: string): { bg: string; fg: string } {
  const colors = BRAND_COLORS[slugFor(name)]
  return colors ? { bg: colors.bg, fg: colors.fg } : { bg: "#2563EB", fg: "#FFFFFF" }
}

interface BrandLogoProps {
  name: string
  kind?: BrandKind
  /** Image URL from a dynamic catalog (betting biller logo, disco logo, eSIM flag). */
  imageUrl?: string | null
  size?: number
  className?: string
  /** Rounded square badges (default) vs circles (eSIM flags look better round). */
  shape?: "square" | "circle"
}

export function BrandLogo({ name, kind = "network", imageUrl, size = 40, className, shape = "square" }: BrandLogoProps) {
  const [imageFailed, setImageFailed] = useState(false)
  const slug = slugFor(name)
  const colors = BRAND_COLORS[slug] ?? { bg: "#2563EB", fg: "#FFFFFF", mono: String(name ?? "?").slice(0, 3).toUpperCase() }
  const rounded = shape === "circle" ? "rounded-full" : "rounded-xl"
  const dimension = { width: size, height: size }

  // Known brand: local SVG badge, no network request at all. (eSIM country
  // flags are not known brands, so they fall through to the dynamic image
  // path below unless a caller passed no image.)
  if (kind !== "esim" || slug !== "esim") {
    const known = ["mtn", "airtel", "glo", "9mobile", "dstv", "gotv", "startimes", "showmax", "port-harcourt", "ikeja", "eko", "abuja", "ibadan", "kano", "kaduna", "jos", "enugu", "benin", "yola", "waec", "neco", "jamb", "nabteb", "bet9ja", "sportybet", "nairabet", "betking", "1xbet", "msport"]
    if (known.includes(slug)) {
      return (
        <span className={cn("inline-flex shrink-0 overflow-hidden", rounded, className)} style={dimension}>
          <Image
            src={`/brands/${slug}.svg`}
            alt={`${name} logo`}
            width={size}
            height={size}
            className="h-full w-full object-cover"
            unoptimized
          />
        </span>
      )
    }
  }

  // Dynamic catalog image (when the API supplies one and it loads).
  if (imageUrl && !imageFailed) {
    return (
      <span className={cn("inline-flex shrink-0 overflow-hidden bg-white ring-1 ring-border", rounded, className)} style={dimension}>
        <Image
          src={imageUrl}
          alt={`${name} logo`}
          width={size}
          height={size}
          className="h-full w-full object-contain p-0.5"
          onError={() => setImageFailed(true)}
          unoptimized
        />
      </span>
    )
  }

  // Monogram fallback - brand colour tile with the short mark.
  return (
    <span
      aria-hidden="true"
      className={cn("inline-flex shrink-0 items-center justify-center font-heading font-bold", rounded, className)}
      style={{ ...dimension, backgroundColor: colors.bg, color: colors.fg, fontSize: Math.max(10, size * 0.34) }}
    >
      {colors.mono}
    </span>
  )
}
