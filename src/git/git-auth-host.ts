// git HTTPSトークンの送信先ホスト判定（純粋ロジック、vscode非依存）。
//
// 保存済みPAT・環境変数トークンは、紐付けられたホストと完全一致する
// https URLに対してだけ返す。clone先URLや .git/config の remote URL が
// 攻撃者ホストに差し替えられても、他ホスト用のトークンは送られない。
// サブドメインや非既定ポートは別ホストとして扱う（完全一致のみ）。

/** ホスト情報なしで保存された既存トークン・既定の紐付け先。 */
export const DEFAULT_GIT_TOKEN_HOST = 'github.com'

/** ホスト名の正規化（小文字化・末尾ドット除去）。ポートは保持する。 */
export function normalizeGitHost(host: string): string {
  return host.trim().toLowerCase().replace(/\.+$/, '')
}

/**
 * ユーザーが入力したトークン紐付け先ホストを検証・正規化する。
 * `github.com` / `git.example.com:8443` / `https://github.com/` 形式を
 * 受け付け、パス・ユーザー情報・空白を含むものは拒否する（null）。
 */
export function parseGitTokenHostInput(input: string): string | null {
  const text = input.trim()
  if (text === '' || /\s/.test(text)) return null
  let url: URL
  try {
    url = new URL(text.includes('://') ? text : `https://${text}`)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
  if (url.username !== '' || url.password !== '') return null
  if (url.pathname !== '/' && url.pathname !== '') return null
  if (url.search !== '' || url.hash !== '') return null
  const host = normalizeGitHost(url.host)
  return host === '' ? null : host
}

export interface GitAuthOrigin {
  /** 正規化済みホスト（非既定ポート含む）。 */
  host: string
  /** セッション内トークンのキー（スキーム+ホスト）。httpへ格下げ流用しない。 */
  origin: string
  isHttps: boolean
}

/**
 * 認証要求URL（isomorphic-git の onAuth が受け取る remote URL）から
 * 送信先を判定する。http/https以外・解析不能なURLはnull（fail closed）。
 */
export function gitAuthOrigin(url: string): GitAuthOrigin | null {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return null
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null
  const host = normalizeGitHost(parsed.host)
  if (host === '') return null
  return {
    host,
    origin: `${parsed.protocol}//${host}`,
    isHttps: parsed.protocol === 'https:'
  }
}

/** ホスト別トークン表（ホスト -> トークン）。 */
export type GitTokensByHost = Record<string, string>

/**
 * IndexedDBに保存された値をホスト別トークン表として読む。
 * 旧形式（文字列）はホスト情報なしのため github.com 用として扱う
 * （後方互換）。新形式は { version: 2, tokens: { [host]: token } }。
 * 想定外の形・空トークンは無視する。
 */
export function parseStoredGitTokens(raw: unknown): GitTokensByHost {
  if (typeof raw === 'string') {
    return raw === '' ? {} : { [DEFAULT_GIT_TOKEN_HOST]: raw }
  }
  if (raw == null || typeof raw !== 'object') return {}
  const tokens = (raw as { tokens?: unknown }).tokens
  if (tokens == null || typeof tokens !== 'object') return {}
  const out: GitTokensByHost = {}
  for (const [host, token] of Object.entries(tokens)) {
    const normalized = normalizeGitHost(host)
    if (normalized !== '' && typeof token === 'string' && token !== '') {
      out[normalized] = token
    }
  }
  return out
}

/** ホスト別トークン表の保存形式（保存キー・場所は従来どおり）。 */
export function storedGitTokensValue(tokens: GitTokensByHost): {
  version: 2
  tokens: GitTokensByHost
} {
  return { version: 2, tokens }
}

/** 保存済みトークンのうち、送信先ホストに紐付けられたものだけを返す。 */
export function gitTokenForHost(
  tokens: GitTokensByHost,
  host: string
): string | null {
  return tokens[normalizeGitHost(host)] ?? null
}

/**
 * 環境変数トークンのうち、送信先ホストに紐付けられたものだけを返す。
 * GITHUB_TOKEN は github.com 専用。GIT_TOKEN は GIT_TOKEN_HOST で
 * 紐付け先を明示でき、未指定なら github.com 用として扱う。
 */
export function envGitTokenForHost(
  env: Record<string, string>,
  host: string
): string | null {
  const target = normalizeGitHost(host)
  const githubToken = env.GITHUB_TOKEN
  if (githubToken && target === DEFAULT_GIT_TOKEN_HOST) return githubToken
  const gitToken = env.GIT_TOKEN
  if (gitToken) {
    // GIT_TOKEN_HOST が指定されているのに不正なら、どこへも送らない
    const boundHost =
      env.GIT_TOKEN_HOST == null || env.GIT_TOKEN_HOST.trim() === ''
        ? DEFAULT_GIT_TOKEN_HOST
        : parseGitTokenHostInput(env.GIT_TOKEN_HOST)
    if (boundHost != null && target === boundHost) return gitToken
  }
  return null
}
