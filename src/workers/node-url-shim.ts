// node:url の最小シム（memfs依存のalias先）。
const URLCtor = URL
const URLSearchParamsCtor = URLSearchParams
export { URLCtor as URL, URLSearchParamsCtor as URLSearchParams }
export function fileURLToPath(url: string | URL): string {
  return decodeURIComponent(new URL(url).pathname)
}
export function pathToFileURL(p: string): URL {
  return new URL(`file://${p}`)
}
export function parse(urlString: string): Record<string, unknown> {
  try {
    const u = new URL(urlString)
    return {
      protocol: u.protocol,
      hostname: u.hostname,
      port: u.port,
      pathname: u.pathname,
      search: u.search,
      hash: u.hash,
      href: u.href,
      query: u.search.replace(/^\?/, '')
    }
  } catch {
    return { pathname: urlString, href: urlString }
  }
}
export function format(obj: { href?: string }): string {
  return obj.href ?? ''
}
export default { URL, URLSearchParams, fileURLToPath, pathToFileURL, parse, format }
