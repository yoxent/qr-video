// Move project rows from the old Freebuff `sub` to the Better Auth user id.
//
// Usage:
//   OWNER_EMAIL=you@example.com OLD_OWNER_SUB=<old-freebuff-sub> \
//   DATABASE_URL_UNPOOLED=postgres://... bun scripts/move-owner.mjs
//
// Optional: EXPECTED_OLD_ROWS=1 (the number of rows that must still have the
// old owner_sub before the move).
//
// The move updates only experiences.owner_sub and never changes updated_at.
// Files, Mux assets, and slugs are keyed by experience id, and public AR
// routes never check owner_sub, so public cards stay live during the move.

export function normalizeEmail(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : ''
}

/**
 * @param {{
 *   query: (text: string, params?: unknown[]) => Promise<Record<string, any>[]>,
 *   ownerEmail: string | undefined,
 *   oldOwnerSub: string | undefined,
 *   expectedOldRows?: number,
 * }} options
 */
export async function moveOwnerRows({ query, ownerEmail, oldOwnerSub, expectedOldRows = 1 }) {
  const email = normalizeEmail(ownerEmail)
  if (!email) throw new Error('OWNER_EMAIL is required. No rows were changed.')
  if (typeof oldOwnerSub !== 'string' || !oldOwnerSub.trim()) {
    throw new Error('OLD_OWNER_SUB is required. No rows were changed.')
  }
  const oldSub = oldOwnerSub.trim()
  if (!Number.isInteger(expectedOldRows) || expectedOldRows < 1) {
    throw new Error('EXPECTED_OLD_ROWS must be a positive whole number. No rows were changed.')
  }

  // Read the new owner id from the database. The owner must sign in once first.
  const users = await query('SELECT id, email FROM "user"')
  const matches = users.filter((row) => normalizeEmail(row.email) === email)
  if (matches.length !== 1) {
    throw new Error(
      `Expected exactly one user with OWNER_EMAIL=${email}, found ${matches.length}. ` +
        'Sign in with Google once first. No rows were changed.',
    )
  }
  const newOwnerId = matches[0].id
  if (!newOwnerId) throw new Error('The owner user has no id. No rows were changed.')
  if (newOwnerId === oldSub) {
    throw new Error('The new owner id equals OLD_OWNER_SUB. Check both values. No rows were changed.')
  }

  const oldRows = await query('SELECT id FROM experiences WHERE owner_sub = $1', [oldSub])
  if (oldRows.length === 0) {
    const ownedRows = await query('SELECT id FROM experiences WHERE owner_sub = $1', [newOwnerId])
    return {
      status: 'noop',
      message:
        `Nothing to move: no experiences still use owner_sub=${oldSub}. ` +
        `${ownedRows.length} experience(s) already belong to ${email} (${newOwnerId}).`,
      moved: [],
      newOwnerId,
    }
  }
  if (oldRows.length !== expectedOldRows) {
    throw new Error(
      `Expected exactly ${expectedOldRows} experience row(s) with owner_sub=${oldSub}, ` +
        `found ${oldRows.length}. Check the old owner_sub value. No rows were changed.`,
    )
  }

  await query('BEGIN')
  let movedRows
  try {
    // Rows created by the new owner before this move are not touched.
    movedRows = await query(
      'UPDATE experiences SET owner_sub = $1 WHERE owner_sub = $2 RETURNING id',
      [newOwnerId, oldSub],
    )
    if (movedRows.length !== oldRows.length) {
      throw new Error(
        `Moved ${movedRows.length} row(s) but ${oldRows.length} old row(s) were found. Rolling back.`,
      )
    }
    await query('COMMIT')
  } catch (error) {
    await query('ROLLBACK').catch(() => {})
    throw error
  }

  return {
    status: 'moved',
    message:
      `Moved ${movedRows.length} experience row(s) from the old owner_sub ` +
      `to ${email} (${newOwnerId}).`,
    moved: movedRows.map((row) => row.id),
    newOwnerId,
  }
}

async function main() {
  const { Client } = await import('pg')
  const connectionString = process.env.DATABASE_URL_UNPOOLED?.trim()
  if (!connectionString) {
    throw new Error('DATABASE_URL_UNPOOLED is required. No rows were changed.')
  }
  const expectedRaw = process.env.EXPECTED_OLD_ROWS?.trim()
  const expectedOldRows = expectedRaw ? Number(expectedRaw) : 1
  const client = new Client({ connectionString })
  await client.connect()
  try {
    const result = await moveOwnerRows({
      query: async (text, params) => (await client.query(text, params)).rows,
      ownerEmail: process.env.OWNER_EMAIL,
      oldOwnerSub: process.env.OLD_OWNER_SUB,
      expectedOldRows,
    })
    console.log(result.message)
  } finally {
    await client.end()
  }
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  })
}
