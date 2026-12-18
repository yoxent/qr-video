import type { ImageTargetData, PublicExperience } from './types'

export const DEMO_SLUG = 'demo'

export const DEMO_VIDEO = {
  mp4Url: '/demo/demo.mp4',
  duration: 21.2,
  width: 1280,
  height: 720,
  fileName: 'footsteps-sfx.mp4',
} as const

export const DEMO_TARGET: ImageTargetData = {
  type: 'PLANAR',
  properties: {
    top: 0,
    left: 0,
    width: 1200,
    height: 1600,
    isRotated: false,
    originalWidth: 1200,
    originalHeight: 1600,
  },
  imagePath: '/demo/target-luminance.jpg',
  metadata: null,
  name: 'demo-target',
  resources: {
    originalImage: 'target.png',
    croppedImage: 'target.png',
    thumbnailImage: 'target.png',
    luminanceImage: 'target-luminance.jpg',
  },
  created: 0,
  updated: 0,
}

export const DEMO_EXPERIENCE: PublicExperience = {
  slug: DEMO_SLUG,
  title: 'Demo experience',
  caption: 'Point at the demo card',
  mp4Url: DEMO_VIDEO.mp4Url,
  videoWidth: DEMO_VIDEO.width,
  videoHeight: DEMO_VIDEO.height,
  fitMode: 'fill',
  theme: 'cream',
  target: DEMO_TARGET,
}
