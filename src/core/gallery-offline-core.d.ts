// gallery-offline-core.js の型宣言。
export const GALLERY_EXTENSION_CACHE: string
export const GALLERY_RESOURCE_PREFIX: string
export interface GalleryExtensionRef {
  id: string
  publisher: string
  name: string
  version: string
}
export function splitExtensionId(
  id: string
): { publisher: string; name: string } | null
export function parseGalleryLocation(
  location: string
): { publisher: string; name: string; version: string } | null
export function galleryResourceUrl(
  ref: GalleryExtensionRef,
  relPath: string
): string
export function vsixEntryResourcePath(entryName: string): string | null
export function mergeGalleryExtensionRefs(
  records: Array<{ id: string; version: string; location: string }>,
  backups: Array<{ id: string; version: string; location: string }>,
  storedIds: Iterable<string>
): GalleryExtensionRef[]
