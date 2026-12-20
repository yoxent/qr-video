export type SessionUser = {
  id: string
  name?: string
  email?: string
}

export type SessionMode = 'local' | 'google' | 'setup'
export type BillingMode = 'dodo' | 'test' | 'off'
export type PaymentStatus = 'unpaid' | 'paid'

export type PassState = {
  active: boolean
  expiresAt: number | null
}

export type Session = {
  user: SessionUser | null
  mode: SessionMode
  database: boolean
  storage: boolean
  mux: boolean
  videoHosting: boolean
  billing: BillingMode
  paywall: boolean
  pass: PassState
  publicBaseUrl: string
  imageBaseUrl: string
}

export type VideoStatus =
  | 'none'
  | 'uploading'
  | 'processing'
  | 'ready'
  | 'error'
  | 'rejected'

export type LayoutMode = 'together' | 'front_back'
export type CardSizeId = '4x6' | '5x7' | 'a6' | '6x4' | '7x5' | 'a6l'
export type ThemeId = 'cream' | 'white' | 'ink' | 'forest' | 'blush'
export type BorderStyle = 'none' | 'hairline' | 'double' | 'dashed'
export type BorderColor = 'ink' | 'forest' | 'clay' | 'slate'
export type VideoFit = 'fill' | 'fit'
export type TargetQualityLevel = 'good' | 'weak' | 'flat'

export type TargetQuality = {
  level: TargetQualityLevel
  score: number
  reasons: string[]
}

export type CropRect = {
  left: number
  top: number
  width: number
  height: number
  originalWidth: number
  originalHeight: number
}

export type TargetMeta = {
  crop: CropRect
  quality: TargetQuality
}

export type ExperienceStatus = 'draft' | 'published' | 'disabled'

export type Experience = {
  id: string
  title: string
  status: ExperienceStatus
  slug: string | null
  publicUrl: string | null
  previewUrl: string | null
  video: {
    status: VideoStatus
    error: string | null
    provider: 'mux' | 'demo' | null
    assetId: string | null
    uploadId: string | null
    playbackId: string | null
    mp4Url: string | null
    hosted: boolean
    duration: number | null
    width: number | null
    height: number | null
    fileName: string | null
  }
  source: {
    kind: 'image' | 'frame' | null
    time: number | null
    hasSource: boolean
    updatedAt: number | null
  }
  target: {
    meta: TargetMeta | null
    hasTarget: boolean
    updatedAt: number | null
  }
  layout: {
    mode: LayoutMode
    cardSize: CardSizeId
    theme: ThemeId
    borderStyle: BorderStyle
    borderColor: BorderColor
    caption: string
    fitMode: VideoFit
  }
  payment: {
    status: PaymentStatus
    paidAt: number | null
  }
  createdAt: number
  updatedAt: number
}

export type ImageTargetData = {
  type: 'PLANAR'
  properties: {
    top: number
    left: number
    width: number
    height: number
    isRotated: false
    originalWidth: number
    originalHeight: number
  }
  imagePath: string
  metadata: null
  name: string
  resources: {
    originalImage: string
    croppedImage: string
    thumbnailImage: string
    luminanceImage: string
  }
  created: number
  updated: number
}

export type PublicExperience = {
  slug: string
  title: string
  caption: string
  mp4Url: string
  fallbackMp4Url?: string
  videoWidth: number | null
  videoHeight: number | null
  fitMode: VideoFit
  theme: ThemeId
  target: ImageTargetData
}
