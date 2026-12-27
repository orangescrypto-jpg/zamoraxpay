// lib/giftTypes.ts
// Client-safe gift type definitions shared by the gift pages and the
// server-side gift service. Deliberately free of any server imports so
// client components can import it without bundling D1/service code.

export type GiftType = "airtime" | "data" | "wallet_fund" | "cable" | "electricity" | "exam_pin"

export const GIFT_TYPES: GiftType[] = ["airtime", "data", "wallet_fund", "cable", "electricity", "exam_pin"]

export const GIFT_TYPE_LABELS: Record<GiftType, string> = {
  airtime: "Airtime",
  data: "Data",
  wallet_fund: "Wallet Fund",
  cable: "Cable TV",
  electricity: "Electricity",
  exam_pin: "Exam PIN",
}

export const GIFT_STATUS_LABELS: Record<string, string> = {
  pending_payment: "Processing",
  active: "Active",
  redeeming: "Redeeming",
  redeemed: "Redeemed",
  expired: "Expired",
  cancelled: "Cancelled",
}
