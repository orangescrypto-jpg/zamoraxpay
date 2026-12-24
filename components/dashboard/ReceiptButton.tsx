// components/dashboard/ReceiptButton.tsx
"use client"

import { useState } from "react"
import { Check, Copy, Download, Share2 } from "lucide-react"
import { useToast } from "@/components/shared/ToastProvider"

interface ReceiptButtonProps {
  service: string
  reference: string
  amount: string
  status: string
  date: string
  recipient?: string
}

// Brand tokens - kept in sync with app/globals.css so the printed
// receipt matches what users see on the site, even though the print
// iframe can't read Tailwind/CSS variables from the parent document.
const BRAND = {
  orange: "#CC4B00",
  orangeSoft: "rgba(255, 107, 0, 0.10)",
  navy: "#0F172A",
  navySoft: "#1E293B",
  ink: "#0F172A",
  muted: "#64748B",
  hairline: "#E2E8F0",
  surface: "#F8FAFC",
  white: "#FFFFFF",
}

// Logo embedded as a data URI - the print iframe is a standalone HTML
// document with no access to the app's /public assets, so the image
// must be inlined rather than referenced by URL.
const LOGO_DATA_URI = "data:image/png;base64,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"

function statusTone(status: string) {
  const s = (status || "").toLowerCase()
  if (s === "success" || s === "completed" || s === "approved") {
    return { bg: "#DCFCE7", fg: "#166534", dot: "#16A34A" }
  }
  if (s === "failed" || s === "rejected" || s === "cancelled") {
    return { bg: "#FEE2E2", fg: "#991B1B", dot: "#DC2626" }
  }
  if (s === "refunded" || s === "partial") {
    return { bg: "#FEF3C7", fg: "#92400E", dot: "#D97706" }
  }
  return { bg: "#E0E7FF", fg: "#3730A3", dot: "#4F46BF" } // pending / unknown
}

function escapeHtml(s: string): string {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
}

// Masks a Nigerian phone number for display on receipts, e.g.
// "08012345678" -> "080****5678". Keeps the network prefix and last
// 4 digits visible (enough for the user to recognize it was theirs)
// while hiding the middle of the number. Non-phone recipients (an
// email, a username) are passed through unchanged.
function maskRecipient(recipient: string): string {
  const digits = recipient.replace(/\s|-/g, "")
  if (!/^\+?\d{10,15}$/.test(digits)) return recipient

  const prefixLen = digits.startsWith("+") ? 4 : 3
  const prefix = digits.slice(0, prefixLen)
  const last4 = digits.slice(-4)
  const maskedLen = digits.length - prefixLen - 4
  if (maskedLen <= 0) return recipient

  return `${prefix}${"*".repeat(maskedLen)}${last4}`
}

function receiptText(props: ReceiptButtonProps) {
  const recipient = props.recipient ? maskRecipient(props.recipient) : null
  return [
    "ZAMORAXPAY",
    "TRANSACTION RECEIPT",
    "",
    `Service: ${props.service}`,
    recipient ? `Recipient: ${recipient}` : null,
    `Amount: ${props.amount}`,
    `Status: ${props.status}`,
    `Transaction ID: ${props.reference}`,
    `Date: ${props.date}`,
    "",
    "Thank you for using ZamoraxPay.",
    "This receipt was electronically generated and is valid without signature.",
    "Need help? Visit zamoraxpay.com.ng/contact",
  ].filter(Boolean).join("\n")
}

/**
 * Build a printable, on-brand HTML receipt in a hidden iframe, then
 * trigger a print dialog. The user can save the printed page as PDF
 * from the browser's print dialog (this is the "Save as PDF" flow
 * shown in the Android Print Spooler). No external PDF library needed
 * - this works offline and stays tiny.
 *
 * Uses an isolated iframe so the print stylesheet doesn't conflict
 * with the main app's Tailwind CSS. The HTML below is self-contained:
 * it inlines the brand palette, the "Z" logo tile, and the layout, so
 * the printed PDF looks the same regardless of the user's theme
 * (light/dark) or any CSS overrides.
 */
function printReceiptAsPdf(props: ReceiptButtonProps) {
  const tone = statusTone(props.status)
  // Page setup: A5 is receipt-sized and prints cleanly on both A4
  // and Letter paper. Generous margins so nothing clips.
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>ZamoraxPay Receipt - ${escapeHtml(props.reference)}</title>
<style>
  @page { size: A5; margin: 14mm; }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, Arial, sans-serif;
    color: ${BRAND.ink};
    background: ${BRAND.white};
    padding: 28px 28px 24px;
    -webkit-print-color-adjust: exact;
    print-color-adjust: exact;
  }
  .sheet {
    max-width: 540px;
    margin: 0 auto;
  }

  /* ── Header ─────────────────────────────────────────────── */
  .header {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 16px;
    padding-bottom: 18px;
    border-bottom: 2px solid ${BRAND.orange};
  }
  .brand { display: flex; align-items: center; gap: 10px; }
  .brand-tile {
    width: 34px; height: 34px;
    display: inline-flex; align-items: center; justify-content: center;
    border-radius: 8px;
    overflow: hidden;
  }
  .brand-tile img {
    width: 100%; height: 100%;
    object-fit: contain;
    display: block;
  }
  .brand-name {
    font-size: 18px;
    font-weight: 700;
    letter-spacing: -0.02em;
    line-height: 1.1;
  }
  .brand-name .ink { color: ${BRAND.ink}; }
  .brand-name .orange { color: ${BRAND.orange}; }
  .brand-sub {
    font-size: 10px;
    letter-spacing: 0.18em;
    text-transform: uppercase;
    color: ${BRAND.muted};
    font-weight: 600;
    margin-top: 2px;
  }
  .header-right {
    text-align: right;
    font-size: 10px;
    letter-spacing: 0.16em;
    text-transform: uppercase;
    color: ${BRAND.muted};
    font-weight: 600;
  }
  .header-right .ref {
    font-size: 12px;
    color: ${BRAND.ink};
    letter-spacing: 0;
    text-transform: none;
    margin-top: 4px;
    font-weight: 600;
    white-space: nowrap;
  }

  /* ── Hero amount block ──────────────────────────────────── */
  .hero {
    background: ${BRAND.navy};
    color: ${BRAND.white};
    border-radius: 14px;
    padding: 22px 24px;
    margin: 22px 0 18px;
    position: relative;
    overflow: hidden;
  }
  .hero::before {
    content: "";
    position: absolute;
    right: -28px; top: -28px;
    width: 110px; height: 110px;
    border-radius: 999px;
    background: ${BRAND.orange};
    opacity: 0.20;
    pointer-events: none;
  }
  .hero::after {
    content: "";
    position: absolute;
    right: 36px; bottom: -54px;
    width: 90px; height: 90px;
    border-radius: 999px;
    border: 2px solid ${BRAND.orange};
    opacity: 0.10;
    pointer-events: none;
  }
  .hero > * { position: relative; z-index: 1; }
  .hero .label {
    font-size: 10px;
    letter-spacing: 0.18em;
    text-transform: uppercase;
    color: rgba(255,255,255,0.65);
    font-weight: 600;
  }
  .hero .amount {
    font-size: 30px;
    font-weight: 700;
    letter-spacing: -0.02em;
    color: ${BRAND.orange};
    margin-top: 6px;
    line-height: 1.1;
  }
  .hero .status-row {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-top: 14px;
  }
  .status-badge {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 5px 11px;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 600;
    text-transform: capitalize;
    background: ${tone.bg};
    color: ${tone.fg};
  }
  .status-badge .dot {
    width: 6px; height: 6px; border-radius: 999px;
    background: ${tone.dot};
  }

  /* ── Details rows ───────────────────────────────────────── */
  .details {
    border: 1px solid ${BRAND.hairline};
    border-radius: 12px;
    overflow: hidden;
  }
  .row {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 16px;
    padding: 12px 16px;
    border-bottom: 1px solid ${BRAND.hairline};
    font-size: 13px;
  }
  .row:last-child { border-bottom: 0; }
  .row .label {
    color: ${BRAND.muted};
    font-weight: 500;
    flex-shrink: 0;
  }
  .row .value {
    color: ${BRAND.ink};
    font-weight: 600;
    text-align: right;
    word-break: break-word;
  }
  .row .value.mono {
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 11px;
    font-weight: 500;
    word-break: break-all;
    max-width: 60%;
  }

  /* ── Footer ─────────────────────────────────────────────── */
  .footer {
    margin-top: 26px;
    padding-top: 16px;
    border-top: 1px solid ${BRAND.hairline};
    text-align: center;
    font-size: 11px;
    line-height: 1.55;
    color: ${BRAND.muted};
  }
  .footer .thanks {
    color: ${BRAND.ink};
    font-weight: 600;
    font-size: 12px;
    margin-bottom: 4px;
  }
  .footer a, .footer .link {
    color: ${BRAND.orange};
    text-decoration: none;
    font-weight: 600;
  }
  .footer .signature {
    margin-top: 8px;
    font-style: italic;
    color: ${BRAND.muted};
  }

  /* ── Print tweaks ───────────────────────────────────────── */
  @media print {
    body { padding: 0; }
    .sheet { max-width: none; }
    .hero { break-inside: avoid; }
    .details { break-inside: avoid; }
  }
</style>
</head>
<body>
  <div class="sheet">

    <div class="header">
      <div class="brand">
        <span class="brand-tile"><img src="${LOGO_DATA_URI}" alt="ZamoraxPay" /></span>
        <div>
          <div class="brand-name"><span class="ink">Zamorax</span><span class="orange">Pay</span></div>
          <div class="brand-sub">Transaction Receipt</div>
        </div>
      </div>
      <div class="header-right">
        Issued
        <div class="ref">${escapeHtml(props.date)}</div>
      </div>
    </div>

    <div class="hero">
      <div class="label">Amount</div>
      <div class="amount">${escapeHtml(props.amount)}</div>
      <div class="status-row">
        <span class="status-badge"><span class="dot"></span>${escapeHtml(props.status)}</span>
      </div>
    </div>

    <div class="details">
      <div class="row">
        <span class="label">Service</span>
        <span class="value">${escapeHtml(props.service)}</span>
      </div>
      ${props.recipient ? `<div class="row"><span class="label">Recipient</span><span class="value">${escapeHtml(maskRecipient(props.recipient))}</span></div>` : ""}
      <div class="row">
        <span class="label">Transaction ID</span>
        <span class="value mono">${escapeHtml(props.reference)}</span>
      </div>
      <div class="row">
        <span class="label">Date</span>
        <span class="value">${escapeHtml(props.date)}</span>
      </div>
    </div>

    <div class="footer">
      <div class="thanks">Thank you for using ZamoraxPay.</div>
      This receipt was electronically generated and is valid without signature.<br />
      Need help? Visit <span class="link">zamoraxpay.com.ng/contact</span>
      <div class="signature">- The ZamoraxPay Team</div>
    </div>

  </div>

  <script>
    // Give the iframe a tick to lay out, then trigger the print
    // dialog. Safari sometimes needs an explicit focus() first.
    window.onload = function() {
      try { window.focus(); } catch (e) {}
      setTimeout(function() { window.print(); }, 80);
    };
  </script>
</body>
</html>`

  // Create a hidden iframe so we can print without polluting the main
  // document's CSS. This is the same trick receipt-printing libraries
  // (react-to-print, etc.) use, without the dependency.
  const iframe = document.createElement("iframe")
  iframe.style.position = "fixed"
  iframe.style.right = "0"
  iframe.style.bottom = "0"
  iframe.style.width = "0"
  iframe.style.height = "0"
  iframe.style.border = "0"
  iframe.setAttribute("aria-hidden", "true")
  iframe.setAttribute("tabindex", "-1")
  document.body.appendChild(iframe)
  const doc = iframe.contentWindow?.document
  if (!doc) {
    iframe.remove()
    return
  }
  doc.open()
  doc.write(html)
  doc.close()
  // Cleanup after the print dialog closes (or is cancelled). Two
  // seconds is enough for the dialog to fully take over the viewport
  // in every browser we support.
  setTimeout(() => {
    try {
      iframe.remove()
    } catch {}
  }, 2000)
}

export function ReceiptButton(props: ReceiptButtonProps) {
  const [copied, setCopied] = useState(false)
  const toast = useToast()

  const copy = async () => {
    try {
      await navigator.clipboard?.writeText(receiptText(props))
      setCopied(true)
      toast("Receipt copied to clipboard", "success")
      window.setTimeout(() => setCopied(false), 1400)
    } catch {}
  }

  // "Receipt" opens a styled, on-brand print preview. The user can
  // then pick "Save as PDF" in the system print dialog to download a
  // real PDF file. This works on every platform (Android, iOS,
  // desktop) with no extra dependencies.
  const download = () => {
    printReceiptAsPdf(props)
    toast("Opening print dialog - choose \"Save as PDF\" to download", "info")
  }

  const share = async () => {
    const text = receiptText(props)
    if (navigator.share) {
      try {
        await navigator.share({ title: "ZamoraxPay receipt", text })
        return
      } catch {
        // The user cancelled the native share sheet; keep the interaction quiet.
      }
    }
    download()
  }

  return (
    <div className="mt-1.5 flex items-center justify-end gap-1">
      <button
        type="button"
        onClick={copy}
        className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-[10px] font-medium text-muted-foreground transition hover:bg-muted hover:text-primary"
        aria-label={`Copy receipt for ${props.reference}`}
      >
        {copied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
        {copied ? "Copied" : "Copy"}
      </button>
      <button
        type="button"
        onClick={download}
        className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-[10px] font-medium text-muted-foreground transition hover:bg-muted hover:text-primary"
        aria-label={`Download receipt as PDF for ${props.reference}`}
        title="Save as PDF"
      >
        <Download className="h-3 w-3" />
        Receipt
      </button>
      <button
        type="button"
        onClick={share}
        className="inline-flex items-center rounded-md p-1 text-muted-foreground transition hover:bg-muted hover:text-primary"
        aria-label={`Share receipt for ${props.reference}`}
      >
        <Share2 className="h-3 w-3" />
      </button>
    </div>
  )
}
