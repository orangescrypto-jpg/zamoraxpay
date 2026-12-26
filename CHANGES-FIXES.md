# ZamoraxPay Fix Package

Extract into your project root, overwriting the existing files. All changed and
new files are included; nothing else was touched. Typecheck passes clean
(`npx tsc --noEmit`).

## Files to DELETE manually (a zip cannot delete files)

- `app/api/admin/upload/route.ts` (duplicate of /api/admin/uploads; nothing calls it)
- `hooks/useLocalStorage.ts` (dead code, zero call sites)

## High priority fixes

1. **Reseller upgrade double-charge** (`app/api/reseller/upgrade/route.ts`): the
   tier flip now happens first under a guarded `UPDATE ... WHERE tier = ?`
   (concurrent requests can no longer both charge), the fee uses a
   deterministic reference `ZPRSU-<userId>` (UNIQUE claim makes double-charge
   structurally impossible), and the tier is rolled back if the debit fails.
2. **Withdrawal hold no longer stuck** (`src/services/withdrawals.ts`): if the
   withdrawals INSERT fails after the hold debit, the hold is automatically
   reversed with a replay-safe refund reference. No money can sit in limbo.
3. **Theme resets fixed** (`components/theme-provider.tsx`, `app/layout.tsx`):
   provider now reads/writes the canonical `zamoraxpay:theme:v1` key the
   migration layer moves data to; the boot script reads canonical first with
   legacy fallback. Saved dark mode no longer resets on every full page load.
   Also aligned the light-mode browser chrome color to brand orange.
4. Payment provider credentials (H3) left exactly as they were, per your
   instruction.

## Medium fixes

- Spin anti-abuse now uses edge-set `cf-connecting-ip` (client can no longer
  spoof `x-forwarded-for`); same fix applied to blog comment logging. The abuse
  hash never falls back to a hardcoded public salt anymore (random per-boot
  fallback; set `SPIN_HASH_SALT`, documented in `.env.local.example`).
- All blog content admin routes (posts, authors, comments) switched from
  `requireStaff` to `requireAdmin`: moderators can no longer author raw-HTML
  posts (stored-XSS path closed).
- Withdrawal routes return a clean 400 for malformed kobo amounts (was 500).
- Restored the missing `migrations/2026-12-cpu-fixes.sql` (blog push sweep
  cursor table + the `send_push` / `push_sent_at` columns it references).
- Contact page seed placeholder replaced with real support copy.
- Dead code removed (duplicate upload route, unused hook, unused tour key).
- README database setup now instructs running ALL migration files in order
  (schema.sql alone never creates the later feature tables).

## New localStorage features (no D1 changes)

1. **Purchase draft/resume** (`lib/purchaseDraft.ts`, wired into the data and
   airtime pages): the half-filled form (network, number, plan, amount; never
   the PIN) is saved as you type and offered back on return via a
   "Continue your last purchase?" banner. Cleared on success, 7-day TTL.
2. **Offline purchase retry queue** (`lib/purchaseQueue.ts`,
   `lib/networkFailure.ts`, `components/shared/PurchaseRetryBanner.tsx`):
   purchases that fail on connectivity errors are saved locally (nothing was
   charged) and surfaced as a "Saved purchases to retry" card on the buy pages
   and dashboard. Resume deep-links back pre-filled; retry is always
   user-initiated. Data pages also accept `?plan=`, airtime accepts `?amount=`
   for exact restore.
3. **Referral capture before signup** (`components/shared/ReferralCapture.tsx`,
   mounted once in the root layout): any landing URL with `?ref=` is stored
   locally for 30 days (sliding) and the signup page falls back to it when the
   query param is gone.
4. **Monthly spend + budget alert** (`lib/spendTracker.ts` extends the
   quick-buy log with charged amounts, `components/dashboard/MonthlySpendCard.tsx`
   on the Activity page): month-to-month airtime/data total, optional local
   budget with progress bar and gentle approaching/exceeded alerts.

## AdSense / blog fixes

- **Consent now gates ads**: `AdSenseLoader` (server) refuses to render the
  script unless the consent cookie allows advertising; `AdSenseSlot` mirrors
  the check client-side and reacts live to consent changes.
- **"Customize" consent option implemented** (`CookieConsentBanner` +
  `components/legal/consent.ts`): granular Essential/Analytics/Advertising
  choices, stored as `custom:analytics=1:ads=0`, recorded to /api/consent with
  categories (the `cookie_consents` table already supported 'custom').
  Consent cookie now also sets `Secure`.
- **Advertising disclosures added** to the privacy-policy and cookie-policy
  seeds (Google as ad partner, ad cookies, personalization, Google Ad Settings
  opt-out). NOTE: your live DB is already seeded, so also paste these sections
  via Admin > Pages (the seed only applies to fresh installs).
- **Server-side blog search** (`src/services/blog.ts`,
  `app/(public)/blog/page.tsx`): `/blog?q=...` now actually filters (the
  SearchAction contract advertised in layout.tsx is real now), with a results
  header and clear-search action.
- **RSS feed** at `/feed.xml` (`app/feed.xml/route.ts`, linked from metadata).
- **Author pages in the sitemap** + Person JSON-LD on author profiles.
- **Proper 1200x630 OG share card** (`public/og-default.png`, generated,
  brand-styled) replacing the 512px logo in link previews.

## UI fixes (homepage untouched)

- Bottom nav now shows on ALL app pages (cashback, daily-streak, spin, play,
  savings, beneficiaries, ambassador, referrals were dead-ends before), and
  **Wallet replaced Rewards as a tab** (Rewards moved into the More sheet).
- Notification prompt: single banner (was duplicated top AND bottom), and
  dismissal is now remembered for 14 days (denied-hint hint 7 days) instead of
  re-appearing on every visit forever.
- Wallet header link renamed "Withdraw" (the /refund page is titled Withdraw).
- Brand orange standardized to the implemented `#CC4B00`: stale "Electric
  Blue" comment fixed in tailwind config, ReceiptButton's mixed rgba(255,107,0)
  and ScratchCard's blue primary aligned.
- MoreSheet: removed leftover dev copy ("Notifications tip" + "UI pack" footer).
- Dashboard balance card color moved to a `--balance-card` token.
- Data plan grid: nested inner scroll removed (plans now flow in the page
  scroll; was finicky on low-end Android).
- Dashboard "Quick navigator" search box removed (duplicated Ctrl+K / the
  palette's own search button); Pinned pages and Recently visited kept.
- Header promo banner: no autoplay for prefers-reduced-motion users and it
  pauses while hovered/focused.
- Signup confirmation wall now has a working "Didn't get it? Resend email"
  button (60s cooldown) calling the existing API.
- Two user-visible em dashes cleaned (promo review rows).

## VTU double-delivery fix (all 10 adapters)

The confirmed bug: every adapter's `purchase()` returned `success: false` for
timeouts, connection resets, non-JSON/5xx responses AFTER the request had
already been sent. The router reads that as "try the next provider", so a
second provider could fulfill the order while the first provider also
delivered it - double delivery, platform eats the cost.

New shared helper `src/services/providers/vtu/ambiguousSend.ts`:
- `isPreSendNetworkError(err)`: ONLY provably-nothing-sent errors (DNS
  failure, connection refused, TLS handshake) classify as pre-send; anything
  unknown is treated as possibly-sent.
- `unconfirmedPurchaseResult(label, ref?, detail?)`: the "sent, outcome
  unconfirmed" result - `success: true` + `isPending: true` so the router
  STOPS, purchaseFlow parks the order as pending, and the reconcile cron /
  orders-needing-review resolves it. Never retried, never refunded.
- `resolveSentOutcomeByRequery(label, requery, ref?)`: requeries via the
  adapter's own status endpoint using the reference we sent in the request
  body; confirmed success -> success, confirmed failure -> safe fallback,
  anything inconclusive -> the unconfirmed pending outcome.

Per adapter (all follow the same discipline now):

| Adapter | Reference used to requery | Change |
| --- | --- | --- |
| cheapdatahub | their transaction_id (only if a body was readable) | body carries no merchant reference, so unreadable-response/timeout cases park as pending (flagged; add a reference field if their API supports one) |
| pairgate | our reference (sent in every body) | requery via GET /transaction/status |
| vtpass | our request_id (sent in every body) | requery via POST /api/requery |
| inlomax | our request-id (sent in every body) | requery via POST /api/transaction |
| mysubwallet | our request-id (idempotent) | unreadable/timeout now requeries instead of failing; 5xx/unknown-status requeries too |
| vtung | our request_id (sent in every body) | requery via POST /api/v2/requery |
| clubkonnect | our RequestID (sent in every body) | only the BUY call is guarded (verify calls create no order); unknown statuscodes requery via APIQueryV1.asp?RequestID=; checkStatus falls back to RequestID when the OrderID lookup is inconclusive |
| vtugate | none (body sends no reference) | all post-send ambiguity parks as pending; unrecognized response shapes no longer trusted as rejections (flagged; add external_reference if their API accepts one) |
| connectbridge | none (no reference, no requery endpoint) | all post-send ambiguity parks as pending (flagged) |
| nomba | our merchantTxRef (idempotency key) | unparseable/5xx/malformed-envelope requeries via GET /v1/transactions/accounts/single?merchantTxRef= |

Reconciliation safety change (deliberate, same principle as
orphanedOrders.ts's "never refund on silence"): every adapter's
`checkStatus()` now returns `"pending"` - never `"failed"` - when the requery
itself is unreachable, returns a non-JSON body, or reports an unrecognized
status. Previously a requery network error came back as `"failed"` and the
reconcile cron AUTO-REFUNDED an order the provider may have delivered.
Explicit provider failure statuses still map to `"failed"` exactly as before.

`bulkPurchaseFlow.ts` needed no change: it reuses `runPurchaseFlow`, so it
inherits the fix automatically. The router's NOT_ELIGIBLE classifier and
cost-based routing are untouched; parseable explicit rejections (including
the not-eligible wording) still fail over exactly as before.

## Retention (blog categories + more)

`src/services/retention.ts`:
- The blog cleanup job no longer hardcodes 5 categories. Renamed to
  `blog_posts` ("Blog posts: all categories (stale cleanup)"), setting key
  `retention_blog_posts_days`, default 180 days (min 30, 0 = off). Because it
  filters on post age only, **every current and future blog category added
  via /admin/blog-categories is automatically covered with no code change**.
- Deleting a post now also deletes its blog comments (no orphans).
- New job: abandoned wallet funding attempts older than 180 days (min 60).
- New job: closed fraud flags (reviewed/dismissed) older than 730 days (min
  365); open and wallet_frozen flags are never touched.
- (A push-notification-log job already existed; left as is.)

## Verify after applying

1. Delete the two files listed at the top.
2. Run `npx tsc --noEmit` (clean) and deploy.
3. Run `wrangler d1 execute zamoraxpay-db --remote --file=migrations/2026-12-cpu-fixes.sql`
   (the two ALTERs fail loudly with "duplicate column name" if your DB already
   has them, which simply means that part is already applied).
4. Update the live Privacy/Cookie/Contact pages via Admin > Pages with the new
   ad-disclosure and contact copy (seeds only apply to fresh installs).
5. Review /admin/retention: the blog job is now "Blog posts: all categories"
   with a new days setting (default 180); set it to your preferred window or 0
   to disable.
