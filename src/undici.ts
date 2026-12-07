import type {
  IncomingHttpHeaders,
  IncomingMessage,
  OutgoingHttpHeaders,
  ServerResponse,
} from 'node:http'
import { PassThrough, type Readable } from 'node:stream'
import { interceptors, type Dispatcher } from 'undici'
import { authority, isSSL, outgoingPath } from './common.js'
import type { ProxyServer } from './http-proxy.js'
import { setRedirectHostRewrite, writeHeaders } from './passes/web-outgoing.js'
import type { ErrorCallback, ResolvedOptions, ResponseHead, Target } from './types.js'

const hopHeaders = [
  'connection',
  'keep-alive',
  'proxy-connection',
  'transfer-encoding',
  'upgrade',
  'te',
  'trailer',
  'http2-settings',
  'proxy-authenticate',
  'proxy-authorization',
]

export function stripHopHeaders(headers: OutgoingHttpHeaders) {
  const connection = headers.connection
  if (connection && connection !== 'keep-alive' && connection !== 'close') {
    for (const token of String(connection).toLowerCase().split(',')) delete headers[token.trim()]
  }
  for (const key of hopHeaders) delete headers[key]
}

export function buildRequest(
  req: IncomingMessage,
  options: ResolvedOptions,
  target: Target,
  body: Readable | null = null,
) {
  const headers: IncomingHttpHeaders = { ...req.headers }
  for (const key in options.headers) {
    const value = options.headers[key]
    headers[key.toLowerCase()] = typeof value === 'number' ? String(value) : value
  }
  stripHopHeaders(headers)
  // Node's downstream server handles the 100-continue exchange on this hop.
  if (headers.expect?.toLowerCase() === '100-continue') delete headers.expect
  if (options.changeOrigin) headers.host = authority(target)
  if (options.auth && !headers.authorization)
    headers.authorization = 'Basic ' + Buffer.from(options.auth).toString('base64')
  const protocol = target.protocol || 'http:'
  if (!/^(?:https?|wss?):?$/.test(protocol))
    throw new TypeError('Unsupported upstream protocol: ' + protocol)
  const origin =
    (isSSL.test(protocol) ? 'https://' : 'http://') +
    authority(target, target.hostname || target.host || 'localhost')
  return {
    origin,
    path: outgoingPath(req, options, target) || '/',
    method: options.method || req.method || 'GET',
    headers,
    body,
    headersTimeout: options.proxyTimeout,
    bodyTimeout: options.proxyTimeout,
  }
}

export function proxyError(cause: NodeJS.ErrnoException) {
  if (
    cause.code === 'UND_ERR_SOCKET' ||
    cause.code === 'UND_ERR_HEADERS_TIMEOUT' ||
    cause.code === 'UND_ERR_BODY_TIMEOUT'
  ) {
    return Object.assign(new Error('socket hang up', { cause }), { code: 'ECONNRESET' })
  }
  return cause
}

export const redirect = interceptors.redirect({ maxRedirections: 21, throwOnMaxRedirect: true })

export function dispatch(
  req: IncomingMessage,
  res: ServerResponse,
  options: ResolvedOptions,
  target: Target,
  body: Readable | null,
  server: ProxyServer,
  callback?: ErrorCallback,
) {
  let controller: Dispatcher.DispatchController | undefined
  let stream: (PassThrough & ResponseHead) | undefined
  const resume = () => controller?.resume()
  const abort = () =>
    controller?.abort(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }))
  const cleanup = () => {
    req.off('error', abort)
    res.off('close', abort)
    const output = stream || res
    output.off('drain', resume)
    if (options.forward) body?.destroy()
  }
  const onError = (cause: NodeJS.ErrnoException) => {
    cleanup()
    const error = proxyError(cause)
    stream?.destroy(error)
    if (error.code === 'ECONNRESET' && (res.destroyed || req.socket.destroyed)) {
      server.emit('econnreset', error, req, res, target)
      return
    }
    if (res.headersSent) res.destroy(error)
    if (callback) callback(error, req, res, target)
    else server.emit('error', error, req, res, target)
  }
  req.once('error', abort)
  res.once('close', abort)
  try {
    const request = buildRequest(req, options, target, body)
    if (!req.headers.expect) server.emit('proxyReq', request, req, res, options)
    if (options.forward && request.body !== body) body?.destroy()
    let dispatcher = server.getDispatcher(options, target)
    if (options.followRedirects) dispatcher = dispatcher.compose(redirect)
    dispatcher.dispatch(request, {
      onRequestStart(current) {
        controller = current
        if (res.destroyed) abort()
      },
      onResponseStart(current, statusCode, responseHeaders, statusMessage) {
        if (statusCode < 200) return
        stripHopHeaders(responseHeaders)
        let head: ResponseHead = { statusCode, statusMessage, headers: responseHeaders }
        if (options.preserveHeaderKeyCase && Array.isArray(current.rawHeaders)) {
          head.rawHeaders = current.rawHeaders.map((h) =>
            typeof h === 'string' ? h : h.toString('latin1'),
          )
        }
        if (
          options.selfHandleResponse ||
          server.listenerCount('proxyRes') ||
          server.listenerCount('end')
        ) {
          stream = Object.assign(new PassThrough(), head)
          head = stream
          const response = stream
          stream.once('error', () => {}) // Transport errors are delivered via onError.
          stream.once('close', () => {
            if (!response.writableFinished) abort()
          })
          stream.once('end', () => server.emit('end', req, res, response))
          server.emit('proxyRes', stream, req, res)
        }
        if (options.selfHandleResponse) return
        if (!res.headersSent) {
          setRedirectHostRewrite(req, res, head, options)
          if (
            options.preserveHeaderKeyCase ||
            options.cookiePathRewrite !== undefined ||
            options.cookieDomainRewrite !== undefined
          ) {
            writeHeaders(req, res, head, options)
            res.writeHead(head.statusCode!, head.statusMessage)
          } else res.writeHead(head.statusCode!, head.statusMessage, head.headers)
        }
        if (stream) {
          if (res.writableEnded) stream.resume()
          else stream.pipe(res)
        }
      },
      onResponseData(current, chunk) {
        const output = stream || res
        if (!output.write(chunk)) {
          current.pause()
          output.once('drain', resume)
        }
      },
      onResponseEnd() {
        cleanup()
        if (stream) stream.end()
        else res.end()
      },
      onResponseError(_current, error) {
        onError(error)
      },
    })
  } catch (error) {
    onError(error as Error)
  }
}
