// app/(admin)/admin/provider-plans/page.tsx
// app/(admin)/admin/provider-plans/page.tsx
"use client"

import { useEffect, useState } from "react"
import type { ChangeEvent } from "react"
import { createClient } from "@/src/services/providers/supabase/client"

interface PlanMapping {
  id: string
  serviceType: string
  networkOrBiller: string
  planCode: string
  providerKey: string
  providerPlanId: string
  providerCostKobo: number
  providerPlanLabel: string | null
  isActive: boolean
}

// Must exactly match app/(admin)/admin/pricing/page.tsx's NETWORKS_OR_BILLERS -
// that's the canonical list the buy-flow pages and Pricing Rules use, so
// picking from here guarantees the mapping's network/biller will actually
// match a pricing rule (and what checkout sends) instead of drifting via
// free text (e.g. "Glo" vs "GLO").
const NETWORKS_OR_BILLERS: Record<string, string[]> = {
  data: ["MTN", "Airtel", "Glo", "9mobile"],
  cable: ["DSTV", "GOtv", "StarTimes", "Showmax"],
  exam_pin: ["WAEC", "NECO", "JAMB", "NABTEB"],
  epin: ["MTN", "Airtel", "Glo", "9mobile"],
  electricity: ["IKEDC", "EKEDC", "AEDC", "PHEDC", "IBEDC", "KEDCO"],
}

// Some services have a fixed, small set of valid plan_code values
// rather than admin-free-text plan codes (like data bundle codes). For
// these, offer a picker instead of free text - must match
// app/(admin)/admin/pricing/page.tsx's FIXED_PLAN_CODES exactly, since
// this is the same value a pricing rule and the router's
// getPlanProviderOptions lookup key on.
const FIXED_PLAN_CODES: Record<string, string[]> = {
  exam_pin: ["registration", "result_checker"],
  epin: ["100", "200", "500"], // VTU.ng-enforced denominations (see vtung.ts's VALID_EPIN_VALUES)
  electricity: ["prepaid", "postpaid"],
}

const PLAN_CODE_LABELS: Record<string, string> = {
  registration: "Registration PIN",
  result_checker: "Result Checker PIN",
  prepaid: "Prepaid",
  postpaid: "Postpaid",
  "100": "₦100 ePIN",
  "200": "₦200 ePIN",
  "500": "₦500 ePIN",
}

const EMPTY_FORM = {
  serviceType: "data",
  networkOrBiller: NETWORKS_OR_BILLERS["data"][0],
  planCode: "",
  providerKey: "pairgate",
  providerPlanId: "",
  providerCostNaira: "",
  providerPlanLabel: "",
}

export default function ProviderPlanMappingsPage() {
  const [mappings, setMappings] = useState<PlanMapping[]>([])
  const [loading, setLoading] = useState(true)
  const [form, setForm] = useState(EMPTY_FORM)
  const [saving, setSaving] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [bulkDeleting, setBulkDeleting] = useState(false)
  const [search, setSearch] = useState("")
  const [filterServiceType, setFilterServiceType] = useState("all")
  const [filterProvider, setFilterProvider] = useState("all")

  const [csvText, setCsvText] = useState("")
  const [uploadingCsv, setUploadingCsv] = useState(false)
  const [csvResult, setCsvResult] = useState<{
    createdCount: number
    updatedCount: number
    errorCount: number
    results: { row: number; status: "created" | "updated" | "error"; message?: string }[]
  } | null>(null)

  type SyncKey =
    | "clubkonnect"
    | "vtugate"
    | "pairgate-data"
    | "pairgate-cable"
    | "vtugate-exam-pin"
    | "vtugate-cable"
    | "clubkonnect-cable"
    | "clubkonnect-exam-pin"
    | "clubkonnect-epin"
    | "clubkonnect-betting"
    | "vtung-epin"
    | "cheapdatahub-exam-pin"
    | "inlomax"
    | "nomba"
    | "mysubwallet"
  const [syncingProvider, setSyncingProvider] = useState<SyncKey | null>(null)
  const [syncResults, setSyncResults] = useState<
    Record<
      SyncKey,
      { fetched?: number; created?: number; updated?: number; skipped?: number; deleted?: number; error?: string; cableProviderIdsSynced?: number; discoIdsSynced?: number; bettingBillerIdsSynced?: number; airtimeNetworkIdsSynced?: number; examPinTypeNote?: string; esimCountries?: number; esimGlobalPackages?: number; esimError?: string; bettingCodesSynced?: number } | null
    >
  >({
    clubkonnect: null,
    vtugate: null,
    "pairgate-data": null,
    "pairgate-cable": null,
    "vtugate-exam-pin": null,
    "vtugate-cable": null,
    "clubkonnect-cable": null,
    "clubkonnect-exam-pin": null,
    "clubkonnect-epin": null,
    "clubkonnect-betting": null,
    "vtung-epin": null,
    "cheapdatahub-exam-pin": null,
    inlomax: null,
    nomba: null,
    mysubwallet: null,
  })

  // VTUGate cable sync needs a real smartcard per biller (no
  // list-all-plans endpoint exists) - separate small form, not the
  // one-click syncProvider() path the other syncs use.
  const [vtugateCableForm, setVtugateCableForm] = useState({
    serviceId: "",
    smartcardNumber: "",
    biller: "DSTV",
    phone: "",
  })

  async function syncVtugateCable() {
    if (!vtugateCableForm.serviceId || !vtugateCableForm.smartcardNumber || !vtugateCableForm.phone) {
      alert("Fill in service ID, smartcard number, and phone")
      return
    }
    setSyncingProvider("vtugate-cable")
    setSyncResults((prev) => ({ ...prev, "vtugate-cable": null }))
    try {
      const headers = await getAuthHeader()
      const res = await fetch("/api/admin/provider-plan-mappings/sync-vtugate-cable", {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify(vtugateCableForm),
      })
      const data = await parseSyncResponse(res)
      if (!res.ok) {
        setSyncResults((prev) => ({ ...prev, "vtugate-cable": { error: data.error ?? "Sync failed" } }))
      } else {
        setSyncResults((prev) => ({ ...prev, "vtugate-cable": data }))
        load()
      }
    } catch (err) {
      setSyncResults((prev) => ({
        ...prev,
        "vtugate-cable": { error: err instanceof Error ? err.message : "Sync failed" },
      }))
    } finally {
      setSyncingProvider(null)
    }
  }

  // Reads the response body once and tries to parse it as JSON. A sync
  // route can occasionally fail before it reaches our own JSON error
  // handling (an auth gateway timeout, a platform-level 502/504 page,
  // etc.) and return HTML instead - calling res.json() directly on
  // that throws a cryptic "Unexpected token '<'" with no useful
  // message. This surfaces a clear, readable error instead.
  async function parseSyncResponse(res: Response) {
    const text = await res.text()
    try {
      return text ? JSON.parse(text) : {}
    } catch {
      return { error: `Server returned an unexpected response (HTTP ${res.status}). Please try again.` }
    }
  }

  async function syncProvider(key: SyncKey) {
    setSyncingProvider(key)
    setSyncResults((prev) => ({ ...prev, [key]: null }))
    try {
      const headers = await getAuthHeader()
      const res = await fetch(`/api/admin/provider-plan-mappings/sync-${key}`, { method: "POST", headers })
      const data = await parseSyncResponse(res)
      if (!res.ok) {
        setSyncResults((prev) => ({ ...prev, [key]: { error: data.error ?? "Sync failed" } }))
      } else {
        setSyncResults((prev) => ({ ...prev, [key]: data }))
        load()
      }
    } catch (err) {
      setSyncResults((prev) => ({ ...prev, [key]: { error: err instanceof Error ? err.message : "Sync failed" } }))
    } finally {
      setSyncingProvider(null)
    }
  }

  async function getAuthHeader() {
    const supabase = createClient()
    const { data: { session } } = await supabase.auth.getSession()
    return { Authorization: `Bearer ${session?.access_token}` }
  }

  // One-shot repair for mislabeled network rows already in the DB
  // ("GLO"/"AIRTEL"/"9MOBILE"/"GOTV" → "Glo"/"Airtel"/"9mobile"/"GOtv").
  // The syncs above now write canonical labels, but rows written before
  // that fix stay mislabeled — and mislabeled mappings/prices are
  // exactly why the buy pages showed plans for MTN only. Safe to re-run.
  const [normalizingNetworks, setNormalizingNetworks] = useState(false)
  const [normalizeResult, setNormalizeResult] = useState<string | null>(null)

  async function normalizeNetworks() {
    setNormalizingNetworks(true)
    setNormalizeResult(null)
    try {
      const headers = await getAuthHeader()
      const res = await fetch("/api/admin/provider-plan-mappings/normalize-networks", { method: "POST", headers })
      const data = await parseSyncResponse(res)
      if (!res.ok) {
        setNormalizeResult(data.error ?? "Repair failed")
      } else if (!data.relabels?.length) {
        setNormalizeResult("No mislabeled network rows found - nothing to fix.")
      } else {
        setNormalizeResult(
          `Fixed ${data.relabels.length} mislabeled network label${data.relabels.length === 1 ? "" : "s"} ` +
            `(${data.relabels.map((r: { from: string; to: string }) => `${r.from} → ${r.to}`).join(", ")}): ` +
            `${data.mappingsRelabeled} plan mapping${data.mappingsRelabeled === 1 ? "" : "s"} re-labeled, ` +
            `${data.rulesRelabeled} price row${data.rulesRelabeled === 1 ? "" : "s"} re-labeled` +
            (data.mappingsDuplicatesDeleted ? `, ${data.mappingsDuplicatesDeleted} duplicate mapping${data.mappingsDuplicatesDeleted === 1 ? "" : "s"} removed` : "") +
            (data.rulesDuplicatesDeleted ? `, ${data.rulesDuplicatesDeleted} duplicate price row${data.rulesDuplicatesDeleted === 1 ? "" : "s"} removed` : "") +
            ". Buy pages now read every network.",
        )
        load()
      }
    } catch (err) {
      setNormalizeResult(err instanceof Error ? err.message : "Repair failed")
    } finally {
      setNormalizingNetworks(false)
    }
  }

  async function load() {
    setLoading(true)
    const headers = await getAuthHeader()
    const res = await fetch("/api/admin/provider-plan-mappings", { headers })
    const data = await res.json()
    setMappings(data.mappings ?? [])
    setLoading(false)
  }

  useEffect(() => {
    load()
  }, [])

  async function saveMapping() {
    if (!form.networkOrBiller || !form.planCode || !form.providerPlanId || !form.providerCostNaira) {
      alert("Fill in network/biller, plan code, provider plan ID, and cost")
      return
    }

    // Same natural key the UNIQUE(service_type, network_or_biller, plan_code,
    // provider_key) constraint covers - if a row already exists there and
    // we're not already editing it, saving will silently overwrite it.
    // Warn first so the admin knows before it happens.
    if (!editingId) {
      const duplicate = mappings.find(
        (m) =>
          m.serviceType === form.serviceType &&
          m.networkOrBiller === form.networkOrBiller &&
          m.planCode === form.planCode &&
          m.providerKey === form.providerKey,
      )
      if (duplicate) {
        const confirmed = confirm(
          `A mapping already exists for ${form.providerKey} on ${form.networkOrBiller} ${form.planCode} ` +
            `(plan id ${duplicate.providerPlanId}, ₦${(duplicate.providerCostKobo / 100).toLocaleString()}). ` +
            `Saving will overwrite it with the new values. Continue?`,
        )
        if (!confirmed) return
      }
    }

    setSaving(true)
    const headers = await getAuthHeader()
    const res = await fetch("/api/admin/provider-plan-mappings", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify({
        id: editingId ?? undefined,
        serviceType: form.serviceType,
        networkOrBiller: form.networkOrBiller,
        planCode: form.planCode,
        providerKey: form.providerKey,
        providerPlanId: form.providerPlanId,
        providerCostKobo: Math.round(parseFloat(form.providerCostNaira) * 100),
        providerPlanLabel: form.providerPlanLabel || undefined,
      }),
    })
    setSaving(false)
    if (!res.ok) {
      const data = await res.json()
      alert(data.error ?? "Failed to save mapping")
      return
    }
    setForm(EMPTY_FORM)
    setEditingId(null)
    load()
  }

  function startEdit(m: PlanMapping) {
    setEditingId(m.id)
    setForm({
      serviceType: m.serviceType,
      networkOrBiller: m.networkOrBiller,
      planCode: m.planCode,
      providerKey: m.providerKey,
      providerPlanId: m.providerPlanId,
      providerCostNaira: String(m.providerCostKobo / 100),
      providerPlanLabel: m.providerPlanLabel ?? "",
    })
    window.scrollTo({ top: 0, behavior: "smooth" })
  }

  function cancelEdit() {
    setEditingId(null)
    setForm(EMPTY_FORM)
  }

  async function bulkUploadCsv() {
    if (!csvText.trim()) {
      alert("Paste CSV text first")
      return
    }
    setUploadingCsv(true)
    setCsvResult(null)
    const headers = await getAuthHeader()
    const res = await fetch("/api/admin/provider-plan-mappings/bulk", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify({ csv: csvText }),
    })
    const data = await res.json()
    setUploadingCsv(false)
    if (!res.ok) {
      alert(data.error ?? "Bulk upload failed")
      return
    }
    setCsvResult(data)
    if (data.createdCount + data.updatedCount > 0) load()
  }

  function handleCsvFile(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    if (!file) return
    const reader = new FileReader()
    reader.onload = () => setCsvText(String(reader.result ?? ""))
    reader.readAsText(file)
  }

  async function toggleActive(m: PlanMapping) {
    const headers = await getAuthHeader()
    await fetch("/api/admin/provider-plan-mappings", {
      method: "PATCH",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify({ id: m.id, isActive: !m.isActive }),
    })
    load()
  }

  async function remove(m: PlanMapping) {
    if (!confirm(`Remove ${m.providerKey} mapping for ${m.networkOrBiller} ${m.planCode}?`)) return
    const headers = await getAuthHeader()
    await fetch(`/api/admin/provider-plan-mappings?id=${m.id}`, { method: "DELETE", headers })
    load()
  }

  function toggleSelected(id: string) {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  function toggleSelectAllInGroup(group: PlanMapping[]) {
    const groupIds = group.map((m) => m.id)
    const allSelected = groupIds.every((id) => selectedIds.has(id))
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (allSelected) {
        groupIds.forEach((id) => next.delete(id))
      } else {
        groupIds.forEach((id) => next.add(id))
      }
      return next
    })
  }

  async function bulkDelete() {
    if (selectedIds.size === 0) return
    if (!confirm(`Remove ${selectedIds.size} selected mapping${selectedIds.size === 1 ? "" : "s"}? This cannot be undone.`)) return
    setBulkDeleting(true)
    const headers = await getAuthHeader()
    await fetch("/api/admin/provider-plan-mappings", {
      method: "DELETE",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify({ ids: Array.from(selectedIds) }),
    })
    setBulkDeleting(false)
    setSelectedIds(new Set())
    load()
  }

  // Group by our plan (service+network+planCode) so the cheapest-first
  // ordering the router will actually use is obvious at a glance.
  // Client-side filter is applied before grouping, so a search hides
  // whole groups that don't match rather than leaving empty ones.
  // Distinct provider keys present in the data, for the filter dropdown -
  // derived from mappings (not a fixed list) so it always matches whatever
  // has actually been synced/added, including providers not yet wired to a
  // "Sync from X" button above.
  const providerKeys = Array.from(new Set(mappings.map((m) => m.providerKey))).sort()

  const filteredMappings = mappings.filter((m) => {
    if (filterServiceType !== "all" && m.serviceType !== filterServiceType) return false
    if (filterProvider !== "all" && m.providerKey !== filterProvider) return false
    if (!search.trim()) return true
    const haystack = `${m.networkOrBiller} ${m.planCode} ${m.providerKey} ${m.providerPlanId} ${m.providerPlanLabel ?? ""}`.toLowerCase()
    return haystack.includes(search.trim().toLowerCase())
  })

  const grouped = filteredMappings.reduce<Record<string, PlanMapping[]>>((acc, m) => {
    const key = `${m.serviceType}|${m.networkOrBiller}|${m.planCode}`
    acc[key] = acc[key] ? [...acc[key], m] : [m]
    return acc
  }, {})

  return (
    <div className="p-6">
      <h1 className="mb-2 text-2xl font-heading font-bold">Provider Plan Mappings</h1>
      <p className="mb-6 max-w-2xl text-sm text-muted-foreground">
        Map the same plan (e.g. "MTN 200MB - 1 Day") to its plan ID and cost on each VTU provider
        that offers it. When more than one enabled provider is mapped to the same plan, the router
        tries the cheapest one first automatically, falling back to the next cheapest if it fails.
      </p>

      <div className="mb-8 max-w-2xl rounded-lg border border-border bg-white p-4">
        <h2 className="mb-3 font-heading font-semibold text-secondary-text">
          {editingId ? "Edit mapping" : "Add / update a mapping"}
        </h2>
        <div className="grid grid-cols-2 gap-3">
          <label className="text-xs text-muted-foreground">
            Service type
            <select
              value={form.serviceType}
              onChange={(e) => {
                const serviceType = e.target.value
                const options = NETWORKS_OR_BILLERS[serviceType] ?? []
                const fixedCodes = FIXED_PLAN_CODES[serviceType]
                setForm({
                  ...form,
                  serviceType,
                  networkOrBiller: options[0] ?? "",
                  planCode: fixedCodes ? fixedCodes[0] : "",
                })
              }}
              className="mt-1 w-full rounded-md border border-border px-2 py-1.5 text-sm"
            >
              <option value="data">Data</option>
              <option value="cable">Cable</option>
              <option value="exam_pin">Exam PIN</option>
              <option value="epin">ePIN (Recharge Card)</option>
              <option value="electricity">Electricity</option>
            </select>
          </label>
          <label className="text-xs text-muted-foreground">
            Provider
            <select
              value={form.providerKey}
              onChange={(e) => setForm({ ...form, providerKey: e.target.value })}
              className="mt-1 w-full rounded-md border border-border px-2 py-1.5 text-sm"
            >
              <option value="pairgate">Pairgate</option>
              <option value="cheapdatahub">CheapDataHub</option>
              <option value="vtpass">VTpass</option>
              <option value="vtung">VTU.ng</option>
              <option value="vtugate">VTUGate</option>
              <option value="connectbridge">ConnectBridge</option>
              <option value="clubkonnect">ClubKonnect</option>
              <option value="inlomax">Inlomax</option>
              <option value="nomba">Nomba</option>
              <option value="mysubwallet">mySubwallet</option>
            </select>
          </label>
          <label className="text-xs text-muted-foreground">
            Network / Biller
            <select
              value={form.networkOrBiller}
              onChange={(e) => setForm({ ...form, networkOrBiller: e.target.value })}
              className="mt-1 w-full rounded-md border border-border px-2 py-1.5 text-sm"
            >
              {(NETWORKS_OR_BILLERS[form.serviceType] ?? []).map((n) => (
                <option key={n} value={n}>{n}</option>
              ))}
            </select>
          </label>
          <label className="text-xs text-muted-foreground">
            OUR plan code (matches Pricing Rules)
            {FIXED_PLAN_CODES[form.serviceType] ? (
              <select
                value={form.planCode}
                onChange={(e) => setForm({ ...form, planCode: e.target.value })}
                className="mt-1 w-full rounded-md border border-border px-2 py-1.5 text-sm"
              >
                {FIXED_PLAN_CODES[form.serviceType].map((c) => (
                  <option key={c} value={c}>{PLAN_CODE_LABELS[c] ?? c}</option>
                ))}
              </select>
            ) : (
              <input
                value={form.planCode}
                onChange={(e) => setForm({ ...form, planCode: e.target.value })}
                className="mt-1 w-full rounded-md border border-border px-2 py-1.5 text-sm"
                placeholder="mtn-200mb-1day"
              />
            )}
          </label>
          <label className="text-xs text-muted-foreground">
            {form.serviceType === "electricity"
              ? "Provider priority marker (cost-ranking only)"
              : "Provider's plan ID / variation ID / provider_id"}
            <input
              value={form.providerPlanId}
              onChange={(e) => setForm({ ...form, providerPlanId: e.target.value })}
              className="mt-1 w-full rounded-md border border-border px-2 py-1.5 text-sm"
              placeholder={
                form.serviceType === "exam_pin"
                  ? "VTpass/CheapDataHub: variation_code or product_id (e.g. waec-3). Pairgate: full provider_id (e.g. waec-result-checker)"
                  : form.serviceType === "epin"
                    ? "e.g. 500 (VTU.ng's /api/v2/epins 'value' field - same as the plan code today)"
                    : form.serviceType === "electricity"
                      ? "e.g. ikedc-prepaid-pairgate (any label - never sent to the provider)"
                      : "e.g. 45 (Pairgate plan_id)"
              }
            />
            {form.serviceType === "exam_pin" && (
              <span className="mt-1 block text-[11px] text-muted-foreground/80">
                For Pairgate, whose /education/purchase has no separate plan field, this value
                overrides the exam body sent as provider_id (e.g. "waec-registration" vs
                "waec-result-checker") - not the plan code. For VTpass/CheapDataHub it overrides
                their plan/variation/product ID as usual.
              </span>
            )}
            {form.serviceType === "epin" && (
              <span className="mt-1 block text-[11px] text-muted-foreground/80">
                Only VTU.ng implements ePINs today. Its /api/v2/epins endpoint takes the
                denomination directly as "value" - no separate provider-plan ID exists, so this
                is used only to cost-rank providers if a second one is added later.
              </span>
            )}
            {form.serviceType === "electricity" && (
              <span className="mt-1 block text-[11px] text-muted-foreground/80">
                Every provider already takes "prepaid"/"postpaid" directly - there's no
                provider-specific code to map. This value is only used to pick and cost-rank the
                cheapest provider for this biller + meter type; put anything meaningful to you
                (it's never sent to the provider).
              </span>
            )}
          </label>
          <label className="text-xs text-muted-foreground">
            Provider's cost (₦)
            <input
              value={form.providerCostNaira}
              onChange={(e) => setForm({ ...form, providerCostNaira: e.target.value })}
              className="mt-1 w-full rounded-md border border-border px-2 py-1.5 text-sm"
              placeholder="92"
              inputMode="decimal"
            />
          </label>
          <label className="col-span-2 text-xs text-muted-foreground">
            Label (optional, for your own reference)
            <input
              value={form.providerPlanLabel}
              onChange={(e) => setForm({ ...form, providerPlanLabel: e.target.value })}
              className="mt-1 w-full rounded-md border border-border px-2 py-1.5 text-sm"
              placeholder="MTN 200MB - 1 Day"
            />
          </label>
        </div>
        <div className="mt-4 flex items-center gap-3">
          <button
            onClick={saveMapping}
            disabled={saving}
            className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50"
          >
            {saving ? "Saving..." : editingId ? "Update mapping" : "Save mapping"}
          </button>
          {editingId && (
            <button onClick={cancelEdit} className="text-sm text-muted-foreground hover:underline">
              Cancel edit
            </button>
          )}
        </div>
      </div>

      <div className="mb-8 max-w-2xl rounded-lg border border-border bg-white p-4">
        <h2 className="mb-1 font-heading font-semibold text-secondary-text">Bulk upload (CSV)</h2>
        <p className="mb-3 text-xs text-muted-foreground">
          Columns required: service_type, network_or_biller, plan_code, provider_key, provider_plan_id,
          provider_cost_naira. Optional: provider_plan_label. Each row upserts the same way the form above
          does, so re-uploading a file just updates the matching rows instead of duplicating them.
        </p>
        <input type="file" accept=".csv,text/csv" onChange={handleCsvFile} className="mb-3 block text-sm" />
        <textarea
          value={csvText}
          onChange={(e) => setCsvText(e.target.value)}
          placeholder={
            "service_type,network_or_biller,plan_code,provider_key,provider_plan_id,provider_cost_naira,provider_plan_label\n" +
            "data,MTN,mtn-1gb-30days,cheapdatahub,88,350,MTN 1GB Monthly"
          }
          rows={6}
          className="mb-3 w-full rounded-md border border-border px-3 py-2 font-mono text-xs"
        />
        <button
          onClick={bulkUploadCsv}
          disabled={uploadingCsv}
          className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50"
        >
          {uploadingCsv ? "Uploading..." : "Upload CSV"}
        </button>

        {csvResult && (
          <div className="mt-4 rounded-md bg-muted/40 p-3 text-sm">
            <p className="mb-2 font-medium text-secondary-text">
              {csvResult.createdCount} new, {csvResult.updatedCount} duplicate{csvResult.updatedCount === 1 ? "" : "s"} updated
              {csvResult.errorCount > 0 && `, ${csvResult.errorCount} failed`}
            </p>
            {csvResult.updatedCount > 0 && (
              <ul className="mb-2 space-y-1 text-xs text-secondary-text">
                {csvResult.results
                  .filter((r) => r.status === "updated")
                  .map((r) => (
                    <li key={r.row}>
                      Row {r.row}: {r.message}
                    </li>
                  ))}
              </ul>
            )}
            {csvResult.errorCount > 0 && (
              <ul className="space-y-1 text-xs text-destructive">
                {csvResult.results
                  .filter((r) => r.status === "error")
                  .map((r) => (
                    <li key={r.row}>
                      Row {r.row}: {r.message}
                    </li>
                  ))}
              </ul>
            )}
          </div>
        )}
      </div>

      {/* Repair card: re-labels network rows already stored under a
          mislabeled name (the "only MTN shows plans" bug). One click,
          safe to re-run - a second pass finds nothing to fix. */}
      <div className="mb-8 max-w-4xl rounded-lg border border-amber-400 bg-amber-50 p-4">
        <h2 className="mb-1 font-heading font-semibold text-secondary-text">Fix network labels (one-time repair)</h2>
        <p className="mb-3 text-xs text-muted-foreground">
          Older syncs filed Glo, Airtel, 9mobile (and GOtv) plans and prices under mislabeled names like
          &quot;GLO&quot;, &quot;AIRTEL&quot;, &quot;9MOBILE&quot;, &quot;GOTV&quot; - which is why the Buy Data /
          Buy Cable pages only showed MTN. This re-labels those rows to the correct names and re-prices them. The
          syncs above now write the correct names; this button repairs data already saved. Safe to run again.
        </p>
        <button
          onClick={normalizeNetworks}
          disabled={normalizingNetworks}
          className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50"
        >
          {normalizingNetworks ? "Fixing..." : "Fix network labels"}
        </button>
        {normalizeResult && (
          <div className="mt-4 rounded-md bg-muted/40 p-3 text-sm">
            <p className="text-secondary-text">{normalizeResult}</p>
          </div>
        )}
      </div>

      <div className="mb-8 grid max-w-4xl gap-4 sm:grid-cols-2">
        <div className="rounded-lg border border-border bg-white p-4">
          <h2 className="mb-1 font-heading font-semibold text-secondary-text">Sync live plans - mySubwallet</h2>
          <p className="mb-3 text-xs text-muted-foreground">
            Pulls mySubwallet&apos;s full catalog (data plans, cable packages, exam bodies) plus the ID maps the purchase
            adapter needs (cable providers, discos, betting billers, network IDs) and refreshes the eSIM country and
            global package cache. Prices are then reconciled into Pricing Rules for data, cable and exam pins. Requires
            the mySubwallet API key saved on the Providers page.
          </p>
          <button
            onClick={() => syncProvider("mysubwallet")}
            disabled={syncingProvider === "mysubwallet"}
            className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50"
          >
            {syncingProvider === "mysubwallet" ? "Syncing..." : "Sync from mySubwallet"}
          </button>

          {syncResults.mysubwallet && (
            <div className="mt-4 rounded-md bg-muted/40 p-3 text-sm">
              {syncResults.mysubwallet.error ? (
                <p className="text-destructive">{syncResults.mysubwallet.error}</p>
              ) : (
                <div className="font-medium text-secondary-text">
                  <p>
                    Fetched {syncResults.mysubwallet.fetched} plans - {syncResults.mysubwallet.created} new,{" "}
                    {syncResults.mysubwallet.updated} updated
                    {syncResults.mysubwallet.skipped ? `, ${syncResults.mysubwallet.skipped} skipped` : ""}
                    {syncResults.mysubwallet.deleted ? `, ${syncResults.mysubwallet.deleted} removed` : ""}.
                  </p>
                  <p className="mt-1 text-xs text-muted-foreground">
                    Credential maps: {syncResults.mysubwallet.cableProviderIdsSynced ?? 0} cable providers,{" "}
                    {syncResults.mysubwallet.discoIdsSynced ?? 0} discos,{" "}
                    {syncResults.mysubwallet.bettingBillerIdsSynced ?? 0} betting billers,{" "}
                    {syncResults.mysubwallet.airtimeNetworkIdsSynced ?? 0} network IDs.
                    {syncResults.mysubwallet.esimError ? (
                      <span className="block text-destructive">eSIM catalog: {syncResults.mysubwallet.esimError}</span>
                    ) : (
                      <span className="block">
                        eSIM catalog: {syncResults.mysubwallet.esimCountries ?? 0} countries,{" "}
                        {syncResults.mysubwallet.esimGlobalPackages ?? 0} global packages.
                      </span>
                    )}
                  </p>
                  {syncResults.mysubwallet.examPinTypeNote && (
                    <p className="mt-2 rounded-md border border-amber-300 bg-amber-50 p-2 text-xs font-normal text-amber-900">
                      Verify pin type: {syncResults.mysubwallet.examPinTypeNote}
                    </p>
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        <div className="rounded-lg border border-border bg-white p-4">
          <h2 className="mb-1 font-heading font-semibold text-secondary-text">Sync live plans - ClubKonnect</h2>
          <p className="mb-3 text-xs text-muted-foreground">
            Pulls ClubKonnect's live data bundle plan list and wholesale prices and upserts them into the
            mappings below (service_type "data") - no manual typing needed. Uses the UserID saved on the
            Providers page; run that setup first if this returns nothing.
          </p>
          <button
            onClick={() => syncProvider("clubkonnect")}
            disabled={syncingProvider === "clubkonnect"}
            className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50"
          >
            {syncingProvider === "clubkonnect" ? "Syncing..." : "Sync from ClubKonnect"}
          </button>

          {syncResults.clubkonnect && (
            <div className="mt-4 rounded-md bg-muted/40 p-3 text-sm">
              {syncResults.clubkonnect.error ? (
                <p className="text-destructive">{syncResults.clubkonnect.error}</p>
              ) : (
                <p className="font-medium text-secondary-text">
                  Fetched {syncResults.clubkonnect.fetched} plans - {syncResults.clubkonnect.created} new,{" "}
                  {syncResults.clubkonnect.updated} updated
                  {syncResults.clubkonnect.skipped ? `, ${syncResults.clubkonnect.skipped} skipped` : ""}
                  {syncResults.clubkonnect.deleted ? `, ${syncResults.clubkonnect.deleted} removed` : ""}.
                </p>
              )}
            </div>
          )}
        </div>

        <div className="rounded-lg border border-border bg-white p-4">
          <h2 className="mb-1 font-heading font-semibold text-secondary-text">Sync live plans - ClubKonnect (Cable)</h2>
          <p className="mb-3 text-xs text-muted-foreground">
            Pulls ClubKonnect's live DSTV, GOtv, StarTimes, and Showmax package list and their wholesale prices
            (via APICableTVPackagesV2) and upserts them into the mappings below (service_type "cable") - no
            manual typing needed. Uses the UserID saved on the Providers page.
          </p>
          <button
            onClick={() => syncProvider("clubkonnect-cable")}
            disabled={syncingProvider === "clubkonnect-cable"}
            className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50"
          >
            {syncingProvider === "clubkonnect-cable" ? "Syncing..." : "Sync from ClubKonnect (Cable)"}
          </button>

          {syncResults["clubkonnect-cable"] && (
            <div className="mt-4 rounded-md bg-muted/40 p-3 text-sm">
              {syncResults["clubkonnect-cable"]!.error ? (
                <p className="text-destructive">{syncResults["clubkonnect-cable"]!.error}</p>
              ) : (
                <p className="font-medium text-secondary-text">
                  Fetched {syncResults["clubkonnect-cable"]!.fetched} plans -{" "}
                  {syncResults["clubkonnect-cable"]!.created} new, {syncResults["clubkonnect-cable"]!.updated} updated
                  {syncResults["clubkonnect-cable"]!.skipped
                    ? `, ${syncResults["clubkonnect-cable"]!.skipped} skipped`
                    : ""}
                  {syncResults["clubkonnect-cable"]!.deleted ? `, ${syncResults["clubkonnect-cable"]!.deleted} removed` : ""}.
                </p>
              )}
            </div>
          )}
        </div>

        <div className="rounded-lg border border-border bg-white p-4">
          <h2 className="mb-1 font-heading font-semibold text-secondary-text">Sync live plans - ClubKonnect (Exam Pins)</h2>
          <p className="mb-3 text-xs text-muted-foreground">
            Pulls ClubKonnect's live WAEC and JAMB exam pin catalog and prices (via APIWAECPackagesV2 and
            APIJAMBPackagesV2) and upserts them into the mappings below (service_type "exam_pin"). Uses the
            UserID saved on the Providers page - JAMB's catalog may require a real account to return results.
          </p>
          <button
            onClick={() => syncProvider("clubkonnect-exam-pin")}
            disabled={syncingProvider === "clubkonnect-exam-pin"}
            className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50"
          >
            {syncingProvider === "clubkonnect-exam-pin" ? "Syncing..." : "Sync from ClubKonnect (Exam Pins)"}
          </button>

          {syncResults["clubkonnect-exam-pin"] && (
            <div className="mt-4 rounded-md bg-muted/40 p-3 text-sm">
              {syncResults["clubkonnect-exam-pin"]!.error ? (
                <p className="text-destructive">{syncResults["clubkonnect-exam-pin"]!.error}</p>
              ) : (
                <p className="font-medium text-secondary-text">
                  Fetched {syncResults["clubkonnect-exam-pin"]!.fetched} products -{" "}
                  {syncResults["clubkonnect-exam-pin"]!.created} new, {syncResults["clubkonnect-exam-pin"]!.updated}{" "}
                  updated
                  {syncResults["clubkonnect-exam-pin"]!.skipped
                    ? `, ${syncResults["clubkonnect-exam-pin"]!.skipped} skipped`
                    : ""}
                  {syncResults["clubkonnect-exam-pin"]!.deleted
                    ? `, ${syncResults["clubkonnect-exam-pin"]!.deleted} removed`
                    : ""}
                  .
                </p>
              )}
            </div>
          )}
        </div>

        <div className="rounded-lg border border-border bg-white p-4">
          <h2 className="mb-1 font-heading font-semibold text-secondary-text">Sync live plans - ClubKonnect (ePIN)</h2>
          <p className="mb-3 text-xs text-muted-foreground">
            ClubKonnect has no catalog endpoint for ePIN (MTN/Glo/Airtel/9mobile recharge-card PINs) - it's a flat
            discount off face value, same as their airtime pricing. Set "ePIN discount %" (and, optionally, a
            per-network override) on the Providers page for ClubKonnect first, then run this to write the 4
            networks x 3 denominations (100/200/500) into the mappings below (service_type "epin") at that
            discounted cost. Re-run after changing the discount to update prices.
          </p>
          <button
            onClick={() => syncProvider("clubkonnect-epin")}
            disabled={syncingProvider === "clubkonnect-epin"}
            className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50"
          >
            {syncingProvider === "clubkonnect-epin" ? "Syncing..." : "Sync from ClubKonnect (ePIN)"}
          </button>

          {syncResults["clubkonnect-epin"] && (
            <div className="mt-4 rounded-md bg-muted/40 p-3 text-sm">
              {syncResults["clubkonnect-epin"]!.error ? (
                <p className="text-destructive">{syncResults["clubkonnect-epin"]!.error}</p>
              ) : (
                <p className="font-medium text-secondary-text">
                  Fetched {syncResults["clubkonnect-epin"]!.fetched} plans -{" "}
                  {syncResults["clubkonnect-epin"]!.created} new, {syncResults["clubkonnect-epin"]!.updated} updated
                  {syncResults["clubkonnect-epin"]!.skipped ? `, ${syncResults["clubkonnect-epin"]!.skipped} skipped` : ""}
                  {syncResults["clubkonnect-epin"]!.deleted ? `, ${syncResults["clubkonnect-epin"]!.deleted} removed` : ""}.
                </p>
              )}
            </div>
          )}
        </div>

        <div className="rounded-lg border border-border bg-white p-4">
          <h2 className="mb-1 font-heading font-semibold text-secondary-text">Sync live plans - ClubKonnect (Betting)</h2>
          <p className="mb-3 text-xs text-muted-foreground">
            Pulls ClubKonnect&apos;s live betting company list (via APIBettingTypeV2) and stores the code map the
            betting adapter needs — display name to BettingCompany code (e.g. &quot;Sporty Bet&quot; to
            &quot;prd-sporty-bet&quot;) — on the ClubKonnect provider row. Betting is a flexible-amount service with
            no per-plan prices, so nothing is written to the mappings below or to Pricing Rules; only the code map.
            Run it once (and after ClubKonnect changes its catalog) so betting purchases and the customer-facing
            platform list include ClubKonnect&apos;s platforms. Uses the UserID saved on the Providers page.
          </p>
          <button
            onClick={() => syncProvider("clubkonnect-betting")}
            disabled={syncingProvider === "clubkonnect-betting"}
            className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50"
          >
            {syncingProvider === "clubkonnect-betting" ? "Syncing..." : "Sync from ClubKonnect (Betting)"}
          </button>

          {syncResults["clubkonnect-betting"] && (
            <div className="mt-4 rounded-md bg-muted/40 p-3 text-sm">
              {syncResults["clubkonnect-betting"]!.error ? (
                <p className="text-destructive">{syncResults["clubkonnect-betting"]!.error}</p>
              ) : (
                <p className="font-medium text-secondary-text">
                  Fetched {syncResults["clubkonnect-betting"]!.fetched} betting companies -{" "}
                  {syncResults["clubkonnect-betting"]!.bettingCodesSynced ?? 0} code
                  {(syncResults["clubkonnect-betting"]!.bettingCodesSynced ?? 0) === 1 ? "" : "s"} stored
                  {syncResults["clubkonnect-betting"]!.skipped
                    ? `, ${syncResults["clubkonnect-betting"]!.skipped} skipped`
                    : ""}
                  .
                </p>
              )}
            </div>
          )}
        </div>

        <div className="rounded-lg border border-border bg-white p-4">
          <h2 className="mb-1 font-heading font-semibold text-secondary-text">Sync live plans - VTU.ng (ePIN)</h2>
          <p className="mb-3 text-xs text-muted-foreground">
            Same situation as ClubKonnect's ePIN above - VTU.ng's public API has no price-list endpoint for ePIN
            either, only a flat discount off face value. Set VTU.ng's own "ePIN discount %" on the Providers page
            first (independent from ClubKonnect's), then run this to write its 4 networks x 3 denominations into
            the mappings below.
          </p>
          <button
            onClick={() => syncProvider("vtung-epin")}
            disabled={syncingProvider === "vtung-epin"}
            className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50"
          >
            {syncingProvider === "vtung-epin" ? "Syncing..." : "Sync from VTU.ng (ePIN)"}
          </button>

          {syncResults["vtung-epin"] && (
            <div className="mt-4 rounded-md bg-muted/40 p-3 text-sm">
              {syncResults["vtung-epin"]!.error ? (
                <p className="text-destructive">{syncResults["vtung-epin"]!.error}</p>
              ) : (
                <p className="font-medium text-secondary-text">
                  Fetched {syncResults["vtung-epin"]!.fetched} plans -{" "}
                  {syncResults["vtung-epin"]!.created} new, {syncResults["vtung-epin"]!.updated} updated
                  {syncResults["vtung-epin"]!.skipped ? `, ${syncResults["vtung-epin"]!.skipped} skipped` : ""}
                  {syncResults["vtung-epin"]!.deleted ? `, ${syncResults["vtung-epin"]!.deleted} removed` : ""}.
                </p>
              )}
            </div>
          )}
        </div>

        <div className="rounded-lg border border-border bg-white p-4">
          <h2 className="mb-1 font-heading font-semibold text-secondary-text">Sync live plans - CheapDataHub (Exam Pins)</h2>
          <p className="mb-3 text-xs text-muted-foreground">
            Pulls CheapDataHub's live exam PIN product list and prices (via GET /exam-pin/products/) and upserts
            them into the mappings below (service_type "exam_pin"). Uses the API key saved on the Providers page.
          </p>
          <button
            onClick={() => syncProvider("cheapdatahub-exam-pin")}
            disabled={syncingProvider === "cheapdatahub-exam-pin"}
            className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50"
          >
            {syncingProvider === "cheapdatahub-exam-pin" ? "Syncing..." : "Sync from CheapDataHub (Exam Pins)"}
          </button>

          {syncResults["cheapdatahub-exam-pin"] && (
            <div className="mt-4 rounded-md bg-muted/40 p-3 text-sm">
              {syncResults["cheapdatahub-exam-pin"]!.error ? (
                <p className="text-destructive">{syncResults["cheapdatahub-exam-pin"]!.error}</p>
              ) : (
                <p className="font-medium text-secondary-text">
                  Fetched {syncResults["cheapdatahub-exam-pin"]!.fetched} products -{" "}
                  {syncResults["cheapdatahub-exam-pin"]!.created} new, {syncResults["cheapdatahub-exam-pin"]!.updated}{" "}
                  updated
                  {syncResults["cheapdatahub-exam-pin"]!.skipped
                    ? `, ${syncResults["cheapdatahub-exam-pin"]!.skipped} skipped`
                    : ""}
                  {syncResults["cheapdatahub-exam-pin"]!.deleted
                    ? `, ${syncResults["cheapdatahub-exam-pin"]!.deleted} removed`
                    : ""}
                  .
                </p>
              )}
            </div>
          )}
        </div>

        <div className="rounded-lg border border-border bg-white p-4">
          <h2 className="mb-1 font-heading font-semibold text-secondary-text">Sync live plans - Inlomax</h2>
          <p className="mb-3 text-xs text-muted-foreground">
            Pulls Inlomax's entire live catalog in one call (GET /api/services) - data bundles, cable plans,
            and exam pins - and upserts them into the mappings below. Requires the Inlomax API key saved on
            the Providers page.
          </p>
          <button
            onClick={() => syncProvider("inlomax")}
            disabled={syncingProvider === "inlomax"}
            className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50"
          >
            {syncingProvider === "inlomax" ? "Syncing..." : "Sync from Inlomax"}
          </button>

          {syncResults.inlomax && (
            <div className="mt-4 rounded-md bg-muted/40 p-3 text-sm">
              {syncResults.inlomax.error ? (
                <p className="text-destructive">{syncResults.inlomax.error}</p>
              ) : (
                <p className="font-medium text-secondary-text">
                  Fetched {syncResults.inlomax.fetched} plans - {syncResults.inlomax.created} new,{" "}
                  {syncResults.inlomax.updated} updated
                  {syncResults.inlomax.skipped ? `, ${syncResults.inlomax.skipped} skipped` : ""}
                  {syncResults.inlomax.deleted ? `, ${syncResults.inlomax.deleted} removed` : ""}.
                </p>
              )}
            </div>
          )}
        </div>

        <div className="rounded-lg border border-border bg-white p-4">
          <h2 className="mb-1 font-heading font-semibold text-secondary-text">Sync live plans - VTUGate</h2>
          <p className="mb-3 text-xs text-muted-foreground">
            Pulls VTUGate's live data bundle plan list and prices (via fetchallservices + fetchdataplans) and
            upserts them into the mappings below (service_type "data"). Requires the VTUGate API key saved on
            the Providers page.
          </p>
          <button
            onClick={() => syncProvider("vtugate")}
            disabled={syncingProvider === "vtugate"}
            className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50"
          >
            {syncingProvider === "vtugate" ? "Syncing..." : "Sync from VTUGate"}
          </button>

          {syncResults.vtugate && (
            <div className="mt-4 rounded-md bg-muted/40 p-3 text-sm">
              {syncResults.vtugate.error ? (
                <p className="text-destructive">{syncResults.vtugate.error}</p>
              ) : (
                <p className="font-medium text-secondary-text">
                  Fetched {syncResults.vtugate.fetched} plans - {syncResults.vtugate.created} new,{" "}
                  {syncResults.vtugate.updated} updated
                  {syncResults.vtugate.skipped ? `, ${syncResults.vtugate.skipped} skipped` : ""}
                  {syncResults.vtugate.deleted ? `, ${syncResults.vtugate.deleted} removed` : ""}.
                </p>
              )}
            </div>
          )}
        </div>

        <div className="rounded-lg border border-border bg-white p-4">
          <h2 className="mb-1 font-heading font-semibold text-secondary-text">Sync live plans - Pairgate (Data)</h2>
          <p className="mb-3 text-xs text-muted-foreground">
            Pulls Pairgate's live data plan categories (CG, SME, GIFTING, AWOOF, etc.) per network and their
            prices, and upserts them into the mappings below (service_type "data"). Requires the Pairgate API
            key saved on the Providers page.
          </p>
          <button
            onClick={() => syncProvider("pairgate-data")}
            disabled={syncingProvider === "pairgate-data"}
            className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50"
          >
            {syncingProvider === "pairgate-data" ? "Syncing..." : "Sync from Pairgate (Data)"}
          </button>

          {syncResults["pairgate-data"] && (
            <div className="mt-4 rounded-md bg-muted/40 p-3 text-sm">
              {syncResults["pairgate-data"]!.error ? (
                <p className="text-destructive">{syncResults["pairgate-data"]!.error}</p>
              ) : (
                <p className="font-medium text-secondary-text">
                  Fetched {syncResults["pairgate-data"]!.fetched} plans - {syncResults["pairgate-data"]!.created} new,{" "}
                  {syncResults["pairgate-data"]!.updated} updated
                  {syncResults["pairgate-data"]!.skipped
                    ? `, ${syncResults["pairgate-data"]!.skipped} skipped`
                    : ""}
                  {syncResults["pairgate-data"]!.deleted
                    ? `, ${syncResults["pairgate-data"]!.deleted} removed`
                    : ""}
                  .
                </p>
              )}
            </div>
          )}
        </div>

        <div className="rounded-lg border border-border bg-white p-4">
          <h2 className="mb-1 font-heading font-semibold text-secondary-text">Sync live plans - Pairgate (Cable)</h2>
          <p className="mb-3 text-xs text-muted-foreground">
            Pulls Pairgate's live DSTV, GOtv, and StarTimes package list and prices, and upserts them into the
            mappings below (service_type "cable"). Requires the Pairgate API key saved on the Providers page.
          </p>
          <button
            onClick={() => syncProvider("pairgate-cable")}
            disabled={syncingProvider === "pairgate-cable"}
            className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50"
          >
            {syncingProvider === "pairgate-cable" ? "Syncing..." : "Sync from Pairgate (Cable)"}
          </button>

          {syncResults["pairgate-cable"] && (
            <div className="mt-4 rounded-md bg-muted/40 p-3 text-sm">
              {syncResults["pairgate-cable"]!.error ? (
                <p className="text-destructive">{syncResults["pairgate-cable"]!.error}</p>
              ) : (
                <p className="font-medium text-secondary-text">
                  Fetched {syncResults["pairgate-cable"]!.fetched} plans - {syncResults["pairgate-cable"]!.created} new,{" "}
                  {syncResults["pairgate-cable"]!.updated} updated
                  {syncResults["pairgate-cable"]!.skipped
                    ? `, ${syncResults["pairgate-cable"]!.skipped} skipped`
                    : ""}
                  {syncResults["pairgate-cable"]!.deleted
                    ? `, ${syncResults["pairgate-cable"]!.deleted} removed`
                    : ""}
                  .
                </p>
              )}
            </div>
          )}
        </div>

        <div className="rounded-lg border border-border bg-white p-4">
          <h2 className="mb-1 font-heading font-semibold text-secondary-text">Sync live plans - VTUGate (Exam Pins)</h2>
          <p className="mb-3 text-xs text-muted-foreground">
            Pulls VTUGate's live exam pin catalog and per-pin prices (via fetchallservices + geteducationtypeprice)
            and upserts them into the mappings below (service_type "exam_pin"). Requires the VTUGate API key saved
            on the Providers page.
          </p>
          <button
            onClick={() => syncProvider("vtugate-exam-pin")}
            disabled={syncingProvider === "vtugate-exam-pin"}
            className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50"
          >
            {syncingProvider === "vtugate-exam-pin" ? "Syncing..." : "Sync from VTUGate (Exam Pins)"}
          </button>

          {syncResults["vtugate-exam-pin"] && (
            <div className="mt-4 rounded-md bg-muted/40 p-3 text-sm">
              {syncResults["vtugate-exam-pin"]!.error ? (
                <p className="text-destructive">{syncResults["vtugate-exam-pin"]!.error}</p>
              ) : (
                <p className="font-medium text-secondary-text">
                  Fetched {syncResults["vtugate-exam-pin"]!.fetched} products -{" "}
                  {syncResults["vtugate-exam-pin"]!.created} new, {syncResults["vtugate-exam-pin"]!.updated} updated
                  {syncResults["vtugate-exam-pin"]!.skipped
                    ? `, ${syncResults["vtugate-exam-pin"]!.skipped} skipped`
                    : ""}
                  {syncResults["vtugate-exam-pin"]!.deleted
                    ? `, ${syncResults["vtugate-exam-pin"]!.deleted} removed`
                    : ""}
                  .
                </p>
              )}
            </div>
          )}
        </div>

        <div className="rounded-lg border border-border bg-white p-4">
          <h2 className="mb-1 font-heading font-semibold text-secondary-text">Sync live plans - VTUGate (Cable)</h2>
          <p className="mb-3 text-xs text-muted-foreground">
            VTUGate has no list-all-cable-plans endpoint - the only way to see a biller's catalog is to verify a
            real smartcard number against it. Enter one real smartcard you own or trust for the biller below; this
            captures that biller's full plan list and prices in one call (service_type "cable"). Run once per
            biller (DSTV, GOtv, StarTimes) to cover all of them.
          </p>
          <div className="mb-3 grid gap-2 sm:grid-cols-2 sm:max-w-xl">
            <input
              type="text"
              placeholder="Service ID"
              value={vtugateCableForm.serviceId}
              onChange={(e) => setVtugateCableForm((f) => ({ ...f, serviceId: e.target.value }))}
              className="rounded-md border border-border px-3 py-2 text-sm"
            />
            <select
              value={vtugateCableForm.biller}
              onChange={(e) => setVtugateCableForm((f) => ({ ...f, biller: e.target.value }))}
              className="rounded-md border border-border px-3 py-2 text-sm"
            >
              <option value="DSTV">DSTV</option>
              <option value="GOtv">GOtv</option>
              <option value="StarTimes">StarTimes</option>
            </select>
            <input
              type="text"
              placeholder="Smartcard number"
              value={vtugateCableForm.smartcardNumber}
              onChange={(e) => setVtugateCableForm((f) => ({ ...f, smartcardNumber: e.target.value }))}
              className="rounded-md border border-border px-3 py-2 text-sm"
            />
            <input
              type="text"
              placeholder="Phone number"
              value={vtugateCableForm.phone}
              onChange={(e) => setVtugateCableForm((f) => ({ ...f, phone: e.target.value }))}
              className="rounded-md border border-border px-3 py-2 text-sm"
            />
          </div>
          <button
            onClick={syncVtugateCable}
            disabled={syncingProvider === "vtugate-cable"}
            className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50"
          >
            {syncingProvider === "vtugate-cable" ? "Syncing..." : "Sync from VTUGate (Cable)"}
          </button>

          {syncResults["vtugate-cable"] && (
            <div className="mt-4 rounded-md bg-muted/40 p-3 text-sm">
              {syncResults["vtugate-cable"]!.error ? (
                <p className="text-destructive">{syncResults["vtugate-cable"]!.error}</p>
              ) : (
                <p className="font-medium text-secondary-text">
                  Fetched {syncResults["vtugate-cable"]!.fetched} plans - {syncResults["vtugate-cable"]!.created} new,{" "}
                  {syncResults["vtugate-cable"]!.updated} updated
                  {syncResults["vtugate-cable"]!.skipped
                    ? `, ${syncResults["vtugate-cable"]!.skipped} skipped`
                    : ""}
                  {syncResults["vtugate-cable"]!.deleted
                    ? `, ${syncResults["vtugate-cable"]!.deleted} removed`
                    : ""}
                  .
                </p>
              )}
            </div>
          )}
        </div>

        <div className="rounded-lg border border-border bg-white p-4">
          <h2 className="mb-1 font-heading font-semibold text-secondary-text">Sync live plans - Nomba</h2>
          <p className="mb-3 text-xs text-muted-foreground">
            Pulls Nomba&apos;s live data bundle catalog (per network) and cable TV product list and upserts them
            into the mappings below (service_type &quot;data&quot; and &quot;cable&quot;). Uses the Nomba
            credentials (accountId, clientId, clientSecret) saved on the Providers page. Plans Nomba no longer
            lists are removed immediately as part of the sync, and the count is reported below.
          </p>
          <button
            onClick={() => syncProvider("nomba")}
            disabled={syncingProvider === "nomba"}
            className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50"
          >
            {syncingProvider === "nomba" ? "Syncing..." : "Sync from Nomba"}
          </button>

          {syncResults.nomba && (
            <div className="mt-4 rounded-md bg-muted/40 p-3 text-sm">
              {syncResults.nomba.error ? (
                <p className="text-destructive">{syncResults.nomba.error}</p>
              ) : (
                <p className="font-medium text-secondary-text">
                  Fetched {syncResults.nomba.fetched} plans - {syncResults.nomba.created} new,{" "}
                  {syncResults.nomba.updated} updated
                  {syncResults.nomba.skipped ? `, ${syncResults.nomba.skipped} skipped` : ""}
                  {syncResults.nomba.deleted ? `, ${syncResults.nomba.deleted} removed` : ""}.
                </p>
              )}
            </div>
          )}
        </div>
      </div>

      {mappings.length > 0 && (
        <div className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:max-w-2xl">
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search network, plan code, provider..."
            className="flex-1 rounded-md border border-border px-3 py-2 text-sm"
          />
          <select
            value={filterServiceType}
            onChange={(e) => setFilterServiceType(e.target.value)}
            className="rounded-md border border-border px-3 py-2 text-sm sm:w-48"
          >
            <option value="all">All service types</option>
            {Object.keys(NETWORKS_OR_BILLERS).map((s) => (
              <option key={s} value={s}>{s.replace("_", " ")}</option>
            ))}
          </select>
          <select
            value={filterProvider}
            onChange={(e) => setFilterProvider(e.target.value)}
            className="rounded-md border border-border px-3 py-2 text-sm sm:w-48"
          >
            <option value="all">All providers</option>
            {providerKeys.map((p) => (
              <option key={p} value={p}>{p}</option>
            ))}
          </select>
        </div>
      )}

      {loading ? (
        <p className="text-muted-foreground">Loading...</p>
      ) : mappings.length === 0 ? (
        <p className="text-sm text-muted-foreground">No plan mappings yet.</p>
      ) : Object.keys(grouped).length === 0 ? (
        <p className="text-sm text-muted-foreground">No mappings match your search.</p>
      ) : (
        <div className="max-w-3xl space-y-4">
          {selectedIds.size > 0 && (
            <div className="sticky top-0 z-10 flex items-center justify-between rounded-lg border border-primary bg-primary/5 px-4 py-2 text-sm">
              <span className="font-medium text-secondary-text">{selectedIds.size} selected</span>
              <div className="flex items-center gap-3">
                <button onClick={() => setSelectedIds(new Set())} className="text-xs text-muted-foreground hover:underline">
                  Clear
                </button>
                <button
                  onClick={bulkDelete}
                  disabled={bulkDeleting}
                  className="rounded-md bg-destructive px-3 py-1.5 text-xs font-medium text-white disabled:opacity-50"
                >
                  {bulkDeleting ? "Deleting..." : "Delete selected"}
                </button>
              </div>
            </div>
          )}
          {Object.entries(grouped).map(([key, group]) => {
            const [serviceType, networkOrBiller, planCode] = key.split("|")
            const groupIds = group.map((m) => m.id)
            const allSelected = groupIds.every((id) => selectedIds.has(id))
            return (
              <div key={key} className="rounded-lg border border-border bg-white p-4">
                <div className="mb-2 flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={allSelected}
                    onChange={() => toggleSelectAllInGroup(group)}
                    className="h-4 w-4 rounded border-border"
                    aria-label={`Select all mappings for ${serviceType} ${networkOrBiller} ${planCode}`}
                  />
                  <p className="text-sm font-medium text-secondary-text">
                    {serviceType} · {networkOrBiller} · {planCode}
                  </p>
                </div>
                <div className="space-y-1">
                  {group
                    .slice()
                    .sort((a, b) => a.providerCostKobo - b.providerCostKobo)
                    .map((m, idx) => (
                      <div
                        key={m.id}
                        className="flex items-center justify-between rounded-md bg-muted/40 px-3 py-2 text-sm"
                      >
                        <span className="flex items-center gap-2">
                          <input
                            type="checkbox"
                            checked={selectedIds.has(m.id)}
                            onChange={() => toggleSelected(m.id)}
                            className="h-4 w-4 rounded border-border"
                          />
                          {idx === 0 && <span className="mr-1 text-accent">★ cheapest</span>}
                          {m.providerKey}
                          {m.serviceType === "electricity" ? "" : ` - plan id ${m.providerPlanId}`}
                          {" "}- ₦{(m.providerCostKobo / 100).toLocaleString()}
                          {m.providerPlanLabel ? ` (${m.providerPlanLabel})` : ""}
                          {!m.isActive && <span className="ml-2 text-muted-foreground">(inactive)</span>}
                        </span>
                        <span className="flex gap-3">
                          <button onClick={() => startEdit(m)} className="text-xs text-primary hover:underline">
                            Edit
                          </button>
                          <button onClick={() => toggleActive(m)} className="text-xs text-primary hover:underline">
                            {m.isActive ? "Disable" : "Enable"}
                          </button>
                          <button onClick={() => remove(m)} className="text-xs text-destructive hover:underline">
                            Remove
                          </button>
                        </span>
                      </div>
                    ))}
                </div>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
