import type { PassState } from './types'

export type PassPackageKey = '1m' | '3m' | '12m'

export type PassPackage = {
  key: PassPackageKey
  label: string
  days: number
  priceUsd: number
  pricePhp: number
}

export const PASS_DAY_MS = 24 * 60 * 60 * 1000

export const PASS_PACKAGES: readonly PassPackage[] = [
  { key: '1m', label: '1 month', days: 30, priceUsd: 12, pricePhp: 699 },
  { key: '3m', label: '3 months', days: 90, priceUsd: 30, pricePhp: 1_750 },
  { key: '12m', label: '12 months', days: 365, priceUsd: 96, pricePhp: 5_599 },
]

export function passPackageFor(value: unknown): PassPackage | null {
  if (typeof value !== 'string') return null
  return PASS_PACKAGES.find((pkg) => pkg.key === value) ?? null
}

export type PassCreditLike = {
  id: string
  days: number
  grantedAt: number
  createdAt: number
}

export type PassRemovalLike = {
  creditId: string
  days: number
}

type PassWindow = {
  credit: PassCreditLike
  start: number
  end: number
  remainingDays: number
}

function passWindows(credits: PassCreditLike[], removals: PassRemovalLike[]): PassWindow[] {
  const removedByCredit = new Map<string, number>()
  for (const removal of removals) {
    if (!Number.isFinite(removal.days) || removal.days <= 0) continue
    removedByCredit.set(
      removal.creditId,
      (removedByCredit.get(removal.creditId) ?? 0) + removal.days,
    )
  }
  const ordered = [...credits].sort(
    (a, b) =>
      a.grantedAt - b.grantedAt ||
      a.createdAt - b.createdAt ||
      a.id.localeCompare(b.id),
  )
  const windows: PassWindow[] = []
  let cursor: number | null = null
  for (const credit of ordered) {
    const remainingDays = Math.max(0, credit.days - (removedByCredit.get(credit.id) ?? 0))
    if (remainingDays <= 0) continue
    const start: number = cursor === null ? credit.grantedAt : Math.max(credit.grantedAt, cursor)
    const end: number = start + remainingDays * PASS_DAY_MS
    windows.push({ credit, start, end, remainingDays })
    cursor = end
  }
  return windows
}

/** Time the pass ends, or null when no credit has time left. */
export function passExpiresAt(
  credits: PassCreditLike[],
  removals: PassRemovalLike[],
): number | null {
  const windows = passWindows(credits, removals)
  return windows.length ? windows[windows.length - 1]!.end : null
}

export function passStateAt(
  credits: PassCreditLike[],
  removals: PassRemovalLike[],
  now: number,
): PassState {
  const expiresAt = passExpiresAt(credits, removals)
  return { active: expiresAt !== null && expiresAt > now, expiresAt }
}

/** Unused part of one credit at a point in time, in days. */
export function passUnusedDays(
  credits: PassCreditLike[],
  removals: PassRemovalLike[],
  creditId: string,
  at: number,
): number {
  const window = passWindows(credits, removals).find((item) => item.credit.id === creditId)
  if (!window) return 0
  if (at <= window.start) return window.remainingDays
  if (at >= window.end) return 0
  return (window.end - at) / PASS_DAY_MS
}
