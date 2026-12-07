# HTTP proxy benchmark

Run on Node.js 24 from the repository root.

```sh
npm ci
npm run benchmark
```

The runner starts three proxies on loopback. Both Express 5 servers use the same middleware and `changeOrigin: true`. One loads the local build of `@ijs/http-proxy`. The other loads the original `http-proxy` from npm with a native HTTP keep-alive agent capped at 128 sockets, matching the local proxy's per-origin connection limit. The third proxy uses Fastify with the published `@fastify/http-proxy` plugin.

Each proxy, the shared Node HTTP upstream and the autocannon load generator run in separate processes. The upstream returns the same 12-byte body for every GET. Each sample checks the response body, status and transport errors.

The repository declares undici `^8.14.1`. A scoped npm override makes @fastify/reply-from use that same dependency. Run `npm ci` to reproduce the shared version in the lockfile and `npm ls undici` to check both dependency paths.

The default workload uses 64 keep-alive clients, pipeline depth 1, a 3-second warm-up per stack and three 10-second measurements per stack. Each stack runs first, second and third once. The runner prints requests per second and p99 latency for every sample and compares the local proxy's median throughput to each baseline. Override the settings for longer measurements.

```sh
CONNECTIONS=100 WARMUP=10 DURATION=30 ROUNDS=5 npm run benchmark
```

## Sample run

Measured on 2026-12-07 with Node.js 24.22.3 on Linux x64, a four-CPU quota, the default workload and the versions in the lockfile. Both `@ijs/http-proxy` and Fastify's `@fastify/reply-from` 12.9.2 used undici 8.14.1. The original `http-proxy` 1.18.1 used Node's HTTP client.

| Stack | Round 1 req/s | Round 2 req/s | Round 3 req/s | Median req/s | Median of round p99 latencies |
| --- | ---: | ---: | ---: | ---: | ---: |
| Express 5.3.0 + local @ijs/http-proxy | 19,569 | 20,878 | 21,031 | 20,878 | 6 ms |
| Express 5.3.0 + original http-proxy 1.18.1 | 9,690 | 10,148 | 9,531 | 9,690 | 12 ms |
| Fastify 5.12.8 + @fastify/http-proxy 11.7.2 | 12,409 | 12,443 | 12,435 | 12,435 | 15 ms |

On this loopback GET workload, the median throughput of `@ijs/http-proxy` was 2.15× that of the original `http-proxy` on Express and 1.68× that of the Fastify stack. All nine measured samples passed the status, body, timeout and error checks.
