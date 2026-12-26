// app/(dashboard)/dashboard/services/airtime/page.tsx
"use client"

import { useCallback, useEffect, useState } from "react"
import Link from "next/link"
import { useOrderStatusPolling } from "@/hooks/useOrderStatusPolling"
import { useWalletBalance } from "@/hooks/useWalletBalance"
import { useSearchParams } from "next/navigation"
import { createClient } from "@/src/services/providers/supabase/client"
import { formatNaira } from "@/lib/utils"
import { useAuth } from "@/hooks/useAuth"
import { detectNetwork, matchesSelectedNetwork, type NetworkName } from "@/lib/networkDetect"
import { PurchaseReviewDialog } from "@/components/dashboard/PurchaseReviewDialog"
import { NetworkPicker } from "@/components/dashboard/NetworkPicker"
import { ResultBanner } from "@/components/ui/result-banner"
import { AmountChips } from "@/components/ui/amount-chips"
import { PinKeypad } from "@/components/ui/pin-keypad"
import { normalizeNgPhone } from "@/lib/phoneNormalize"
import { RecentPhoneChips } from "@/components/ui/recent-phone-chips"
import { pushRecentPhone } from "@/lib/recentPhones"
import { recordQuickBuy } from "@/lib/quickBuyStore"
import { savePurchaseDraft, loadPurchaseDraft, clearPurchaseDraft, type PurchaseDraft } from "@/lib/purchaseDraft"
import { queueFailedPurchase } from "@/lib/purchaseQueue"
import PurchaseRetryBanner, { notifyPurchaseQueueChanged } from "@/components/shared/PurchaseRetryBanner"
import PurchaseDraftBanner from "@/components/shared/PurchaseDraftBanner"
import { isNetworkFailure } from "@/lib/networkFailure" 
import { PromoCodeField, type ValidatedPromo } from "@/components/dashboard/PromoCodeField"
import { GiftMessageField, GiftShareButton, giftShareText } from "@/components/dashboard/GiftMessageField"

const NETWORKS: NetworkName[] = ["MTN", "Airtel", "Glo", "9mobile"]

export default function AirtimePage() {
  const { user } = useAuth()
  const searchParams = useSearchParams()
  const [network, setNetwork] = useState<NetworkName>(() => {
    if (typeof window === "undefined") return NETWORKS[0]
    try {
      const saved = localStorage.getItem("zamoraxpay:last-airtime-network")
      if (saved && (NETWORKS as string[]).includes(saved)) return saved as NetworkName
    } catch {}
    return NETWORKS[0]
  })
  const [phone, setPhone] = useState("")
  // Remember last selected network (local only)
  function selectNetwork(n: NetworkName) {
    setNetwork(n)
    try { localStorage.setItem("zamoraxpay:last-airtime-network", n) } catch {}
  }

  // Deep-link support: /dashboard/services/airtime?network=MTN&phone=0801...
  // Pre-fills the form from share links or "Buy again" shortcuts on the
  // homepage. Lives at the top-level of the component (not inside
  // selectNetwork) so it runs on mount - the previous version nested this
  // useEffect inside selectNetwork, which silently broke deep-linking.
  useEffect(() => {
    const n = searchParams.get("network")
    if (n && (NETWORKS as string[]).includes(n)) selectNetwork(n as NetworkName)
    const ph = searchParams.get("phone")
    if (ph) setPhone(normalizeNgPhone(ph))
    // Queued-retry support: restore a saved amount from the retry link.
    const amt = searchParams.get("amount")
    if (amt && Number(amt) >= 100 && Number(amt) <= 100_000) setAmount(String(Math.round(Number(amt))))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams])

  // RETENTION FEATURE (draft/resume): with no deep-link prefill, offer
  // to continue the last half-filled airtime form saved on this device.
  const [draftBanner, setDraftBanner] = useState<PurchaseDraft | null>(null)
  useEffect(() => {
    const hasDeepLink = searchParams.get("network") || searchParams.get("phone")
    if (hasDeepLink) return
    const draft = loadPurchaseDraft("airtime")
    // Only offer when it differs from what the form already shows
    // (otherwise the banner is noise right after a fresh visit).
    if (draft && (draft.phone || draft.amount)) setDraftBanner(draft)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  // Pre-fill with the user's own registered number for the common case
  // (buying for self) - still a plain editable input, so switching to
  // someone else's number just means typing over it.
  useEffect(() => {
    if (user?.phone && phone === "") setPhone(user.phone)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.phone])
  const [amount, setAmount] = useState("")
  const [pin, setPin] = useState("")
  const [loading, setLoading] = useState(false)
  const [reviewOpen, setReviewOpen] = useState(false)
  const [result, setResult] = useState<{
    success: boolean
    message: string
    /** Set when the order is pending - drives the live status poller. */
    orderId?: string
    isPending?: boolean
  } | null>(null)
  // Set when the server rejects the purchase because the number and
  // selected network don't match. This is a hard gate, not a dismissible
  // dialog - the user must explicitly tick a checkbox acknowledging the
  // mismatch and resubmit before the purchase is retried with
  // confirmNetworkMismatch: true. Cleared whenever network or phone
  // changes, so an old confirmation can't silently carry over to a
  // different number.
  const [networkConfirmNeeded, setNetworkConfirmNeeded] = useState<{ detected: string | null } | null>(null)
  const [ackMismatch, setAckMismatch] = useState(false)

  // BALANCE AWARENESS (audit finding): show the wallet balance on the
  // sticky bar and warn before the PIN round-trip when the typed amount
  // exceeds it. 30s client-side cache; refreshed after a purchase.
  const { balanceKobo, loading: balanceLoading, refresh: refreshBalance } = useWalletBalance()
  const amountKobo = amount ? Math.round(parseFloat(amount) * 100) : null
  const balanceTooLow =
    balanceKobo > 0 && amountKobo != null && amountKobo >= 10000 && amountKobo > balanceKobo

  // RETENTION FEATURES — checkout promo code + gift message. The promo
  // is validated read-only here (the server re-validates at purchase);
  // the gift note rides along on the order when this is a gift for
  // someone else's number.
  const [promoCode, setPromoCode] = useState("")
  const [promoValidated, setPromoValidated] = useState<ValidatedPromo | null>(null)
  const [isGift, setIsGift] = useState(false)
  const [giftMessage, setGiftMessage] = useState("")
  const [giftShareText_, setGiftShareText_] = useState<string | null>(null)

  const networkMismatch = phone.length > 0 && !matchesSelectedNetwork(phone, network)
  const detected = detectNetwork(phone)

  // RETENTION FEATURE (draft/resume): persist the non-sensitive form
  // (network, number, amount) as the user types. The PIN is NEVER
  // saved. Cleared automatically on a successful purchase.
  useEffect(() => {
    if (!phone.trim() && !amount) return
    savePurchaseDraft({ serviceType: "airtime", networkOrBiller: network, phone: phone.trim(), amount })
  }, [network, phone, amount])

  useEffect(() => {
    setNetworkConfirmNeeded(null)
    setAckMismatch(false)
  }, [network, phone])

  // LIVE STATUS (audit finding: no live purchase status): poll until a
  // pending order resolves, updating the banner in place.
  const authHeader = useCallback(async () => {
    const supabase = createClient()
    const { data: { session } } = await supabase.auth.getSession()
    return { Authorization: `Bearer ${session?.access_token ?? ""}` }
  }, [])
  const { order: polledOrder, polling: statusPolling, timedOut: statusTimedOut } = useOrderStatusPolling(
    result?.isPending && result.orderId ? result.orderId : null,
    authHeader,
    (resolved) => {
      setResult((current) =>
        current && current.orderId === resolved.id
          ? {
              success: resolved.status === "success" || resolved.status === "refunded",
              isPending: false,
              orderId: resolved.id,
              message:
                resolved.status === "success"
                  ? "Purchase confirmed - your airtime has been delivered."
                  : resolved.status === "refunded"
                    ? "This purchase could not be completed and your wallet has been refunded."
                    : (resolved.failureReason ?? "The purchase failed."),
            }
          : current,
      )
    },
  )

  async function submitPurchase(confirmNetworkMismatch: boolean) {
    if (loading) return
    setLoading(true)
    setResult(null)
    try {
      const supabase = createClient()
      const { data: { session } } = await supabase.auth.getSession()
      if (!session?.access_token) throw new Error("Your session has expired. Sign in again to continue.")

      const res = await fetch("/api/vtu/airtime", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${session.access_token}` },
        body: JSON.stringify({
          network,
          phone: phone.trim(),
          amountKobo: Math.round(parseFloat(amount) * 100),
          transactionPin: pin,
          confirmNetworkMismatch,
          // RETENTION FEATURES — promo code (only when validated, the
          // server re-validates anyway) and gift message.
          promoCode: promoValidated ? promoValidated.code : undefined,
          giftMessage: isGift && giftMessage.trim() ? giftMessage.trim() : undefined,
        }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok && !data.requiresNetworkConfirmation) {
        throw new Error(data.message ?? data.error ?? "Airtime purchase could not be completed.")
      }

      if (data.requiresNetworkConfirmation) {
        setNetworkConfirmNeeded({ detected: data.detectedNetwork ?? null })
        return
      }

      setResult({
        success: Boolean(data.success),
        message: data.message ?? data.error ?? "The purchase could not be completed.",
        orderId: data.orderId,
        isPending: Boolean(data.isPending),
      })
      if (data.success) {
        // RETENTION FEATURE (gifting): capture the share text BEFORE the
        // form clears, so the success banner can offer "notify the
        // recipient" for a completed gift.
        if (isGift && phone.trim() && phone.trim() !== user?.phone) {
          setGiftShareText_(
            giftShareText({
              serviceLabel: `${network} airtime`,
              amountText: formatNaira(Math.round(parseFloat(amount) * 100)),
              senderName: user?.fullName,
              message: giftMessage,
            }),
          )
        } else {
          setGiftShareText_(null)
        }
        pushRecentPhone(phone.trim())
        recordQuickBuy({
          serviceType: "airtime",
          networkOrBiller: network,
          recipient: phone.trim(),
          amountKobo: Math.round(parseFloat(amount) * 100),
        })
        clearPurchaseDraft("airtime")
        setDraftBanner(null)
        setPhone("")
        setAmount("")
        setPin("")
        setIsGift(false)
        setGiftMessage("")
        setPromoValidated(null)
        setPromoCode("")
        setNetworkConfirmNeeded(null)
        setAckMismatch(false)
        void refreshBalance()
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Airtime purchase failed. Please try again."
      if (isNetworkFailure(err)) {
        // RETENTION FEATURE (purchase queue): the request never reached
        // the server, so save the intent for a one-tap retry instead of
        // losing it. Nothing was charged.
        queueFailedPurchase({
          serviceType: "airtime",
          networkOrBiller: network,
          recipient: phone.trim(),
          amountKobo: amountKobo ?? undefined,
          href: `/dashboard/services/airtime?network=${encodeURIComponent(network)}&phone=${encodeURIComponent(phone.trim())}&amount=${encodeURIComponent(amount)}`,
        })
        notifyPurchaseQueueChanged()
        setResult({ success: false, message: "Network problem. Your purchase details are saved below so you can retry when you're back online." })
      } else {
        setResult({ success: false, message: msg })
      }
    } finally {
      setLoading(false)
    }
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    setResult(null)

    if (parseFloat(amount) < 100) {
      setResult({ success: false, message: "Minimum airtime purchase is ₦100" })
      return
    }

    // If we already went through the mismatch confirmation for this
    // exact (network, phone), require the checkbox before showing review.
    if (networkConfirmNeeded && !ackMismatch) return
    setReviewOpen(true)
  }

  async function confirmPurchaseReview() {
    setReviewOpen(false)
    await submitPurchase(Boolean(networkConfirmNeeded))
  }

  return (
    <div className="container max-w-md py-8">
      <h1 className="mb-6 text-2xl font-heading font-bold text-secondary-text">Buy Airtime</h1>

      <PurchaseRetryBanner />

      {draftBanner && (
        <PurchaseDraftBanner
          draft={draftBanner}
          summary={[draftBanner.networkOrBiller, draftBanner.phone, draftBanner.amount ? `₦${draftBanner.amount}` : ""].filter(Boolean).join(" · ")}
          onApply={() => {
            if (draftBanner.networkOrBiller && (NETWORKS as string[]).includes(draftBanner.networkOrBiller)) {
              selectNetwork(draftBanner.networkOrBiller as NetworkName)
            }
            if (draftBanner.phone) setPhone(draftBanner.phone)
            if (draftBanner.amount) setAmount(draftBanner.amount)
            setDraftBanner(null)
          }}
          onDiscard={() => {
            clearPurchaseDraft("airtime")
            setDraftBanner(null)
          }}
        />
      )}

      {result && (
        <ResultBanner
          className="mb-4"
          variant={result.isPending ? "warning" : result.success ? "success" : "error"}
          title={
            result.isPending
              ? statusPolling
                ? "Processing your purchase…"
                : "Almost there"
              : result.success
                ? "Success"
                : "Purchase failed"
          }
          message={
            result.isPending
              ? statusTimedOut
                ? "This is taking longer than usual. Your order is safe - we'll keep resolving it in the background and it will appear in your history. No need to stay on this page."
                : "Your order was accepted and is being delivered. This page updates automatically - you don't need to refresh."
              : result.message
          }
          onDismiss={() => setResult(null)}
        />
      )}
      {result?.success && giftShareText_ && (
        <div className="mb-4 rounded-2xl border border-pink-200 bg-pink-50 p-4 dark:border-pink-900/60 dark:bg-pink-950/40">
          <p className="text-sm font-medium text-pink-900 dark:text-pink-100">🎁 Gift sent to {phone.trim() || "your recipient"}!</p>
          <p className="mt-1 text-xs text-pink-800 dark:text-pink-200">Let them know with a one-tap notification (WhatsApp, SMS or any app you choose).</p>
          <GiftShareButton shareText={giftShareText_} />
        </div>
      )}
      {result?.isPending && polledOrder?.status === "pending" && (
        <p className="mb-4 flex items-center gap-2 text-xs text-muted-foreground" aria-live="polite">
          <span className="inline-block h-3 w-3 animate-spin rounded-full border-2 border-border border-t-primary" aria-hidden="true" />
          Checking delivery status…
        </p>
      )}

      <form onSubmit={handleSubmit} className={`space-y-4 ${result && !result.success ? "zpx-shake" : ""}`}>
        <div>
          <label className="mb-1 block text-sm font-medium text-secondary-text">Network</label>
          {/* Phase 10 redesign: brand logo tiles (selected ring, focus ring,
              alt text) replace the old text-only grid. Same selection state,
              same localStorage persistence, same deep-link behavior. */}
          <NetworkPicker value={network} onChange={selectNetwork} ariaLabel="Select a network" />
        </div>

        <div>
          <div className="mb-1 flex items-center justify-between">
            <label className="text-sm font-medium text-secondary-text">Phone number</label>
            {user?.phone && phone !== user.phone && (
              <button
                type="button"
                onClick={() => setPhone(user.phone!)}
                className="text-xs font-medium text-primary underline"
              >
                Use my number
              </button>
            )}
          </div>
          <input
            required
            type="tel"
            value={phone}
            onChange={(e) => setPhone(normalizeNgPhone(e.target.value))}
            onPaste={(e) => {
              e.preventDefault()
              const text = e.clipboardData.getData("text")
              setPhone(normalizeNgPhone(text))
            }}
            placeholder="08012345678"
            className={`w-full rounded-md border px-3 py-2 text-sm ${
              networkMismatch ? "border-destructive" : "border-border"
            }`}
          />
          {user?.phone && phone === user.phone && (
            <p className="mt-1 text-xs text-muted-foreground">Buying for yourself. Edit the number above to buy for someone else.</p>
          )}
          <RecentPhoneChips onSelect={setPhone} />
          {networkMismatch ? (
            <p className="mt-1 text-xs text-destructive">
              This looks like a {detected} number, but you selected {network}. Double-check before you pay.
            </p>
          ) : (
            phone.length >= 4 && (
              <p className="mt-1 text-xs text-muted-foreground">
                {detected ? `Detected network: ${detected}` : "Network not recognized from this prefix. You can still proceed"}
              </p>
            )
          )}
          {/* RETENTION FEATURE (gifting): attach a note when buying for someone else. */}
          {phone.trim() && phone.trim() !== user?.phone && (
            <div className="mt-3">
              <GiftMessageField
                isGift={isGift}
                onIsGiftChange={setIsGift}
                message={giftMessage}
                onMessageChange={setGiftMessage}
                disabled={loading}
              />
            </div>
          )}
        </div>

        <div>
          <label className="mb-1 block text-sm font-medium text-secondary-text">Amount (₦)</label>
          <input
            required
            type="number"
            min={100}
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            className="w-full rounded-md border border-border px-3 py-2 text-sm"
          />
          <p className="mt-1 text-xs text-muted-foreground">Minimum airtime purchase is ₦100.</p>
          <AmountChips className="mt-3" value={amount} onSelect={(n) => setAmount(String(n))} />
        </div>

        {/* RETENTION FEATURE: admin promo/coupon codes. The saving is
            validated and re-validated server-side; nothing here is
            trusted for money math. */}
        <PromoCodeField
          serviceType="airtime"
          amountKobo={amountKobo}
          code={promoCode}
          onCodeChange={setPromoCode}
          onValidated={setPromoValidated}
          disabled={loading}
        />

        <div>
          <label className="mb-2 block text-sm font-medium text-secondary-text">Transaction PIN</label>
          <PinKeypad value={pin} onChange={setPin} disabled={loading} />
        </div>

        {networkConfirmNeeded && (
          <div className="rounded-md border border-destructive bg-destructive/10 p-3">
            <p className="text-sm font-medium text-destructive">
              This number looks like it's on {networkConfirmNeeded.detected ?? "a different network"}, not {network}.
              Airtime sent to the wrong network cannot be refunded.
            </p>
            <label className="mt-2 flex items-start gap-2 text-sm text-secondary-text">
              <input
                type="checkbox"
                checked={ackMismatch}
                onChange={(e) => setAckMismatch(e.target.checked)}
                className="mt-0.5"
              />
              I've checked the number and want to buy {network} airtime for it anyway.
            </label>
          </div>
        )}

        <div className="zpx-sticky-pay pt-2">
        <p className="mb-2 text-center text-xs text-muted-foreground">
          You pay <span className="font-semibold text-secondary-text dark:text-foreground">{amount && parseFloat(amount) >= 50 ? `₦${parseFloat(amount).toLocaleString("en-NG")}` : "N/A"}</span>
          {!balanceLoading && (
            <span className="ml-1">· Balance <span className={balanceTooLow ? "font-semibold text-destructive" : "font-semibold"}>{formatNaira(balanceKobo)}</span></span>
          )}
        </p>
        {balanceTooLow && (
          <p className="mb-2 text-center text-xs text-amber-800 dark:text-amber-200">
            Short by {formatNaira((amountKobo ?? 0) - balanceKobo)} -{" "}
            <Link href="/wallet" className="font-semibold text-primary underline underline-offset-2">fund your wallet</Link>
          </p>
        )}
        <button
          type="submit"
          disabled={loading || (!!networkConfirmNeeded && !ackMismatch) || phone.length < 11 || !amount || parseFloat(amount) < 50 || pin.length !== 4}
          className="w-full rounded-md bg-primary py-2.5 text-sm font-medium text-primary-foreground disabled:opacity-50"
        >
          {loading ? (
            // Optimistic processing state: show the amount + recipient
            // so the user knows exactly what's in flight. Much better
            // than a generic "Processing..." that could mean anything.
            <span className="flex items-center justify-center gap-2">
              <svg className="h-3.5 w-3.5 animate-spin" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                <circle cx="12" cy="12" r="10" stroke="currentColor" strokeOpacity="0.25" strokeWidth="3" />
                <path d="M22 12a10 10 0 0 1-10 10" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
              </svg>
              Sending ₦{parseFloat(amount).toLocaleString("en-NG")} to {phone.slice(-4).padStart(phone.length, "•")}
            </span>
          ) : networkConfirmNeeded ? "Confirm and buy anyway" : "Buy airtime"}
        </button>
        </div>
      </form>
      <PurchaseReviewDialog
        open={reviewOpen}
        title="Review airtime purchase"
        description="Confirm the network, phone number, and amount before continuing."
        rows={[
          { label: "Network", value: network },
          { label: "Phone number", value: phone.trim() },
          { label: "Amount", value: amount.trim() ? formatNaira(Math.round(Number(amount) * 100)) : "Not provided" },
          // RETENTION FEATURES: promo + gift rows appear only when set.
          ...(promoValidated
            ? [{ label: `Promo ${promoValidated.code}`, value: `${promoValidated.discountLabel}, you save ${formatNaira(promoValidated.discountKobo)}` }]
            : []),
          ...(isGift && giftMessage.trim() ? [{ label: "Gift message", value: giftMessage.trim() }] : []),
        ]}
        confirmLabel="Continue to purchase"
        loading={loading}
        onConfirm={confirmPurchaseReview}
        onCancel={() => setReviewOpen(false)}
      />
    </div>
  )
}
