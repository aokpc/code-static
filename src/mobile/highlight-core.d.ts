export type HighlightLanguage =
  | 'cpp'
  | 'python'
  | 'javascript'
  | 'shell'
  | 'json'
  | 'html'
  | 'css'
export declare const HIGHLIGHT_MAX_CHARS: number
export declare function languageForPath(
  path: string
): HighlightLanguage | null
export declare function highlightToHtml(
  code: string,
  language: HighlightLanguage | null
): string
