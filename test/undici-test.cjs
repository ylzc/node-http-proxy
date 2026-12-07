const assert = require('node:assert/strict')
const { once } = require('node:events')
const http = require('node:http')
const { buffer } = require('node:stream/consumers')
const { mock } = require('node:test')
const { Pool } = require('undici')
const ProxyServer = require('..')

describe('undici HTTP transport', function () {
  let servers, proxy
  async function listen(handler) {
    const server = http.createServer(handler).listen(0, '127.0.0.1')
    servers.push(server)
    await once(server, 'listening')
    return 'http://127.0.0.1:' + server.address().port
  }
  async function start(target, opts) {
    proxy = new ProxyServer({ target, ...opts })
    return listen((req, res) =>
      proxy.web(req, res, (err) => {
        res.statusCode = 502
        res.end(err.message)
      }),
    )
  }
  beforeEach(() => {
    servers = []
    proxy = undefined
  })
  afterEach(async () => {
    for (const server of servers) {
      server.closeAllConnections()
      server.close()
    }
    if (proxy) await new Promise((resolve) => proxy.close(resolve))
  })

  it('warns once at construction for legacy transport options and stays silent during requests', async () => {
    // Load fresh module state so the assertion is independent of other proxy suites.
    const { ProxyServer: FreshProxy } = await import('../dist/http-proxy.js?startup-warning')
    const target = await listen((_req, res) => res.end('ok'))
    const legacy = { agent: new http.Agent(), undici: false }
    const nativeRequest = mock.method(legacy.agent, 'addRequest')
    const warning = mock.method(process, 'emitWarning', () => {})
    try {
      proxy = new FreshProxy({ target })
      const url = await listen((req, res) => proxy.web(req, res, legacy))
      for (let i = 0; i < 2; i++) {
        const [res] = await once(http.get(url), 'response')
        assert.equal((await buffer(res)).toString(), 'ok')
      }
      assert.equal(warning.mock.callCount(), 0)
      await new Promise((resolve) => proxy.close(resolve))

      proxy = new FreshProxy({ target, agent: legacy.agent })
      assert.equal(warning.mock.callCount(), 1)
      assert.equal(warning.mock.calls[0].arguments[1].code, 'IJS_PROXY_LEGACY_TRANSPORT')
      for (const options of [{ undici: false }, legacy]) {
        const other = new FreshProxy(options)
        await new Promise((resolve) => other.close(resolve))
        const [res] = await once(http.get(url), 'response')
        assert.equal((await buffer(res)).toString(), 'ok')
      }
      assert.equal(warning.mock.callCount(), 1)
      assert.equal(nativeRequest.mock.callCount(), 0)
    } finally {
      warning.mock.restore()
      nativeRequest.mock.restore()
      legacy.agent.destroy()
    }
  })

  it('streams a chunked upload to both the target and the forward destination', async () => {
    const mirrored = Promise.withResolvers()
    const forward = await listen(async (req, res) => {
      req.pipe(res)
      mirrored.resolve(await buffer(req))
    })
    const target = await listen((req, res) => req.pipe(res))
    const url = await start(target, { forward })
    const req = http.request(url, { method: 'POST' })
    const response = once(req, 'response')
    req.write('first')
    const [res] = await response
    const echoed = buffer(res)
    const last = Buffer.alloc(256 * 1024, 120)
    req.end(last)
    const expected = Buffer.concat([Buffer.from('first'), last])
    assert.deepEqual(await echoed, expected)
    assert.deepEqual(await mirrored.promise, expected)
  })

  it('forwards a rejected WebSocket handshake and its HTTP body', async () => {
    const target = await listen((_req, res) => {
      res.writeHead(403, { 'x-reason': 'forbidden' })
      res.write('access ')
      res.end('denied')
    })
    proxy = new ProxyServer({ target, ws: true }).listen(0, '127.0.0.1')
    await once(proxy._server, 'listening')
    const [res] = await once(
      http.get({
        host: '127.0.0.1',
        port: proxy._server.address().port,
        headers: { connection: 'upgrade', upgrade: 'websocket' },
      }),
      'response',
    )
    assert.equal(res.statusCode, 403)
    assert.equal(res.headers['x-reason'], 'forbidden')
    assert.equal((await buffer(res)).toString(), 'access denied')
  })

  it('uses a caller-owned dispatcher for redirects and response hooks', async () => {
    const target = await listen((req, res) => {
      if (req.url === '/') res.writeHead(302, { location: '/final' })
      res.end(req.headers['x-proxy'])
    })
    const pool = new Pool(target)
    try {
      // Only the supplied Pool can route this origin to the local server.
      proxy = new ProxyServer({
        target: 'http://upstream.invalid',
        undici: pool,
        followRedirects: true,
      })
      const url = await listen((req, res) => proxy.web(req, res, { undici: false }))
      proxy.on('proxyReq', (request) => {
        request.headers['x-proxy'] = 'forwarded'
      })
      proxy.on('proxyRes', (response) => {
        response.headers['x-final'] = 'yes'
      })
      const [res] = await once(http.get(url), 'response')
      assert.equal(res.statusCode, 200)
      assert.equal(res.headers['x-final'], 'yes')
      assert.equal((await buffer(res)).toString(), 'forwarded')
    } finally {
      await pool.destroy()
    }
  })

  it('reuses upstream sockets across independent downstream connections', async () => {
    const sockets = new Set()
    const target = await listen((req, res) => {
      sockets.add(req.socket.remotePort)
      res.end(req.url)
    })
    const url = await start(new URL('/base', target))
    for (let n = 0; n < 6; n++) {
      const [res] = await once(http.get(url + '/items?a=//b', { agent: false }), 'response')
      assert.equal((await buffer(res)).toString(), '/base/items?a=//b')
    }
    assert.ok(sockets.size <= 2, 'got ' + sockets.size + ' distinct upstream connections')
  })

  it('preserves the status message and cookies, and strips hop headers on both hops', async () => {
    const target = await listen((req, res) => {
      assert.equal(req.headers['x-local'], undefined)
      assert.equal(req.headers['x-number'], '42')
      res.writeHead(201, 'Stored here', {
        Connection: 'keep-alive, X-Upstream-Only',
        'X-Upstream-Only': 'local',
        'Set-Cookie': ['a=1; Path=/old', 'b=2; Path=/old'],
        Location: target + '/created',
      })
      res.end('created')
    })
    const url = await start(target, {
      headers: { 'X-Number': 42 },
      autoRewrite: true,
      cookiePathRewrite: { '/old': '/new' },
    })
    const [res] = await once(
      http.get(url, { headers: { Connection: 'X-Local', 'X-Local': 'local' } }),
      'response',
    )
    assert.equal(res.statusCode, 201)
    assert.equal(res.statusMessage, 'Stored here')
    assert.equal(res.headers.location, url + '/created')
    assert.equal(res.headers['x-upstream-only'], undefined)
    assert.deepEqual(res.headers['set-cookie'], ['a=1; Path=/new', 'b=2; Path=/new'])
    assert.equal((await buffer(res)).toString(), 'created')
  })

  it('streams a chunked DELETE body and response before upload completion', async () => {
    const target = await listen((req, res) => req.pipe(res))
    const url = await start(target)
    const req = http.request(url, { method: 'DELETE', headers: { 'transfer-encoding': 'chunked' } })
    const response = once(req, 'response')
    req.write('first')
    const [res] = await response
    const first = await once(res, 'data')
    assert.equal(first[0].toString(), 'first')
    res.pause()
    const rest = Buffer.alloc(512 * 1024, 120)
    req.end(rest)
    assert.deepEqual(await buffer(res), rest)
  })

  it('releases a streaming upstream on client disconnect and leaves a caller-owned pool usable', async () => {
    let resolveClosed
    const closed = new Promise((resolve) => {
      resolveClosed = resolve
    })
    const target = await listen((req, res) => {
      if (req.url === '/stream') {
        res.on('close', resolveClosed)
        res.write('ready')
      } else res.end('ok')
    })
    const pool = new Pool(target, { connections: 1 })
    try {
      const url = await start(target, { undici: pool })
      const [res] = await once(http.get(url + '/stream'), 'response')
      res.destroy()
      await closed
      await new Promise((resolve) => proxy.close(resolve))
      const reply = await pool.request({ path: '/', method: 'GET' })
      assert.equal(await reply.body.text(), 'ok')
    } finally {
      await pool.destroy()
    }
  })
})
