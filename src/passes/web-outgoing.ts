import type { IncomingMessage, ServerResponse } from 'node:http'
import { authority, resolveTarget } from '../common.js'
import type { CookieRewrite, ProxyOptions, ResponseHead } from '../types.js'

const redirectCodes = new Set([201, 301, 302, 307, 308])
export function setRedirectHostRewrite(
  req: IncomingMessage,
  _res: ServerResponse,
  upstream: ResponseHead,
  options: ProxyOptions,
) {
  if (
    !(options.hostRewrite || options.autoRewrite || options.protocolRewrite) ||
    !redirectCodes.has(upstream.statusCode!)
  )
    return
  const location = upstream.headers.location && URL.parse(upstream.headers.location)
  if (!location || location.host !== authority(resolveTarget(options.target)!)) return
  if (options.hostRewrite || options.autoRewrite) {
    location.port = ''
    location.host = options.hostRewrite || req.headers.host || ''
  }
  if (options.protocolRewrite) location.protocol = options.protocolRewrite
  upstream.headers.location = location.href
}

function rewriteCookie(cookie: string, property: 'domain' | 'path', config?: CookieRewrite) {
  if (config === undefined) return cookie
  const pattern = property === 'domain' ? /(;\s*domain=)([^;]+)/i : /(;\s*path=)([^;]+)/i
  return cookie.replace(pattern, (match, prefix, value) => {
    if (typeof config === 'string') return config ? prefix + config : ''
    const key = Object.hasOwn(config, value) ? value : '*'
    if (!Object.hasOwn(config, key)) return match
    return config[key] ? prefix + config[key] : ''
  })
}

export function writeHeaders(
  _req: IncomingMessage,
  res: ServerResponse,
  upstream: ResponseHead,
  options: ProxyOptions,
) {
  const casing: Record<string, string> = Object.create(null)
  const raw = options.preserveHeaderKeyCase && upstream.rawHeaders
  if (raw) {
    for (let i = 0; i < raw.length; i += 2) casing[raw[i].toLowerCase()] = raw[i]
  }
  for (const key of Object.keys(upstream.headers)) {
    let value = upstream.headers[key]
    if (value === undefined) continue
    if (
      key === 'set-cookie' &&
      (options.cookieDomainRewrite !== undefined || options.cookiePathRewrite !== undefined)
    ) {
      const rewrite = (v: string) =>
        rewriteCookie(
          rewriteCookie(v, 'domain', options.cookieDomainRewrite),
          'path',
          options.cookiePathRewrite,
        )
      value = Array.isArray(value) ? value.map(rewrite) : rewrite(value)
    }
    res.setHeader(casing[key] || key, value)
  }
}
