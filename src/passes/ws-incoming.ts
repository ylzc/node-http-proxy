import type { IncomingHttpHeaders, IncomingMessage } from 'node:http'
import { Socket } from 'node:net'
import type { Dispatcher } from 'undici'
import { forwardedHeaders, hasEncryptedConnection, setupSocket } from '../common.js'
import { buildRequest, stripHopHeaders, proxyError } from '../undici.js'
import type { ResolvedOptions, WsPass } from '../types.js'

export function checkMethodAndHeader(req: IncomingMessage, socket: Socket) {
  if (req.method !== 'GET' || req.headers.upgrade?.toLowerCase() !== 'websocket') {
    socket.destroy()
    return true
  }
}

export function XHeaders(req: IncomingMessage, _socket: Socket, options: ResolvedOptions) {
  if (options.xfwd) forwardedHeaders(req, hasEncryptedConnection(req) ? 'wss' : 'ws')
}

function httpHead(status: string, headers: IncomingHttpHeaders) {
  const lines = [status]
  for (const [key, value] of Object.entries(headers)) {
    for (const item of Array.isArray(value) ? value : [value]) lines.push(key + ': ' + item)
  }
  return lines.join('\r\n') + '\r\n\r\n'
}

export const stream: WsPass = function stream(req, socket, options, head, server, callback) {
  setupSocket(socket)
  if (head?.length) socket.unshift(head)
  const target = options.target!
  let controller: Dispatcher.DispatchController | undefined
  const resume = () => controller?.resume()
  const cancel = () => controller?.abort(new Error('downstream socket closed'))
  const cleanup = () => {
    socket.off('close', cancel)
    socket.off('drain', resume)
    socket.off('error', cancel)
  }
  const onError = (cause: Error) => {
    cleanup()
    if (socket.destroyed) return
    socket.end()
    const error = proxyError(cause)
    if (callback) callback(error, req, socket)
    else server.emit('error', error, req, socket)
  }
  socket.once('close', cancel)
  socket.once('error', cancel)
  try {
    const request = { ...buildRequest(req, options, target), upgrade: 'websocket', allowH2: false }
    server.emit('proxyReqWs', request, req, socket, options, head)
    server.getDispatcher(options, target).dispatch(request, {
      onRequestStart(current) {
        controller = current
        if (socket.destroyed) cancel()
      },
      onRequestUpgrade(_current, statusCode, headers, upstream) {
        cleanup()
        if (socket.destroyed) {
          upstream.destroy()
          return
        }
        if (upstream instanceof Socket) setupSocket(upstream)
        upstream.on('error', onError)
        socket.on('error', () => upstream.destroy())
        socket.once('close', () => upstream.destroy())
        upstream.once('close', () => {
          socket.end()
          server.emit('close', { statusCode, headers }, upstream, Buffer.alloc(0))
        })
        socket.write(httpHead('HTTP/1.1 101 Switching Protocols', headers), 'latin1')
        upstream.pipe(socket).pipe(upstream)
        server.emit('open', upstream)
        server.emit('proxySocket', upstream)
      },
      // A server may reject the handshake with a regular HTTP response.
      onResponseStart(_current, code, headers, reason) {
        if (code < 200) return
        stripHopHeaders(headers)
        headers.connection = 'close'
        socket.write(httpHead(`HTTP/1.1 ${code} ${reason || ''}`, headers), 'latin1')
      },
      onResponseData(current, chunk) {
        if (!socket.write(chunk)) {
          current.pause()
          socket.once('drain', resume)
        }
      },
      onResponseEnd() {
        cleanup()
        socket.end()
      },
      onResponseError(_current, err) {
        onError(err)
      },
    })
  } catch (error) {
    onError(error as Error)
  }
}
