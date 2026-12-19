import type { Experience } from './types'

/**
 * Draft cards use the private preview link so they can be scanned before publish.
 * Published and disabled cards use the public link. The preview is a fallback.
 */
export function cardQrUrl(options: {
  status: Experience['status']
  slug: string | null
  previewUrl: string | null
  publicBaseUrl: string
}): string {
  const { status, slug, previewUrl, publicBaseUrl } = options
  const publicUrl = slug ? `${publicBaseUrl}/e/${slug}` : ''
  const placeholder = `${publicBaseUrl}/e/preview`
  if (status === 'draft') return previewUrl || publicUrl || placeholder
  return publicUrl || previewUrl || placeholder
}

/** Drafts need a preview link and published cards need a slug. Disabled cards are not live. */
export function hasLiveQr(
  options: Pick<Experience, 'status' | 'slug' | 'previewUrl'>,
): boolean {
  if (options.status === 'draft') return Boolean(options.previewUrl)
  if (options.status === 'published') return Boolean(options.slug)
  return false
}
