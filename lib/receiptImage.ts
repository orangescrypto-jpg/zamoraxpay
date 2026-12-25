// lib/receiptImage.ts
// RETENTION FEATURE — shareable receipt images. Renders an on-brand
// receipt card on a <canvas> and either hands the PNG to the Web Share
// API (WhatsApp etc. receive a real image, not text) or downloads it.
// No logo asset needed: the wordmark is drawn as text, so this adds no
// bundle weight and no CORS complexity. Removing this file and the
// "Share image" buttons that call it removes the feature.

export interface ReceiptImageData {
  service: string
  reference: string
  amount: string
  status: string
  date: string
  recipient?: string
  giftMessage?: string | null
}

const BRAND = {
  navy: "#0F1E4D",
  orange: "#CC4B00",
  ink: "#0F172A",
  muted: "#64748B",
  hairline: "#E2E8F0",
  surface: "#F8FAFC",
  white: "#FFFFFF",
}

function statusTone(status: string) {
  const s = (status || "").toLowerCase()
  if (s === "success" || s === "completed") return { bg: "#DCFCE7", fg: "#166534" }
  if (s === "failed" || s === "reversed" || s === "refunded") return { bg: "#FEE2E2", fg: "#991B1B" }
  return { bg: "#FEF3C7", fg: "#92400E" }
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath()
  ctx.moveTo(x + r, y)
  ctx.arcTo(x + w, y, x + w, y + h, r)
  ctx.arcTo(x + w, y + h, x, y + h, r)
  ctx.arcTo(x, y + h, x, y, r)
  ctx.arcTo(x, y, x + w, y, r)
  ctx.closePath()
}

function wrapText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number, maxLines = 3): string[] {
  const words = text.split(/\s+/)
  const lines: string[] = []
  let current = ""
  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word
    if (ctx.measureText(candidate).width <= maxWidth || !current) {
      current = candidate
    } else {
      lines.push(current)
      current = word
      if (lines.length === maxLines) break
    }
  }
  if (lines.length < maxLines && current) lines.push(current)
  if (lines.length === maxLines) {
    const last = lines[maxLines - 1]
    if (ctx.measureText(last).width > maxWidth) lines[maxLines - 1] = `${last.slice(0, Math.max(0, last.length - 1))}…`
  }
  return lines
}

/** Renders the receipt card and resolves with a PNG Blob. */
export async function renderReceiptImageBlob(props: ReceiptImageData): Promise<Blob> {
  const W = 720
  const H = props.giftMessage ? 980 : 900
  const scale = 2 // crisp on phone screens
  const canvas = document.createElement("canvas")
  canvas.width = W * scale
  canvas.height = H * scale
  const ctx = canvas.getContext("2d")
  if (!ctx) throw new Error("Canvas not supported on this device.")
  ctx.scale(scale, scale)

  const FONT = `-apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, Arial, sans-serif`
  const M = 32
  const inner = W - M * 2

  // Background
  ctx.fillStyle = BRAND.surface
  ctx.fillRect(0, 0, W, H)

  // Header band
  ctx.fillStyle = BRAND.navy
  roundRect(ctx, M, M, inner, 96, 18)
  ctx.fill()
  ctx.fillStyle = BRAND.orange
  roundRect(ctx, M, M, inner, 96, 18)
  ctx.save()
  ctx.beginPath()
  ctx.rect(M, M + 60, inner, 36)
  ctx.clip()
  ctx.fill()
  ctx.restore()
  // Re-draw navy over everything except the bottom strip accent
  ctx.fillStyle = BRAND.navy
  roundRect(ctx, M, M, inner, 96, 18)
  ctx.fill()
  ctx.fillStyle = BRAND.orange
  ctx.fillRect(M, M + 92, inner, 4)

  ctx.fillStyle = BRAND.white
  ctx.font = `700 26px ${FONT}`
  ctx.fillText("Zamorax", M + 24, M + 42)
  const zamoraxW = ctx.measureText("Zamorax").width
  ctx.fillStyle = BRAND.orange
  ctx.fillText("Pay", M + 24 + zamoraxW, M + 42)
  ctx.fillStyle = "rgba(255,255,255,0.65)"
  ctx.font = `600 11px ${FONT}`
  ctx.fillText("TRANSACTION RECEIPT", M + 24, M + 66)
  ctx.textAlign = "right"
  ctx.fillStyle = "rgba(255,255,255,0.65)"
  ctx.font = `600 11px ${FONT}`
  ctx.fillText("ISSUED", M + inner - 24, M + 42)
  ctx.fillStyle = BRAND.white
  ctx.font = `600 13px ${FONT}`
  ctx.fillText(props.date.slice(0, 24), M + inner - 24, M + 62)
  ctx.textAlign = "left"

  // Amount hero
  let y = M + 96 + 24
  ctx.fillStyle = BRAND.navy
  roundRect(ctx, M, y, inner, 128, 16)
  ctx.fill()
  ctx.strokeStyle = "rgba(204,75,0,0.25)"
  ctx.beginPath()
  ctx.arc(M + inner - 40, y + 30, 44, 0, Math.PI * 2)
  ctx.stroke()
  ctx.fillStyle = "rgba(255,255,255,0.65)"
  ctx.font = `600 11px ${FONT}`
  ctx.fillText("AMOUNT PAID", M + 24, y + 30)
  ctx.fillStyle = BRAND.orange
  ctx.font = `700 40px ${FONT}`
  ctx.fillText(props.amount, M + 24, y + 74)
  const tone = statusTone(props.status)
  ctx.fillStyle = tone.bg
  roundRect(ctx, M + 24, y + 90, ctx.measureText(props.status).width + 60, 26, 13)
  ctx.fill()
  ctx.fillStyle = tone.fg
  ctx.font = `600 12px ${FONT}`
  ctx.fillText(props.status, M + 24 + 24, y + 108)
  ctx.fillStyle = tone.fg
  ctx.beginPath()
  ctx.arc(M + 24 + 14, y + 103, 4, 0, Math.PI * 2)
  ctx.fill()
  y += 128 + 20

  // Detail rows card
  const rows: Array<[string, string, boolean?]> = [
    ["Service", props.service],
    ...(props.recipient ? ([["Recipient", props.recipient]] as Array<[string, string]>) : []),
    ["Reference", props.reference, true],
    ["Date", props.date],
  ]
  const rowH = 52
  const cardH = rows.length * rowH + 12
  ctx.fillStyle = BRAND.white
  roundRect(ctx, M, y, inner, cardH, 16)
  ctx.fill()
  ctx.strokeStyle = BRAND.hairline
  ctx.stroke()
  rows.forEach(([label, value, mono], i) => {
    const ry = y + 12 + i * rowH
    if (i > 0) {
      ctx.strokeStyle = BRAND.hairline
      ctx.beginPath()
      ctx.moveTo(M + 20, ry)
      ctx.lineTo(M + inner - 20, ry)
      ctx.stroke()
    }
    ctx.fillStyle = BRAND.muted
    ctx.font = `500 14px ${FONT}`
    ctx.fillText(label, M + 24, ry + 32)
    ctx.textAlign = "right"
    ctx.fillStyle = BRAND.ink
    ctx.font = mono ? `500 12px ui-monospace, Menlo, monospace` : `600 14px ${FONT}`
    const valueText = value.length > 34 ? `${value.slice(0, 33)}…` : value
    ctx.fillText(valueText, M + inner - 24, ry + 32)
    ctx.textAlign = "left"
  })
  y += cardH + 20

  // Gift message (optional)
  if (props.giftMessage) {
    ctx.font = `600 15px ${FONT}`
    const lines = wrapText(ctx, props.giftMessage, inner - 48, 3)
    const giftH = 34 + lines.length * 22 + 34
    ctx.fillStyle = "#FDF2F8"
    roundRect(ctx, M, y, inner, giftH, 16)
    ctx.fill()
    ctx.strokeStyle = "#FBCFE8"
    ctx.stroke()
    ctx.fillStyle = "#BE185D"
    ctx.font = `600 13px ${FONT}`
    ctx.fillText("🎁 Gift message", M + 24, y + 26)
    ctx.fillStyle = "#9D174D"
    ctx.font = `400 14px ${FONT}`
    lines.forEach((line, i) => ctx.fillText(line, M + 24, y + 50 + i * 22))
    y += giftH + 20
  }

  // Footer
  ctx.fillStyle = BRAND.ink
  ctx.font = `600 13px ${FONT}`
  ctx.textAlign = "center"
  ctx.fillText("Thank you for using ZamoraxPay", W / 2, y + 14)
  ctx.fillStyle = BRAND.muted
  ctx.font = `400 11px ${FONT}`
  ctx.fillText("Electronically generated - valid without signature.", W / 2, y + 36)
  ctx.fillStyle = BRAND.orange
  ctx.fillText("zamoraxpay.com.ng", W / 2, y + 56)
  ctx.textAlign = "left"

  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob)
      else reject(new Error("Could not render the receipt image."))
    }, "image/png")
  })
}

/**
 * Shares the receipt as a real PNG image via the Web Share API (so
 * WhatsApp/SMS get an actual picture), falling back to a normal file
 * download when sharing files isn't supported on this device.
 */
export async function shareOrDownloadReceiptImage(props: ReceiptImageData): Promise<"shared" | "downloaded"> {
  const blob = await renderReceiptImageBlob(props)
  const fileName = `zamoraxpay-receipt-${props.reference.slice(0, 18)}.png`

  // navigator.canShare({ files }) is the capability check for image sharing.
  const file = new File([blob], fileName, { type: "image/png" })
  if (navigator.canShare?.({ files: [file] })) {
    await navigator.share({
      files: [file],
      title: "ZamoraxPay receipt",
      text: `${props.service} — ${props.amount} (${props.status})`,
    })
    return "shared"
  }

  const url = URL.createObjectURL(blob)
  const a = document.createElement("a")
  a.href = url
  a.download = fileName
  document.body.appendChild(a)
  a.click()
  a.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 1500)
  return "downloaded"
}
