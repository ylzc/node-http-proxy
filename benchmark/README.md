# HTTP proxy benchmark

Run on Node.js 24 from the repository root.

```sh
npm ci
npm run benchmark
```

The runner starts one Node HTTP upstream, Express 5 with the local build of node-http-proxy, and Fastify with the published @fastify/http-proxy plugin. Each server and the autocannon load generator runs in its own process on loopback. Both proxies use their default undici pools. The upstream returns the same 12-byte body for every GET. Each sample checks the response body, status and transport errors.

The repository declares undici `^8`. A scoped npm override makes @fastify/reply-from use that same dependency. Run `npm ci` to reproduce the shared version in the lockfile and `npm ls undici` to check both dependency paths.

The default workload uses 64 keep-alive clients, pipeline depth 1, a 3-second warm-up per stack and three 10-second measurements per stack. The runner alternates the measurement order across rounds and prints requests per second, p99 latency, and the ratio of median throughputs. Override the settings for longer measurements.

```sh
CONNECTIONS=100 WARMUP=10 DURATION=30 ROUNDS=5 npm run benchmark
```

## Sample run

Node.js 24.22.3 on Linux x64 with a four-CPU quota, using the default workload and the versions in the lockfile. Both the local node-http-proxy build and Fastify's @fastify/reply-from 12.9.2 used undici 8.14.1.

| Stack | Round 1 req/s | Round 2 req/s | Round 3 req/s | Median req/s | Median of round p99 latencies |
| --- | ---: | ---: | ---: | ---: | ---: |
| Express 5.3.0 + local node-http-proxy | 22,273 | 19,628 | 20,606 | 20,606 | 5 ms |
| Fastify 5.12.8 + @fastify/http-proxy 11.7.2 | 13,046 | 12,388 | 12,985 | 12,985 | 15 ms |

The ratio of median throughput was 1.59 for this loopback GET workload. All six measured samples passed the status, body, timeout and error checks.
