import { Agent, createServer } from 'node:http'
import { once } from 'node:events'

const [stack, upstream] = process.argv.slice(2)
const listen = { host: '127.0.0.1', port: 0 }
let server

switch (stack) {
  case 'upstream':
    server = createServer((_req, res) => res.end('Hello world!')).listen(listen)
    break
  case '@ijs/http-proxy':
  case 'http-proxy': {
    const { default: express } = await import('express')
    const options = { target: upstream, changeOrigin: true }
    const original = stack === 'http-proxy'
    if (original) options.agent = new Agent({ keepAlive: true, maxSockets: 128 })
    const { default: httpProxy } = original
      ? await import('http-proxy')
      : await import('../dist/http-proxy.js')
    const proxy = httpProxy.createProxyServer(options)
    const app = express()
    app.disable('x-powered-by')
    app.use((req, res, next) => proxy.web(req, res, next))
    server = app.listen(listen)
    break
  }
  case '@fastify/http-proxy': {
    const { default: Fastify } = await import('fastify')
    const { default: httpProxy } = await import('@fastify/http-proxy')
    const app = Fastify({ logger: false })
    await app.register(httpProxy, { upstream })
    await app.listen(listen)
    server = app.server
    break
  }
  default:
    throw new Error('Unknown benchmark server: ' + stack)
}
if (!server.listening) await once(server, 'listening')
process.send('http://127.0.0.1:' + server.address().port)
process.once('disconnect', () => process.exit(0))
