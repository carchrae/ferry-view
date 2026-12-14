import dns from 'node:dns/promises'
import net from 'node:net'
import tls from 'node:tls'
import { logger } from 'firebase-functions/logger'

// Network diagnostics for a camera the server can't fetch.
//
// "fetch failed" says nothing about WHERE it failed, and the failure can't be
// reproduced from anywhere else: in the 2026-12-10 outage the community cam
// answered every other network on earth and hung for this function alone. So
// when a capture loses all its samples, probe each layer separately from
// inside the function — DNS, TCP on 443 and 80, the TLS handshake, HTTP with
// and without a browser user agent — and log the lot as one structured entry,
// together with the address our requests leave from (what the camera's host
// would need to find us in their firewall log, or to allow us).
//
// Throttled per host per instance, and only ever run after a capture has
// already failed, so a healthy camera costs nothing.

export const DIAGNOSE_EVERY_MS = 30 * 60 * 1000
const PROBE_TIMEOUT_MS = 8000
const BROWSER_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36'
// Answers with the caller's public address as plain text.
const EGRESS_IP_URL = 'https://checkip.amazonaws.com'

// Names this function instance in the log, so "the address changed" can be
// told apart from "the same instance, same address, stopped getting through".
const INSTANCE = Math.random().toString(36).slice(2, 8)
export const REACHED_EVERY_MS = 6 * 60 * 60 * 1000

const lastRun = new Map()
const lastReached = new Map()
export function _resetDiagnoseThrottle() {
  lastRun.clear()
  lastReached.clear()
}

async function egressIp() {
  const res = await fetch(EGRESS_IP_URL, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) })
  return (await res.text()).trim()
}

// Everything an error (and its cause chain) will say, flattened: Node's fetch
// hides the useful part on `cause`, and a multi-address connect failure hides
// each attempt inside an AggregateError.
export function describeError(e, depth = 0) {
  if (!e) return null
  const out = { message: e.message || String(e) }
  for (const k of ['name', 'code', 'errno', 'syscall', 'hostname', 'address', 'port']) {
    if (e[k] != null && !(k === 'name' && e[k] === 'Error')) out[k] = e[k]
  }
  if (Array.isArray(e.errors) && depth < 2) {
    out.errors = e.errors.map((x) => describeError(x, depth + 1))
  }
  if (e.cause && depth < 3) out.cause = describeError(e.cause, depth + 1)
  return out
}

async function timed(fn) {
  const t0 = Date.now()
  try {
    const result = await fn()
    return { ok: true, ms: Date.now() - t0, ...result }
  } catch (e) {
    return { ok: false, ms: Date.now() - t0, error: describeError(e) }
  }
}

function tcpProbe(host, port) {
  return timed(
    () =>
      new Promise((resolve, reject) => {
        const socket = net.connect({ host, port })
        socket.setTimeout(PROBE_TIMEOUT_MS, () => {
          socket.destroy()
          reject(Object.assign(new Error('TCP connect timed out'), { code: 'PROBE_TIMEOUT' }))
        })
        socket.once('connect', () => {
          const remote = socket.remoteAddress
          const local = socket.localAddress
          socket.destroy()
          resolve({ remote, local })
        })
        socket.once('error', reject)
      }),
  )
}

function tlsProbe(host) {
  return timed(
    () =>
      new Promise((resolve, reject) => {
        const socket = tls.connect({ host, port: 443, servername: host })
        socket.setTimeout(PROBE_TIMEOUT_MS, () => {
          socket.destroy()
          reject(Object.assign(new Error('TLS handshake timed out'), { code: 'PROBE_TIMEOUT' }))
        })
        socket.once('secureConnect', () => {
          const info = {
            protocol: socket.getProtocol(),
            authorized: socket.authorized,
            certValidTo: socket.getPeerCertificate()?.valid_to ?? null,
          }
          socket.destroy()
          resolve(info)
        })
        socket.once('error', reject)
      }),
  )
}

function httpProbe(url, headers = {}) {
  return timed(async () => {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) })
    const body = Buffer.from(await res.arrayBuffer())
    return {
      status: res.status,
      bytes: body.length,
      contentType: res.headers.get('content-type'),
      server: res.headers.get('server'),
      // A block page is short text; a frame is a few hundred KB of JPEG.
      ...(res.ok ? {} : { bodyStart: body.subarray(0, 200).toString('utf8') }),
    }
  })
}

export async function diagnoseUnreachable(url, { relayUrl = null } = {}) {
  const { hostname, pathname } = new URL(url)
  const [dnsResult, tcp443, tcp80, tlsResult, https, httpsBrowserUa, http, egress, relay] =
    await Promise.all([
      timed(async () => ({ addresses: await dns.lookup(hostname, { all: true }) })),
      tcpProbe(hostname, 443),
      tcpProbe(hostname, 80),
      tlsProbe(hostname),
      httpProbe(url),
      httpProbe(url, { 'user-agent': BROWSER_UA }),
      httpProbe(`http://${hostname}${pathname}`),
      timed(async () => ({ ip: await egressIp() })),
      // Can the fallback see the camera? (Asked even when it isn't needed.)
      relayUrl ? httpProbe(relayUrl) : null,
    ])
  return {
    url,
    egressIp: egress.ok ? egress.ip : egress,
    instance: INSTANCE,
    region: process.env.FUNCTION_REGION || process.env.K_REVISION || null,
    node: process.version,
    dns: dnsResult,
    tcp443,
    tcp80,
    tls: tlsResult,
    https,
    httpsBrowserUa,
    http,
    ...(relay ? { relay: { url: relayUrl, ...relay } } : {}),
  }
}

// One line a person can read in `firebase functions:log`, ahead of the full
// structured entry: which layers got through.
export function summarise(d) {
  // Prefer the innermost cause's code (UND_ERR_CONNECT_TIMEOUT, ECONNRESET…);
  // an abort's numeric DOMException code says nothing, so fall back to names.
  const why = (e) => {
    let inner = e
    while (inner?.cause) inner = inner.cause
    for (const x of [inner, e]) if (typeof x?.code === 'string') return x.code
    return inner?.name || e?.name || e?.message || 'error'
  }
  const mark = (p) => (p.ok ? `ok ${p.ms}ms` : `FAILED ${why(p.error)} ${p.ms}ms`)
  const http = (p) => (p.ok ? `HTTP ${p.status} ${p.bytes}B ${p.ms}ms` : mark(p))
  const addrs = d.dns.ok ? d.dns.addresses.map((a) => a.address).join(',') : mark(d.dns)
  return (
    `Webcam fetch diagnostics for ${d.url} from ${typeof d.egressIp === 'string' ? d.egressIp : 'unknown address'}` +
    `${d.instance ? ` (instance ${d.instance})` : ''}: ` +
    `dns ${addrs} · tcp443 ${mark(d.tcp443)} · tcp80 ${mark(d.tcp80)} · tls ${mark(d.tls)} · ` +
    `https ${http(d.https)} · https+browserUA ${http(d.httpsBrowserUa)} · http ${http(d.http)}` +
    (d.relay ? ` · relay ${http(d.relay)}${d.relay.ok ? ` ${d.relay.contentType}` : ''}` : '')
  )
}

// Called when a capture lost every sample. Only inside a deployed function
// (K_SERVICE): tests and local scripts must not open sockets. Never throws.
export async function maybeDiagnoseUnreachable(url, { relayUrl = null, now = Date.now() } = {}) {
  if (!process.env.K_SERVICE) return null
  let host
  try {
    host = new URL(url).hostname
  } catch {
    return null
  }
  if (now - (lastRun.get(host) ?? -Infinity) < DIAGNOSE_EVERY_MS) return null
  lastRun.set(host, now)
  try {
    const d = await diagnoseUnreachable(url, { relayUrl })
    logger.warn(summarise(d))
    logger.warn('Webcam fetch diagnostics (detail)', d)
    return d
  } catch (e) {
    logger.warn('Webcam fetch diagnostics failed:', e.message)
    return null
  }
}

// The other half of the evidence: which address a capture that WORKED left
// from. The 2026-12-14 failures all came from one address, but nothing had
// recorded the address in use while captures were succeeding the evening
// before — so "we were moved onto a blocked address" and "our address got
// blocked" looked identical. Logged on an instance's first good capture per
// host and every six hours after; deployed functions only; never throws.
// Callers don't await it.
export async function noteReachable(url, now = Date.now()) {
  if (!process.env.K_SERVICE) return null
  try {
    const host = new URL(url).hostname
    if (now - (lastReached.get(host) ?? -Infinity) < REACHED_EVERY_MS) return null
    lastReached.set(host, now)
    // A good capture after a diagnosed failure: let the next failure be
    // diagnosed straight away rather than up to 30 minutes later.
    lastRun.delete(host)
    const ip = await egressIp().catch(() => 'unknown address')
    const line = `Webcam fetch ok for ${url} from ${ip} (instance ${INSTANCE})`
    logger.log(line)
    return line
  } catch (e) {
    logger.warn('Webcam reachable note failed:', e.message)
    return null
  }
}
