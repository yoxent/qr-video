export const MUX_IMAGE_BASE = 'https://image.mux.com'

/** Mux thumbnail URL. A width alone keeps the video aspect ratio. */
export function muxThumbnailUrl(options: {
  playbackId: string
  time: number
  width: number
  imageBaseUrl?: string
}): string {
  const { playbackId, time, width, imageBaseUrl = MUX_IMAGE_BASE } = options
  const url = new URL(`${imageBaseUrl}/${playbackId}/thumbnail.jpg`)
  url.searchParams.set('time', String(time))
  url.searchParams.set('width', String(width))
  url.searchParams.set('fit_mode', 'preserve')
  return url.toString()
}
