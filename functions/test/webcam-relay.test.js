import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('firebase-functions/logger', () => ({
  logger: { log: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))
vi.mock('firebase-admin/storage', () => ({ getStorage: vi.fn() }))

const { logger } = await import('firebase-functions/logger')
const { captureSamples, communityRelayUrl, _resetDirectDown } = await import('../lib/webcam.js')
const { recordFrame, recordFetchFailure, _resetHealthCache, CAMERA_COMMUNITY } = await import(
  '../lib/webcam-health.js'
)

const CAM = 'https://ferrycamera.bowencommunitycentre.com/snapshot.jpg'
const jpeg = (s) => Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.from(s)])
const timeoutError = () =>
  new TypeError('fetch failed', {
    cause: Object.assign(new Error('Connect Timeout Error'), { code: 'UND_ERR_CONNECT_TIMEOUT' }),
  })
const ok = (body, type = 'image/jpeg') => ({
  ok: true,
  status: 200,
  headers: { get: (h) => (h === 'content-type' ? type : null) },
  arrayBuffer: async () => body,
})

// direct: what the camera does; relay: what the app's site answers.
function stubFetch({ direct, relay }) {
  const calls = { direct: 0, relay: 0 }
  global.fetch = vi.fn(async (url) => {
    const isRelay = String(url).includes('/camera/community/')
    calls[isRelay ? 'relay' : 'direct']++
    return (isRelay ? relay : direct)()
  })
  return calls
}

// captureSamples sleeps between samples; drive the fake clock while it runs.
async function run(opts) {
  const p = captureSamples(CAM, opts)
  await vi.advanceTimersByTimeAsync(10_000)
  return p
}

describe('community camera relay fallback', () => {
  const realFetch = global.fetch
  const savedEnv = { ...process.env }
  beforeEach(() => {
    vi.useFakeTimers()
    vi.clearAllMocks()
    _resetDirectDown()
    delete process.env.K_SERVICE // no real network diagnostics
    process.env.GCLOUD_PROJECT = 'bowen-ferry'
    delete process.env.WEBCAM_RELAY_BASE
  })
  afterEach(() => {
    vi.useRealTimers()
    global.fetch = realFetch
    process.env = { ...savedEnv }
  })

  it('builds a unique relay URL per request, in production only', () => {
    expect(communityRelayUrl(123)).toBe('https://app.bowenlift.com/camera/community/123.jpg?t=123')
    process.env.GCLOUD_PROJECT = 'bowen-ferry-staging'
    expect(communityRelayUrl(123)).toBeNull()
    process.env.WEBCAM_RELAY_BASE = 'https://preview.example'
    expect(communityRelayUrl(5)).toBe('https://preview.example/camera/community/5.jpg?t=5')
  })

  it('never touches the relay while the camera answers directly', async () => {
    const calls = stubFetch({ direct: async () => ok(jpeg('live')), relay: async () => ok(jpeg('x')) })
    const samples = await run({ relayUrl: communityRelayUrl })
    expect(samples).toHaveLength(3)
    expect(samples.via).toBe('direct')
    expect(calls).toEqual({ direct: 3, relay: 0 })
  })

  it('fetches through the relay when every direct sample fails', async () => {
    const calls = stubFetch({
      direct: async () => {
        throw timeoutError()
      },
      relay: async () => ok(jpeg('live')),
    })
    const samples = await run({ relayUrl: communityRelayUrl })
    expect(samples).toHaveLength(3)
    expect(samples.via).toBe('relay')
    expect(samples.directError).toBe('fetch failed (UND_ERR_CONNECT_TIMEOUT)')
    expect(calls).toEqual({ direct: 3, relay: 3 })
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringMatching(
        /^Webcam relay used for .*snapshot\.jpg: 3 of 3 samples through https:\/\/app\.bowenlift\.com — direct fetch failed \(fetch failed \(UND_ERR_CONNECT_TIMEOUT\)\)$/,
      ),
    )

    // Next capture: direct is known to be down, so one probe, then the relay.
    calls.direct = calls.relay = 0
    await run({ relayUrl: communityRelayUrl })
    expect(calls).toEqual({ direct: 1, relay: 3 })
  })

  it('goes back to the camera as soon as a direct probe answers', async () => {
    const down = stubFetch({
      direct: async () => {
        throw timeoutError()
      },
      relay: async () => ok(jpeg('live')),
    })
    await run({ relayUrl: communityRelayUrl })
    expect(down.relay).toBe(3)
    const calls = stubFetch({ direct: async () => ok(jpeg('live')), relay: async () => ok(jpeg('x')) })
    const samples = await run({ relayUrl: communityRelayUrl })
    expect(samples.via).toBe('direct')
    expect(calls).toEqual({ direct: 3, relay: 0 })
  })

  it('refuses a web page from the relay and reports both failures', async () => {
    stubFetch({
      direct: async () => {
        throw timeoutError()
      },
      // What the site serves for a path with no proxy rule behind it.
      relay: async () => ok(Buffer.from('<!doctype html>…'), 'text/html; charset=utf-8'),
    })
    const samples = await run({ relayUrl: communityRelayUrl })
    expect(samples).toHaveLength(0)
    expect(samples.lastError).toBe(
      'direct: fetch failed (UND_ERR_CONNECT_TIMEOUT); relay: not a JPEG (text/html; charset=utf-8, 18B)',
    )
  })

  it('has no relay for a camera that was not given one', async () => {
    const calls = stubFetch({
      direct: async () => {
        throw timeoutError()
      },
      relay: async () => ok(jpeg('x')),
    })
    const samples = await run()
    expect(samples).toHaveLength(0)
    expect(samples.lastError).toBe('fetch failed (UND_ERR_CONNECT_TIMEOUT)')
    expect(calls).toEqual({ direct: 3, relay: 0 })
  })
})

describe('relay in the health record', () => {
  function fakeDb() {
    const state = { doc: null, writes: [] }
    const ref = {
      get: async () => ({ exists: state.doc != null, data: () => state.doc }),
      set: async (value) => {
        state.writes.push(value)
        state.doc = { ...(state.doc || {}), ...value }
      },
    }
    return { state, collection: () => ({ doc: () => ref }) }
  }
  const T0 = 1_800_000_000_000
  const MIN = 60_000
  beforeEach(() => {
    _resetHealthCache()
    vi.clearAllMocks()
  })

  it('publishes the switch to the relay and back, and never calls it unreachable', async () => {
    const db = fakeDb()
    await recordFrame(db, CAMERA_COMMUNITY, Buffer.from('a'), T0)
    expect(db.state.writes).toHaveLength(0)

    await recordFrame(db, CAMERA_COMMUNITY, Buffer.from('b'), T0 + 5 * MIN, { via: 'relay' })
    expect(db.state.writes).toHaveLength(1)
    expect(db.state.doc[CAMERA_COMMUNITY]).toMatchObject({
      via: 'relay',
      relaySince: T0 + 5 * MIN,
      unreachable: false,
      stale: false,
    })
    // Steady on the relay: no further writes.
    await recordFrame(db, CAMERA_COMMUNITY, Buffer.from('c'), T0 + 10 * MIN, { via: 'relay' })
    expect(db.state.writes).toHaveLength(1)

    await recordFrame(db, CAMERA_COMMUNITY, Buffer.from('d'), T0 + 15 * MIN)
    expect(db.state.writes).toHaveLength(2)
    expect(db.state.doc[CAMERA_COMMUNITY]).toMatchObject({ via: 'direct', relaySince: null })
    expect(logger.log).toHaveBeenCalledWith(
      'Webcam direct fetch restored: Bowen Community Centre answered directly after 10m on the relay',
    )
  })

  it('clears an unreachable camera when the relay starts delivering', async () => {
    const db = fakeDb()
    await recordFetchFailure(db, CAMERA_COMMUNITY, 'direct: x; relay: HTTP 404', T0)
    await recordFetchFailure(db, CAMERA_COMMUNITY, 'direct: x; relay: HTTP 404', T0 + 5 * MIN)
    expect(db.state.doc[CAMERA_COMMUNITY].unreachable).toBe(true)
    await recordFrame(db, CAMERA_COMMUNITY, Buffer.from('a'), T0 + 10 * MIN, { via: 'relay' })
    expect(db.state.doc[CAMERA_COMMUNITY]).toMatchObject({ unreachable: false, via: 'relay' })
  })
})
