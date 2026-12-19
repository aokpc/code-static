// gallery-vsix-core.js の型宣言。
export const GALLERY_TARGET_PLATFORMS: string[]
export function galleryMetadataUrl(
  publisher: string,
  name: string,
  version: string,
  platform: string
): string
export function galleryDownloadUrl(
  metadata: unknown,
  platform: string
): string | null
export function galleryVsixTooLarge(
  sizeBytes: number | null,
  maxBytes: number
): boolean
