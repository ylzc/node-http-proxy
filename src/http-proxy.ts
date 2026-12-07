import { createServer, type IncomingMessage, type ServerResponse, type Server } from 'node:http'
import { createServer as createSecureServer } from 'node:https'
import type { Socket } from 'node:net'
import { isDeepStrictEqual } from 'node:util'
import { EventEmitter } from 'eventemitter3'
import { Agent, type Dispatcher } from 'undici'
import { resolveTarget } from './common.js'
import * as web from './passes/web-incoming.js'
import * as ws from './passes/ws-incoming.js'
import type {
  ErrorCallback,
  ProxyOptions,
  ResolvedOptions,
  Target,
  WebPass,
  WsPass,
} from './types.js'

export type { ProxyOptions, Target, ErrorCallback } from './types.js'

const poolDefaults = {
  connections: 128,
  pipelining: 1,
  allowH2: false,
  headersTimeout: 0,
  bodyTimeout: 0,
}
let warnedLegacyTransport = false

export class ProxyServer extends EventEmitter {
  static createProxyServer = createProxyServer
  static createServer = createProxyServer
  static createProxy = createProxyServer
  options: ProxyOptions
  webPasses: WebPass[] = [web.deleteLength, web.timeout, web.XHeaders, web.stream]
  wsPasses: WsPass[] = [ws.checkMethodAndHeader, ws.XHeaders, ws.stream]
  _server: Server | null = null
  #agent?: Agent
  #configuredAgents: { settings: Agent.Options; agent: Agent }[] = []

  constructor(options: ProxyOptions = {}) {
    super()
    if (!warnedLegacyTransport && (options.agent !== undefined || options.undici === false)) {
      warnedLegacyTransport = true
      process.emitWarning(
        'The agent and undici: false options are ignored. Upstream requests use undici. Supply a Dispatcher with the undici option to configure pooling.',
        { code: 'IJS_PROXY_LEGACY_TRANSPORT' },
      )
    }
    this.options = options
    this.options.prependPath ??= true
    this.on('error', this.onError, this)
  }

  onError(error: Error) {
    if (this.listenerCount('error') === 1) throw error
  }

  /** @internal Select a pool without sharing sockets between different TLS or bind settings. */
  getDispatcher(options: ResolvedOptions = {}, target: Target = {}): Dispatcher {
    if (options.undici) return options.undici
    if (!(
      options.localAddress ||
      target.socketPath ||
      options.secure === false ||
      options.ca ||
      target.ca ||
      target.cert ||
      target.key ||
      target.pfx ||
      target.ciphers ||
      target.secureProtocol ||
      target.passphrase
    )) {
      return (this.#agent ??= new Agent(poolDefaults))
    }
    const settings = {
      localAddress: options.localAddress,
      socketPath: target.socketPath,
      connect: {
        rejectUnauthorized: options.secure !== false,
        ca: options.ca ?? target.ca,
        key: target.key,
        cert: target.cert,
        pfx: target.pfx,
        passphrase: target.passphrase,
        ciphers: target.ciphers,
        secureProtocol: target.secureProtocol,
      },
    }
    const cached = this.#configuredAgents.find((entry) =>
      isDeepStrictEqual(entry.settings, settings),
    )
    if (cached) return cached.agent
    const agent = new Agent({ ...poolDefaults, ...settings })
    this.#configuredAgents.push({ settings, agent })
    return agent
  }

  #resolve(overrides?: ProxyOptions) {
    const options = overrides
      ? { ...this.options, ...overrides, undici: overrides.undici || this.options.undici }
      : this.options
    if (typeof options.target === 'string' || options.target instanceof URL)
      options.target = resolveTarget(options.target)
    if (typeof options.forward === 'string' || options.forward instanceof URL)
      options.forward = resolveTarget(options.forward)
    return options as ResolvedOptions
  }

  web(
    req: IncomingMessage,
    res: ServerResponse,
    overrides?: ProxyOptions | ErrorCallback,
    callback?: ErrorCallback,
  ) {
    const options = this.#resolve(typeof overrides === 'function' ? undefined : overrides)
    if (!options.target && !options.forward) {
      this.emit('error', new Error('Must provide a proper URL as target'))
      return
    }
    for (const pass of this.webPasses) {
      if (
        pass(
          req,
          res,
          options,
          undefined,
          this,
          typeof overrides === 'function' ? overrides : callback,
        )
      )
        break
    }
  }
  proxyRequest = this.web

  ws(
    req: IncomingMessage,
    socket: Socket,
    headOrOptions?: Buffer | ProxyOptions | ErrorCallback<Socket>,
    optionsOrCallback?: ProxyOptions | ErrorCallback<Socket>,
    callback?: ErrorCallback<Socket>,
  ) {
    const head = Buffer.isBuffer(headOrOptions) ? headOrOptions : undefined
    const overrides =
      typeof optionsOrCallback === 'object'
        ? optionsOrCallback
        : !Buffer.isBuffer(headOrOptions) && typeof headOrOptions === 'object'
          ? headOrOptions
          : undefined
    const onError =
      typeof optionsOrCallback === 'function'
        ? optionsOrCallback
        : typeof headOrOptions === 'function'
          ? headOrOptions
          : callback
    const options = this.#resolve(overrides)
    if (!options.target) {
      this.emit('error', new Error('Must provide a proper URL as target'))
      return
    }
    for (const pass of this.wsPasses) {
      if (pass(req, socket, options, head, this, onError)) break
    }
  }
  proxyWebsocketRequest = this.ws

  listen(port: number, hostname?: string) {
    const handler = (req: IncomingMessage, res: ServerResponse) => this.web(req, res)
    const server = this.options.ssl
      ? createSecureServer(this.options.ssl, handler)
      : createServer(handler)
    this._server = server
    if (this.options.ws)
      server.on('upgrade', (req, socket, head) => this.ws(req, socket as Socket, head))
    server.listen(port, hostname)
    return this
  }

  close(callback?: (error?: Error) => void) {
    const server = this._server
    const finish = (error?: Error) => {
      if (this._server === server) this._server = null
      const agents = this.#configuredAgents.splice(0).map((entry) => entry.agent)
      if (this.#agent) agents.push(this.#agent)
      this.#agent = undefined
      void Promise.all(agents.map((agent) => agent.close())).then(
        () => callback?.(error),
        (err) => callback?.(err),
      )
    }
    if (server) server.close(finish)
    else finish()
  }

  before(type: 'web', passName: string, callback: WebPass): void
  before(type: 'ws', passName: string, callback: WsPass): void
  before(type: 'web' | 'ws', passName: string, callback: WebPass | WsPass) {
    this.#insert(type, passName, callback, 0)
  }
  after(type: 'web', passName: string, callback: WebPass): void
  after(type: 'ws', passName: string, callback: WsPass): void
  after(type: 'web' | 'ws', passName: string, callback: WebPass | WsPass) {
    this.#insert(type, passName, callback, 1)
  }
  #insert(type: 'web' | 'ws', name: string, callback: WebPass | WsPass, offset: number) {
    if (type !== 'web' && type !== 'ws') throw new Error('type must be `web` or `ws`')
    const passes: (WebPass | WsPass)[] = type === 'ws' ? this.wsPasses : this.webPasses
    const index = passes.findIndex((pass) => pass.name === name)
    if (index < 0) throw new Error('No such pass')
    passes.splice(index + offset, 0, callback)
  }
}

export function createProxyServer(options?: ProxyOptions) {
  return new ProxyServer(options)
}
export {
  createProxyServer as createServer,
  createProxyServer as createProxy,
  ProxyServer as default,
  ProxyServer as 'module.exports',
}
