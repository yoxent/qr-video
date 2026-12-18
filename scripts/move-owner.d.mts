export function normalizeEmail(value: string | undefined): string

export function moveOwnerRows(options: {
  query: (text: string, params?: unknown[]) => Promise<any[]>
  ownerEmail: string | undefined
  oldOwnerSub: string | undefined
  expectedOldRows?: number
}): Promise<{
  status: 'moved' | 'noop'
  message: string
  moved: string[]
  newOwnerId: string
}>
