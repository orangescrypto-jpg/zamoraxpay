// src/services/pushNotifications.ts
// Web push subscriptions and delivery. Uses web-push-neo (Web Crypto + fetch),
// so it runs on Cloudflare Workers as well as Node.
//
// VAPID keys follow the admin-editable / write-only pattern used for
// cron_secret: public key readable (browsers need it to subscribe), private
// key write-only (never returned to the browser).
//
// Dead subscriptions (404/410 from the push service) are deleted instead of
// retried forever. Other failures are left alone.

import { sendNotification, generateVAPIDKeys } from "web-push-neo"
import { randomUUID } from "crypto"
import { d1Query } from "@/lib/d1"
import { getSetting, getSettings } from "@/src/services/siteSettings"

export interface PushSubscriptionRecord {
  id: string
  userId: string
  endpoint: string
  p256dh: string
  auth: string
}

export interface PushPayload {
  title: string
  body: string
  url?: string
  tag?: string
  image?: string
}

interface VapidDetails {
  subject: string
  publicKey: string
  privateKey: string
}

const SEND_TIMEOUT_MS = 10_000

export async function getVapidPublicKey(nativeDB?: any): Promise<string | null> {
  return getSetting("vapid_public_key", nativeDB)
}

// vapid_private_key is kept out of getAllSettings (same as cron_secret).
export async function getVapidPrivateKey(nativeDB?: any): Promise<string | null> {
  return getSetting("vapid_private_key", nativeDB)
}

// INSERT ... ON CONFLICT, because these keys are generated on first admin
// use and are not pre-seeded in schema.sql.
export async function saveVapidKeys(
  publicKey: string,
  privateKey: string,
  adminUserId: string,
  nativeDB?: any,
): Promise<void> {
  await d1Query(
    `INSERT INTO site_settings (key, label, description, value, value_type, updated_by, updated_at)
     VALUES ('vapid_public_key', 'VAPID Public Key', 'Public key browsers use to subscribe to push notifications.', ?, 'text', ?, datetime('now'))
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = datetime('now')`,
    [publicKey, adminUserId],
    nativeDB,
  )
  await d1Query(
    `INSERT INTO site_settings (key, label, description, value, value_type, updated_by, updated_at)
     VALUES ('vapid_private_key', 'VAPID Private Key', 'Signing key for push notifications. Write-only - never displayed.', ?, 'text', ?, datetime('now'))
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = datetime('now')`,
    [privateKey, adminUserId],
    nativeDB,
  )
}

// web-push-neo's key generator is async.
export async function generateVapidKeys(): Promise<{ publicKey: string; privateKey: string }> {
  return generateVAPIDKeys()
}

// CPU FIX: was 3 separate getSetting() awaits = 3 D1 subrequests on
// EVERY push batch. getSettings() reads all three keys in ONE query,
// and the result is exported so the blog push sweep can reuse it.
export async function getVapidDetails(nativeDB?: any): Promise<VapidDetails | null> {
  const settings = await getSettings(
    ["vapid_public_key", "vapid_private_key", "vapid_contact_email"],
    nativeDB,
  )
  const publicKey = settings["vapid_public_key"]
  const privateKey = settings["vapid_private_key"]
  if (!publicKey || !privateKey) return null

  const contactEmail = settings["vapid_contact_email"] || "ZamoraxLogic@gmail.com"
  return { subject: `mailto:${contactEmail}`, publicKey, privateKey }
}

/**
 * Upserts a push subscription. userId is null for anonymous subscribers
 * (banner shown outside the dashboard). When the person later logs in on the
 * same device, call again with their uid to claim the row.
 */
export async function saveSubscription(
  userId: string | null,
  subscription: { endpoint: string; keys: { p256dh: string; auth: string } },
  nativeDB?: any,
): Promise<void> {
  const existing = await d1Query(
    "SELECT id FROM push_subscriptions WHERE endpoint = ?",
    [subscription.endpoint],
    nativeDB,
  )
  if (existing.results?.[0]) {
    await d1Query(
      "UPDATE push_subscriptions SET user_id = ?, p256dh = ?, auth = ?, updated_at = datetime('now') WHERE endpoint = ?",
      [userId, subscription.keys.p256dh, subscription.keys.auth, subscription.endpoint],
      nativeDB,
    )
    return
  }

  await d1Query(
    `INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth)
     VALUES (?, ?, ?, ?, ?)`,
    [randomUUID(), userId, subscription.endpoint, subscription.keys.p256dh, subscription.keys.auth],
    nativeDB,
  )
}

export async function removeSubscription(endpoint: string, nativeDB?: any): Promise<void> {
  await d1Query("DELETE FROM push_subscriptions WHERE endpoint = ?", [endpoint], nativeDB)
}

function toRecord(r: any): PushSubscriptionRecord {
  return {
    id: r.id,
    userId: r.user_id,
    endpoint: r.endpoint,
    p256dh: r.p256dh,
    auth: r.auth,
  }
}

async function getSubscriptionsForUser(userId: string, nativeDB?: any): Promise<PushSubscriptionRecord[]> {
  const result = await d1Query(
    "SELECT id, user_id, endpoint, p256dh, auth FROM push_subscriptions WHERE user_id = ?",
    [userId],
    nativeDB,
  )
  return (result.results ?? []).map(toRecord)
}

async function getAllSubscriptions(nativeDB?: any): Promise<PushSubscriptionRecord[]> {
  const result = await d1Query(
    "SELECT id, user_id, endpoint, p256dh, auth FROM push_subscriptions",
    [],
    nativeDB,
  )
  return (result.results ?? []).map(toRecord)
}

// Sends one notification. Returns true on success. Prunes the subscription on
// 404/410. Any other failure returns false and leaves the row alone.
async function sendOne(
  sub: PushSubscriptionRecord,
  body: string,
  vapid: VapidDetails,
  nativeDB?: any,
): Promise<boolean> {
  try {
    await sendNotification(
      { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
      body,
      { vapidDetails: vapid, signal: AbortSignal.timeout(SEND_TIMEOUT_MS) } as any,
    )
    return true
  } catch (err: any) {
    const statusCode = err?.statusCode ?? err?.status
    if (statusCode === 404 || statusCode === 410) {
      await removeSubscription(sub.endpoint, nativeDB)
    }
    return false
  }
}

// Push sends are network I/O (one payload encrypt + one fetch each, with a
// 10s timeout), not CPU work, so a bounded parallel fan-out shortens a
// broadcast from N*RTT to ceil(N/PUSH_CONCURRENCY)*RTT. Sends stay
// independent: each sendOne already handles its own errors and pruning.
const PUSH_CONCURRENCY = 8

async function sendAll(
  subs: PushSubscriptionRecord[],
  body: string,
  vapid: VapidDetails,
  nativeDB?: any,
): Promise<number> {
  let sent = 0
  for (let i = 0; i < subs.length; i += PUSH_CONCURRENCY) {
    const chunk = subs.slice(i, i + PUSH_CONCURRENCY)
    const results = await Promise.all(chunk.map((sub) => sendOne(sub, body, vapid, nativeDB)))
    sent += results.filter(Boolean).length
  }
  return sent
}

/** Sends a push to every subscription a user has. Returns successful sends. */
export async function sendPushToUser(userId: string, payload: PushPayload, nativeDB?: any): Promise<number> {
  const vapid = await getVapidDetails(nativeDB)
  if (!vapid) return 0

  const subscriptions = await getSubscriptionsForUser(userId, nativeDB)
  const body = JSON.stringify(payload)
  return sendAll(subscriptions, body, vapid, nativeDB)
}

/**
 * Sends the same push to a batch of users. Returns total successful sends.
 *
 * CPU / SUBREQUEST FIX: was one getSubscriptionsForUser() D1 query per
 * user inside a sequential loop — a 50-user batch was 50 subrequests
 * before a single send even started. All subscriptions are now fetched
 * in ONE IN(...) query and the sends fan out through sendAll as before.
 */
export async function sendPushToUsers(
  userIds: string[],
  payload: PushPayload,
  nativeDB?: any,
): Promise<number> {
  const vapid = await getVapidDetails(nativeDB)
  if (!vapid || userIds.length === 0) return 0

  const placeholders = userIds.map(() => "?").join(", ")
  const result = await d1Query(
    `SELECT id, user_id, endpoint, p256dh, auth FROM push_subscriptions WHERE user_id IN (${placeholders})`,
    userIds,
    nativeDB,
  )
  const subscriptions = (result.results ?? []).map(toRecord)
  return sendAll(subscriptions, JSON.stringify(payload), vapid, nativeDB)
}

/** Sends the same push to every subscribed endpoint site-wide (broadcasts). */
export async function broadcastPush(payload: PushPayload, nativeDB?: any): Promise<number> {
  const vapid = await getVapidDetails(nativeDB)
  if (!vapid) return 0

  const subscriptions = await getAllSubscriptions(nativeDB)
  const body = JSON.stringify(payload)
  return sendAll(subscriptions, body, vapid, nativeDB)
}

/**
 * Broadcasts to ONE bounded window of the subscription list, for callers
 * that sweep a site-wide push across multiple cron invocations (see the
 * blog push sweep). Returns the window's successful sends plus the total
 * subscription count and whether more windows remain after this one.
 *
 * WHY NOT broadcastPush FOR EVERYTHING: a broadcast to N subscribers is
 * N payload encryptions (ECDH + HKDF + AES-GCM each, real CPU) and N
 * HTTP subrequests — all billed to the SAME Workers invocation even
 * under ctx.waitUntil. Past ~50 subscribers that trips both the CPU
 * limit (Error 1102) and the Free plan's 50-subrequests/invocation cap.
 * This cursor-style window keeps every invocation at `batchSize` sends
 * no matter how large the subscriber base grows.
 */
export async function broadcastPushBatched(
  payload: PushPayload,
  afterRowid: number,
  batchSize: number,
  nativeDB?: any,
): Promise<{ sent: number; total: number; hasMore: boolean; nextCursor: number }> {
  const vapid = await getVapidDetails(nativeDB)
  if (!vapid) return { sent: 0, total: 0, hasMore: false, nextCursor: afterRowid }

  const countResult = await d1Query("SELECT COUNT(*) AS n FROM push_subscriptions", [], nativeDB)
  const total = Number(countResult.results?.[0]?.n ?? 0) || 0

  // Cursor on rowid, not OFFSET: dead subscriptions are deleted while we send,
  // and failed sends must not be repeated on the next run.
  const window = await d1Query(
    "SELECT rowid AS rid, id, user_id, endpoint, p256dh, auth FROM push_subscriptions WHERE rowid > ? ORDER BY rowid LIMIT ?",
    [afterRowid, batchSize],
    nativeDB,
  )
  const rows: any[] = window.results ?? []
  const nextCursor = rows.length ? Number(rows[rows.length - 1].rid) : afterRowid
  const sent = await sendAll(rows.map(toRecord), JSON.stringify(payload), vapid, nativeDB)
  return { sent, total, hasMore: rows.length === batchSize, nextCursor }
}
