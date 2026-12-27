// src/types/index.ts
// Shared TypeScript types for ZamoraxPay.

export interface User {
  id: string
  phone: string | null
  email: string | null
  fullName: string | null
  emailConfirmed: boolean
  hasTransactionPin: boolean
  tier: "retail" | "reseller"
  status: "active" | "suspended" | "frozen"
  referralCode: string | null
  createdAt: string
  /** Null if this account has no admin_users row (i.e. an ordinary customer). */
  adminRole: "moderator" | "admin" | "super_admin" | null
}

export interface RegisterData {
  email: string
  phone: string
  password: string
  fullName: string
  referredByCode?: string
  /** Coarse, non-identifying device signal — see app/(auth)/signup/page.tsx. */
  deviceHash?: string
  /** Cloudflare Turnstile token from the signup form — see lib/turnstile.ts. */
  turnstileToken?: string
}

export interface Wallet {
  userId: string
  balanceKobo: number
  cashbackKobo: number
  lowBalanceAlertThresholdKobo: number
}

export type WalletTransactionType =
  | "funding"
  | "purchase"
  | "refund"
  | "cashback"
  | "referral_bonus"
  | "reseller_upgrade"
  | "admin_adjustment"
  | "signup_bonus"
  | "weekend_bonus"
  | "daily_streak"
  | "deposit_bonus"
  | "spin_reward"
  | "korapay_charge"
  // Ambassador Program: commission/tier bonuses are EARNINGS credits;
  // 'ambassador_payout' is the debit raised when one is requested.
  | "ambassador_commission"
  | "ambassador_tier_bonus"
  | "ambassador_payout"
  // Airtime-to-Cash: conversions credit this type (its own withdrawable
  // pool, never part of the funded-deposit pool); the same type in the
  // debit direction marks an A2C withdrawal hold (ZPA2CWD-) or a
  // transfer to the main wallet (ZPA2CXFER-). See withdrawals.ts.
  | "a2c_credit"
  // Rewards withdrawals: the debit direction is a rewards withdrawal
  // hold (ZPRWWD-); the credit direction is only ever a rejected
  // withdrawal's refund riding its own pool type. See withdrawals.ts.
  | "rewards_withdrawal"
  // RETENTION FEATURE — Savings Vault: 'savings_lock' is the debit when
  // money moves main wallet → vault; 'savings_unlock' is the credit when
  // it comes back (spend-only, deliberately NOT in
  // REWARDS_POOL_CREDIT_TYPES - see src/services/savingsVault.ts).
  | "savings_lock"
  | "savings_unlock"
  // WALLET-TO-WALLET TRANSFERS (see src/services/walletTransfer.ts). Two
  // distinct types (not one + a direction field) so the funded-pool sum in
  // withdrawals.ts can unambiguously exclude 'wallet_transfer_in' credits the
  // same way ambassador/a2c/rewards debits are excluded: received transfer
  // money is spend-only, never withdrawable. 'wallet_transfer_out' is an
  // ordinary funded-pool debit - only funded money can be sent.
  | "wallet_transfer_out"
  | "wallet_transfer_in"
  // GIFT SERVICES (see src/services/gifts.ts). 'gift_create' is the creator's
  // upfront debit (an ordinary funded-pool debit). 'gift_refund' credits the
  // creator back on cancel/expiry and 'gift_redeem' credits a wallet-fund
  // gift to the redeemer - both are SPEND-ONLY: neither is a 'funding'
  // credit, so cancelling or receiving gifts can never mint withdrawable
  // balance (anti-laundering, documented in withdrawals.ts).
  | "gift_create"
  | "gift_refund"
  | "gift_redeem"

export interface WalletTransaction {
  id: string
  userId: string
  type: WalletTransactionType
  direction: "credit" | "debit"
  amountKobo: number
  balanceAfterKobo: number
  reference: string
  providerReference: string | null
  status: "pending" | "completed" | "failed" | "reversed"
  createdAt: string
}

export type VtuServiceType =
  | "airtime"
  | "data"
  | "cable"
  | "electricity"
  | "exam_pin" // WAEC/NECO/NABTEB-style exam checker/registration PINs
  | "epin" // network recharge-card PINs (MTN/Glo/Airtel/9mobile) — distinct product from exam_pin
  | "betting"
  | "international_topup" // cross-border airtime/data top-up (country + operator + FX, not network_or_biller/recipient/plan_code — see international_topup_orders)
  | "bulk_sms" // Bulk SMS via mySubwallet (own table bulk_sms_orders, own flow - see bulkSmsService.ts)
  | "esim" // eSIM data bundles via mySubwallet (own tables esim_orders/esim_catalog_cache - see esimService.ts)
  | "airtime_to_cash" // Airtime-to-Cash conversion via mySubwallet (own table a2c_transfers - see airtimeToCashService.ts)

export interface VtuOrder {
  id: string
  userId: string
  serviceType: VtuServiceType
  networkOrBiller: string
  recipient: string
  planCode: string | null
  amountKobo: number
  providerUsed: string | null
  status: "pending" | "success" | "failed" | "refunded"
  createdAt: string
}

export interface Beneficiary {
  id: string
  userId: string
  serviceType: VtuServiceType
  networkOrBiller: string
  recipient: string
  nickname: string | null
}

export interface FeatureFlag {
  key: string
  label: string
  description: string | null
  isEnabled: boolean
}

export type VtuProviderKey =
  | "cheapdatahub"
  | "pairgate"
  | "vtpass"
  | "vtung"
  | "vtugate"
  | "connectbridge"
  | "clubkonnect"
  | "inlomax"
  | "nomba"
  | "mysubwallet"
export type PaymentProviderKey = "korapay" | "paystack" | "nomba"

export interface VtuProviderConfig {
  providerKey: VtuProviderKey
  label: string
  isEnabled: boolean
  priority: number
  supportsServices: VtuServiceType[]
  lastHealthStatus: "healthy" | "degraded" | "down" | "unknown" | null
}

export interface PaymentProviderConfig {
  providerKey: PaymentProviderKey
  label: string
  isEnabled: boolean
  priority: number
}

export interface Banner {
  id: string
  // 'footer_standalone' is a single always-visible banner slot below
  // the existing footer carousel, rendered at the image's own natural
  // dimensions (no cropping, no fixed height) — unlike 'header_slider'
  // and 'footer', which both share the cropped carousel styling.
  placement: "header_slider" | "footer" | "footer_standalone"
  title: string | null
  imageUrl: string
  linkUrl: string | null
  sortOrder: number
  isActive: boolean
}

export interface SitePage {
  slug: string
  title: string
  contentMarkdown: string
  metaDescription: string | null
}

export interface ServicePageFaq {
  question: string
  answer: string
}

export interface ServicePagePricingRow {
  label: string
  value: string
}

export interface ServicePage {
  slug: string
  title: string
  tagline: string | null
  contentMarkdown: string
  networks: string[]
  pricing: ServicePagePricingRow[]
  faqs: ServicePageFaq[]
  buyButtonLabel: string
  buyButtonHref: string
  metaDescription: string | null
}
