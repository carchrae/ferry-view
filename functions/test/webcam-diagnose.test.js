import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('firebase-functions/logger', () => ({
  logger: { log: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))

const { describeError, summarise, maybeDiagnoseUnreachable, noteReachable, _resetDiagnoseThrottle } =
  await import('../lib/webcam-diagnose.js')

describe('describeError', () => {
  it('digs the real reason out of a fetch failure', () => {
    const cause = Object.assign(new Error('Connect Timeout Error'), {
      name: 'ConnectTimeoutError',
      code: 'UND_ERR_CONNECT_TIMEOUT',
    })
    const e = new TypeError('fetch failed', { cause })
    expect(describeError(e)).toEqual({
      message: 'fetch failed',
      name: 'TypeError',
      cause: {
        message: 'Connect Timeout Error',
        name: 'ConnectTimeoutError',
        code: 'UND_ERR_CONNECT_TIMEOUT',
      },
    })
  })

  it('lists each attempt of a multi-address connect failure', () => {
    const attempt = Object.assign(new Error('connect ECONNREFUSED 1.2.3.4:443'), {
      code: 'ECONNREFUSED',
      syscall: 'connect',
      address: '1.2.3.4',
      port: 443,
    })
    const d = describeError(new AggregateError([attempt], 'all failed'))
    expect(d.errors).toEqual([
      {
        message: 'connect ECONNREFUSED 1.2.3.4:443',
        code: 'ECONNREFUSED',
        syscall: 'connect',
        address: '1.2.3.4',
        port: 443,
      },
    ])
  })
})

describe('summarise', () => {
  it('says which layers got through', () => {
    const fail = { ok: false, ms: 8001, error: { message: 'x', code: 'PROBE_TIMEOUT' } }
    const line = summarise({
      url: 'https://cam.example/snapshot.jpg',
      egressIp: '34.1.2.3',
      dns: { ok: true, ms: 4, addresses: [{ address: '173.236.200.229', family: 4 }] },
      tcp443: fail,
      tcp80: { ok: true, ms: 40 },
      tls: fail,
      https: fail,
      httpsBrowserUa: fail,
      http: { ok: true, ms: 300, status: 200, bytes: 476421 },
    })
    expect(line).toContain('from 34.1.2.3')
    expect(line).toContain('dns 173.236.200.229')
    expect(line).toContain('tcp443 FAILED PROBE_TIMEOUT 8001ms')
    expect(line).toContain('tcp80 ok 40ms')
    expect(line).toContain('http HTTP 200 476421B 300ms')
  })

  it('names a timeout by its cause, not a numeric abort code', () => {
    const ok = { ok: true, ms: 1 }
    const base = {
      url: 'u',
      egressIp: { ok: false },
      dns: { ok: false, ms: 2, error: { message: 'getaddrinfo ENOTFOUND', code: 'ENOTFOUND' } },
      tcp443: ok,
      tcp80: ok,
      tls: ok,
      httpsBrowserUa: { ok: true, ms: 1, status: 403, bytes: 120 },
      http: { ok: false, ms: 8000, error: { message: 'aborted', name: 'TimeoutError', code: 23 } },
      https: {
        ok: false,
        ms: 10004,
        error: { message: 'fetch failed', cause: { message: 'x', code: 'UND_ERR_CONNECT_TIMEOUT' } },
      },
    }
    const line = summarise(base)
    expect(line).toContain('from unknown address')
    expect(line).toContain('dns FAILED ENOTFOUND 2ms')
    expect(line).toContain('https FAILED UND_ERR_CONNECT_TIMEOUT 10004ms')
    expect(line).toContain('https+browserUA HTTP 403 120B 1ms')
    expect(line).toContain('http FAILED TimeoutError 8000ms')
  })
})

describe('maybeDiagnoseUnreachable', () => {
  const saved = process.env.K_SERVICE
  beforeEach(() => _resetDiagnoseThrottle())
  afterEach(() => {
    if (saved == null) delete process.env.K_SERVICE
    else process.env.K_SERVICE = saved
  })

  it('opens no sockets outside a deployed function', async () => {
    delete process.env.K_SERVICE
    expect(await maybeDiagnoseUnreachable('https://cam.example/snapshot.jpg')).toBeNull()
  })

  it('notes the address a working capture left from, once per six hours', async () => {
    delete process.env.K_SERVICE
    expect(await noteReachable('https://cam.example/snapshot.jpg')).toBeNull()

    process.env.K_SERVICE = 'pollferrystatus'
    const realFetch = global.fetch
    global.fetch = vi.fn(async () => ({ text: async () => '34.1.2.3\n' }))
    try {
      const T0 = 1_800_000_000_000
      const line = await noteReachable('https://cam.example/snapshot.jpg', T0)
      expect(line).toMatch(/^Webcam fetch ok for https:\/\/cam\.example\/snapshot\.jpg from 34\.1\.2\.3 \(instance \w+\)$/)
      expect(await noteReachable('https://cam.example/snapshot.jpg', T0 + 60_000)).toBeNull()
      expect(await noteReachable('https://cam.example/snapshot.jpg', T0 + 6 * 3600e3)).not.toBeNull()
      expect(global.fetch).toHaveBeenCalledTimes(2)
    } finally {
      global.fetch = realFetch
    }
  })
})
