import type { IncomingMessage, ServerResponse } from 'node:http'
import { PassThrough, type Readable } from 'node:stream'
import { finished } from 'node:stream/promises'
import { forwardedHeaders, hasEncryptedConnection } from '../common.js'
import { buildRequest, dispatch, proxyError, redirect } from '../undici.js'
import type { WebPass, ResolvedOptions } from '../types.js'

export function deleteLength(req: IncomingMessage) {
  if (
    (req.method === 'DELETE' || req.method === 'OPTIONS') &&
    !req.headers['content-length'] &&
    !req.headers['transfer-encoding']
  ) {
    req.headers['content-length'] = '0'
  }
}

export function timeout(req: IncomingMessage, _res: ServerResponse, options: ResolvedOptions) {
  if (options.timeout) req.socket.setTimeout(options.timeout)
}

export function XHeaders(
  req: IncomingMessage & { isSpdy?: boolean },
  _res: ServerResponse,
  options: ResolvedOptions,
) {
  if (!options.xfwd) return
  forwardedHeaders(req, req.isSpdy || hasEncryptedConnection(req) ? 'https' : 'http')
  req.headers['x-forwarded-host'] ||= req.headers.host || ''
}

// Each mirror must have its own readable cursor. pipe() applies backpressure to the shared source.
function branch(input: Readable) {
  const output = new PassThrough()
  const fail = (error: Error) => output.destroy(error)
  input.once('error', fail)
  output.on('error', () => {}) // The dispatcher reports the upload failure.
  output.once('close', () => {
    input.off('error', fail)
    input.unpipe(output)
  })
  return input.pipe(output)
}

export const stream: WebPass = function stream(req, res, options, _head, server, callback) {
  const { target, forward } = options
  server.emit('start', req, res, target || forward)
  const input =
    options.buffer ||
    (req.headers['transfer-encoding'] || Number(req.headers['content-length']) > 0 ? req : null)
  let body = input
  if (forward) {
    if (input && target) body = branch(input)
    const mirror = input && branch(input)
    const abort = new AbortController()
    const cancel = () => {
      if (!res.writableFinished) abort.abort()
    }
    res.once('close', cancel)
    const send = async () => {
      let dispatcher = server.getDispatcher(options, forward)
      if (options.followRedirects) dispatcher = dispatcher.compose(redirect)
      const response = await dispatcher.request({
        ...buildRequest(req, options, forward, mirror),
        signal: abort.signal,
      })
      await finished(response.body.resume(), { cleanup: true })
    }
    void send()
      .finally(() => {
        mirror?.destroy()
        res.off('close', cancel)
      })
      .catch((cause) => {
        const error = proxyError(cause)
        if (abort.signal.aborted) return
        if (callback) callback(error, req, res, forward)
        else server.emit('error', error, req, res, forward)
      })
    if (!target) return res.end()
  }
  if (target) dispatch(req, res, options, target, body, server, callback)
}
