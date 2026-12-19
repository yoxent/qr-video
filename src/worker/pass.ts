import {
  passPackageFor,
  passStateAt,
  passUnusedDays,
  type PassCreditLike,
  type PassPackageKey,
  type PassRemovalLike,
} from '../shared/pass'
import type { PassState } from '../shared/types'
import {
  getPassCredits,
  getPassCreditsByPayment,
  getPassRemovals,
  type Database,
  type PassCreditRow,
  type PassRemovalRow,
} from './db'

export type PassEffect = {
  owner: string
  state: PassState
}

function creditLikes(rows: PassCreditRow[]): PassCreditLike[] {
  return rows.map((row) => ({
    id: row.id,
    days: row.days,
    grantedAt: row.granted_at,
    createdAt: row.created_at,
  }))
}

function removalLikes(rows: PassRemovalRow[]): PassRemovalLike[] {
  return rows.map((row) => ({ creditId: row.credit_id, days: row.days }))
}

export async function readPassState(
  db: Database,
  owner: string,
  now: number,
): Promise<PassState> {
  const [credits, removals] = await Promise.all([
    getPassCredits(db, owner),
    getPassRemovals(db, owner),
  ])
  return passStateAt(creditLikes(credits), removalLikes(removals), now)
}

export async function applyPassPurchase(
  db: Database,
  event: {
    provider: string
    ownerId: string
    packageKey: PassPackageKey
    paymentId: string
    sessionId: string | null
    eventAt: number
    now: number
  },
): Promise<PassEffect | null> {
  const pkg = passPackageFor(event.packageKey)
  if (!pkg) return null
  const sourceKey = `purchase:${event.provider}:${event.paymentId}`
  await db.run(
    `INSERT INTO pass_credits
       (id, owner_sub, provider, payment_id, source_key, kind, package_key, dispute_id,
        days, granted_at, created_at)
     VALUES (?, ?, ?, ?, ?, 'purchase', ?, NULL, ?, ?, ?)
     ON CONFLICT (source_key) DO NOTHING`,
    [
      crypto.randomUUID(),
      event.ownerId,
      event.provider,
      event.paymentId,
      sourceKey,
      pkg.key,
      pkg.days,
      event.eventAt,
      event.now,
    ],
  )
  const stored = await db.first<{ owner_sub: string }>(
    'SELECT owner_sub FROM pass_credits WHERE source_key = ?',
    [sourceKey],
  )
  const owner = stored?.owner_sub ?? event.ownerId
  if (event.sessionId) {
    await db.run(
      `UPDATE pass_checkouts
       SET checkout_session_id = NULL, checkout_url = NULL, checkout_started_at = NULL,
           updated_at = ?
       WHERE owner_sub = ? AND checkout_session_id = ?`,
      [event.now, owner, event.sessionId],
    )
  }
  return { owner, state: await readPassState(db, owner, event.now) }
}

async function removePassUnusedDays(
  db: Database,
  kind: 'refund' | 'dispute',
  paymentId: string,
  disputeId: string | null,
  eventAt: number,
  now: number,
): Promise<PassEffect | null> {
  const paymentCredits = await getPassCreditsByPayment(db, paymentId)
  if (!paymentCredits.length) return null
  const owner = paymentCredits[0]!.owner_sub
  const [credits, removals] = await Promise.all([
    getPassCredits(db, owner),
    getPassRemovals(db, owner),
  ])
  const creditLedger = creditLikes(credits)
  const removalLedger = removalLikes(removals)
  for (const credit of paymentCredits) {
    if (credit.owner_sub !== owner) continue
    const unusedDays = passUnusedDays(creditLedger, removalLedger, credit.id, eventAt)
    const sourceKey =
      kind === 'refund'
        ? `refund:${credit.provider}:${paymentId}:${credit.id}`
        : `dispute:${credit.provider}:${disputeId}:${credit.id}`
    await db.run(
      `INSERT INTO pass_removals
         (id, owner_sub, provider, credit_id, payment_id, source_key, kind, dispute_id,
          days, removed_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (source_key) DO NOTHING`,
      [
        crypto.randomUUID(),
        owner,
        credit.provider,
        credit.id,
        paymentId,
        sourceKey,
        kind,
        kind === 'dispute' ? disputeId : null,
        unusedDays,
        eventAt,
        now,
      ],
    )
  }
  return { owner, state: await readPassState(db, owner, now) }
}

export function applyPassRefund(
  db: Database,
  paymentId: string,
  eventAt: number,
  now: number,
): Promise<PassEffect | null> {
  return removePassUnusedDays(db, 'refund', paymentId, null, eventAt, now)
}

export function applyPassDisputeRemoval(
  db: Database,
  paymentId: string,
  disputeId: string,
  eventAt: number,
  now: number,
): Promise<PassEffect | null> {
  return removePassUnusedDays(db, 'dispute', paymentId, disputeId, eventAt, now)
}

export async function applyPassDisputeRestore(
  db: Database,
  paymentId: string,
  disputeId: string,
  eventAt: number,
  now: number,
): Promise<PassEffect | null> {
  const paymentCredits = await getPassCreditsByPayment(db, paymentId)
  if (!paymentCredits.length) return null
  const owner = paymentCredits[0]!.owner_sub
  const removals = await getPassRemovals(db, owner)
  if (removals.some((row) => row.payment_id === paymentId && row.kind === 'refund')) {
    return { owner, state: await readPassState(db, owner, now) }
  }
  const removedDays = removals
    .filter(
      (row) =>
        row.payment_id === paymentId &&
        row.kind === 'dispute' &&
        row.dispute_id === disputeId,
    )
    .reduce((sum, row) => sum + row.days, 0)
  if (removedDays > 0) {
    const credit = paymentCredits[0]!
    await db.run(
      `INSERT INTO pass_credits
         (id, owner_sub, provider, payment_id, source_key, kind, package_key, dispute_id,
          days, granted_at, created_at)
       VALUES (?, ?, ?, ?, ?, 'restore', NULL, ?, ?, ?, ?)
       ON CONFLICT (source_key) DO NOTHING`,
      [
        crypto.randomUUID(),
        owner,
        credit.provider,
        paymentId,
        `restore:${credit.provider}:${disputeId}`,
        disputeId,
        removedDays,
        eventAt,
        now,
      ],
    )
  }
  return { owner, state: await readPassState(db, owner, now) }
}
