// preview-link-core.js の型宣言。

export interface PreviewLink {
  mode: 'host' | 'same'
  id: string
  url: string
}

export declare function parsePreviewLink(
  href: string,
  options?: { hostUrls?: string[]; ideBaseUrl?: string }
): PreviewLink | null
