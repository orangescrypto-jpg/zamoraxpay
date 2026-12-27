// components/gift/DataPlanPicker.tsx
// The gift creation plan picker: the SAME data plan list, tabs, Type
// dropdown, PlanCard grid and Best Value tag as the Data page, extracted
// into a reusable component. Fetches the same grouped pricing endpoint the
// Data page uses, so what the creator sees here is exactly what a direct
// buyer sees. Selection is reported to the parent via onPlanChange; the
// parent owns the money summary and the PIN step.
"use client"

import { useEffect, useMemo, useState } from "react"
import { useAuthCachedFetch } from "@/hooks/useCachedFetch"
import { formatNaira } from "@/lib/utils"
import { PlanCard, bestValueCodeAmong } from "@/components/dashboard/PlanCard"
import {
  type PlanGroup,
  type ValidityBucket,
  BUCKET_LABELS,
  BUCKET_ORDER,
  CATEGORY_LABELS,
  bucketFor,
  bucketOfGroupSafe,
  validityDaysFromPlanCode,
  labelFromPlanCode,
  sizeMbFromPlanCode,
  validityChipFromPlanCode,
  categoryLabel,
} from "@/lib/dataPlanHelpers"

export interface SelectedPlan {
  planCode: string
  category: string
  priceKobo: number
  label: string
}

interface DataPlanPickerProps {
  network: string
  value: SelectedPlan | null
  onPlanChange: (plan: SelectedPlan | null) => void
  disabled?: boolean
}

export function DataPlanPicker({ network, value, onPlanChange, disabled }: DataPlanPickerProps) {
  const [bucket, setBucket] = useState<ValidityBucket>("daily")
  const [category, setCategory] = useState("")

  // Same call, same caching contract as the Data page.
  const plansUrl = `/api/pricing?serviceType=data&networkOrBiller=${encodeURIComponent(network)}&grouped=1`
  const {
    data: plansData,
    loading: plansLoading,
    error: plansError,
  } = useAuthCachedFetch<{ groups: PlanGroup[] }>(plansUrl, {
    storageKey: `pricing:data:${network.toLowerCase()}`,
    storageVersion: 2,
    ttlMs: 60_000,
    fallback: { groups: [] },
    transform: (raw) => ({ groups: (raw as { groups?: PlanGroup[] }).groups ?? [] }),
  })
  const groups = useMemo(() => plansData.groups.filter((g) => g.variants.length > 0), [plansData])

  // Reset the selection whenever the (possibly cached) group list changes
  // and land on the first non-empty bucket - the same behavior as the Data
  // page, so nothing selectable is hidden behind an empty tab.
  useEffect(() => {
    setCategory("")
    onPlanChange(null)
    if (groups.length) {
      const firstNonEmpty =
        BUCKET_ORDER.find((b) =>
          groups.some((g) => bucketFor(validityDaysFromPlanCode(g.groupKey.split(":").pop() ?? g.groupKey)) === b),
        ) ?? "daily"
      setBucket(firstNonEmpty)
      const inFirstBucket = groups.filter(
        (g) => bucketFor(validityDaysFromPlanCode(g.groupKey.split(":").pop() ?? g.groupKey)) === firstNonEmpty,
      )
      const firstCat = inFirstBucket.length
        ? inFirstBucket[0].variants[0].category
        : groups[0].variants[0].category
      setCategory(firstCat)
      const firstInBucket =
        inFirstBucket.find((g) => g.variants.some((v) => v.category === firstCat)) ?? inFirstBucket[0] ?? groups[0]
      const v = firstInBucket.variants.find((x) => x.category === firstCat) ?? firstInBucket.variants[0]
      onPlanChange(toSelected(v))
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [groups])

  function toSelected(v: { planCode: string; category: string; priceKobo: number }): SelectedPlan {
    return { planCode: v.planCode, category: v.category, priceKobo: v.priceKobo, label: labelFromPlanCode(v.planCode) }
  }

  const groupsInBucket = groups.filter((g) => bucketOfGroupSafe(g) === bucket)
  // Same stable ordering as the Data page: known categories first (in
  // CATEGORY_LABELS order), anything unrecognized after, alphabetical.
  const categoriesInBucket = Array.from(
    new Set(groupsInBucket.flatMap((g) => g.variants.map((v) => v.category))),
  ).sort((a, b) => {
    const order = Object.keys(CATEGORY_LABELS)
    const ai = order.indexOf(a), bi = order.indexOf(b)
    if (ai === -1 && bi === -1) return a.localeCompare(b)
    if (ai === -1) return 1
    if (bi === -1) return -1
    return ai - bi
  })
  const groupsForCategory = groupsInBucket.filter((g) => g.variants.some((v) => v.category === category))

  function selectBucket(b: ValidityBucket) {
    setBucket(b)
    const inBucket = groups.filter((g) => bucketOfGroupSafe(g) === b)
    if (inBucket.length) {
      const cats = Array.from(new Set(inBucket.flatMap((g) => g.variants.map((v) => v.category))))
      const firstCat = cats.includes(category) ? category : cats[0]
      setCategory(firstCat)
      const firstGroup = inBucket.find((g) => g.variants.some((v) => v.category === firstCat)) ?? inBucket[0]
      const v = (firstGroup.variants.find((x) => x.category === firstCat) ?? firstGroup.variants[0])
      onPlanChange(toSelected(v))
    } else {
      setCategory("")
      onPlanChange(null)
    }
  }

  function selectCategory(c: string) {
    setCategory(c)
    const match = groupsInBucket.find((g) => g.variants.some((v) => v.category === c))
    if (match) {
      const v = (match.variants.find((x) => x.category === c) ?? match.variants[0])
      onPlanChange(toSelected(v))
    } else {
      onPlanChange(null)
    }
  }

  function selectVariantByCode(code: string) {
    const g = groupsForCategory.find((x) => x.variants.some((v) => v.planCode === code))
    if (!g || disabled) return
    const v = g.variants.find((y) => y.planCode === code)!
    onPlanChange(toSelected(v))
  }

  return (
    <div>
      <label className="mb-1 block text-sm font-medium text-secondary-text">Data plan</label>

      {!plansLoading && !plansError && groups.length > 0 && (
        <div className="mb-2 grid grid-cols-4 gap-1.5">
          {BUCKET_ORDER.map((b) => (
            <button
              type="button"
              key={b}
              onClick={() => selectBucket(b)}
              disabled={disabled}
              className={`rounded-md border py-1.5 text-xs font-medium ${bucket === b ? "border-primary bg-primary/10 text-primary" : "border-border text-secondary-text"}`}
            >
              {BUCKET_LABELS[b]}
            </button>
          ))}
        </div>
      )}

      {plansLoading ? (
        <div className="w-full rounded-md border border-border px-3 py-2 text-sm text-secondary-text/60">Loading plans…</div>
      ) : plansError ? (
        <div className="w-full rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">{plansError}</div>
      ) : groups.length === 0 ? (
        <div className="w-full rounded-md border border-border px-3 py-2 text-sm text-secondary-text/60">
          No data plans are configured for {network} yet.
        </div>
      ) : groupsInBucket.length === 0 ? (
        <div className="w-full rounded-md border border-border px-3 py-2 text-sm text-secondary-text/60">
          No {BUCKET_LABELS[bucket].toLowerCase()} plans for {network} right now - try another tab.
        </div>
      ) : (
        <>
          <select
            value={category}
            onChange={(e) => selectCategory(e.target.value)}
            aria-label="Data type"
            disabled={disabled}
            className="mb-2 w-full rounded-md border border-border px-3 py-2 text-sm"
          >
            {categoriesInBucket.map((c) => (
              <option key={c} value={c}>{categoryLabel(c)}</option>
            ))}
          </select>

          {groupsForCategory.length === 0 ? (
            <div className="w-full rounded-md border border-border px-3 py-2 text-sm text-secondary-text/60">
              No {categoryLabel(category).toLowerCase()} plans for {network} in this tab.
            </div>
          ) : (
            <div role="radiogroup" aria-label="Data plan" className="grid grid-cols-2 gap-2 p-0.5">
              {groupsForCategory.map((g) => {
                const v = g.variants.find((x) => x.category === category)!
                return (
                  <PlanCard
                    key={v.planCode}
                    plan={{
                      planCode: v.planCode,
                      label: labelFromPlanCode(v.planCode),
                      priceKobo: v.priceKobo,
                      sizeMb: sizeMbFromPlanCode(v.planCode),
                      validity: validityChipFromPlanCode(v.planCode),
                      category: null,
                    }}
                    selected={value?.planCode === v.planCode}
                    isBestValue={bestValueCodeAmong(
                      groupsForCategory.map((x) => {
                        const variant = x.variants.find((y) => y.category === category)!
                        return {
                          planCode: variant.planCode,
                          label: labelFromPlanCode(variant.planCode),
                          priceKobo: variant.priceKobo,
                          sizeMb: sizeMbFromPlanCode(variant.planCode),
                        }
                      }),
                    ) === v.planCode}
                    onSelect={selectVariantByCode}
                  />
                )
              })}
            </div>
          )}
        </>
      )}

      {value && (
        <p className="mt-1 text-sm font-medium text-secondary-text">
          Gift value {formatNaira(value.priceKobo)}
        </p>
      )}
    </div>
  )
}
