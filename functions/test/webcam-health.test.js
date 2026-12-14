import { describe, it, expect, beforeEach, vi } from 'vitest'
import {
  recordFrame,
  recordFetchFailure,
  UNREACHABLE_FAILED_CAPTURES,
  frameHash,
  staleSkipMessage,
  _resetHealthCache,
  STALE_IDENTICAL_FRAMES,
  CONCLUSIVE_GAP_MS,
  HEARTBEAT_MS,
  CAMERA_BOWEN,
  CAMERA_COMMUNITY,
} from '../lib/webcam-health.js'

vi.mock('firebase-functions/logger', () => ({
  logger: { log: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))

// Minimal Firestore stand-in: one doc, merge-set, and a record of every write
// so the "publishes only on transitions" cost claim is actually tested.
function fakeDb(initial = null) {
  const state = { doc: initial, writes: [] }
  const ref = {
    get: async () => ({ exists: state.doc != null, data: () => state.doc }),
    set: async (value) => {
      state.writes.push(value)
      state.doc = { ...(state.doc || {}), ...value }
    },
  }
  return { state, collection: () => ({ doc: () => ref }) }
}

const frame = (s) => Buffer.from(s)
const T0 = 1_700_000_000_000
const MIN = 60_000

describe('recordFrame', () => {
  beforeEach(() => _resetHealthCache())

  it('treats a changing frame as healthy', async () => {
    const db = fakeDb()
    expect((await recordFrame(db, CAMERA_BOWEN, frame('a'), T0)).stale).toBe(false)
    expect((await recordFrame(db, CAMERA_BOWEN, frame('b'), T0 + MIN)).stale).toBe(false)
    expect(db.state.writes).toHaveLength(0)
  })

  it('tolerates one duplicate at the 1-per-minute cadence', async () => {
    // Capture and refresh both run about once a minute, so sampling can land
    // twice inside a single refresh. Twice is bad luck, not a fault.
    const db = fakeDb()
    await recordFrame(db, CAMERA_BOWEN, frame('a'), T0)
    const r = await recordFrame(db, CAMERA_BOWEN, frame('a'), T0 + MIN)
    expect(r.stale).toBe(false)
    expect(r.identicalRun).toBe(2)
  })

  it('flags the third identical frame at the 1-per-minute cadence', async () => {
    const db = fakeDb()
    await recordFrame(db, CAMERA_BOWEN, frame('a'), T0)
    await recordFrame(db, CAMERA_BOWEN, frame('a'), T0 + MIN)
    const r = await recordFrame(db, CAMERA_BOWEN, frame('a'), T0 + 2 * MIN)
    expect(STALE_IDENTICAL_FRAMES).toBe(3)
    expect(r.stale).toBe(true)
    expect(r.justBroke).toBe(true)
    // lastChangeAt is when the picture last moved, not when we noticed.
    expect(r.lastChangeAt).toBe(T0)
    expect(r.staleSince).toBe(T0 + 2 * MIN)
  })

  it('needs only two identical frames once they straddle a refresh', async () => {
    // The lineup camera is sampled every 5 minutes against a camera that
    // refreshes every minute, so a single repeat there is already conclusive
    // — waiting for a third would cost another five minutes for nothing.
    const db = fakeDb()
    await recordFrame(db, CAMERA_COMMUNITY, frame('frozen'), T0)
    const r = await recordFrame(db, CAMERA_COMMUNITY, frame('frozen'), T0 + 5 * MIN)
    expect(CONCLUSIVE_GAP_MS).toBeLessThan(5 * MIN)
    expect(r.stale).toBe(true)
    expect(r.identicalRun).toBe(2)
  })

  it('flags a repeat seen after a long idle gap', async () => {
    // Overnight, or after a poll outage: if the first frame back matches the
    // last one from hours ago, the camera has been frozen the whole time.
    const db = fakeDb()
    await recordFrame(db, CAMERA_COMMUNITY, frame('a'), T0)
    const r = await recordFrame(db, CAMERA_COMMUNITY, frame('a'), T0 + 8 * 60 * MIN)
    expect(r.stale).toBe(true)
  })

  it('clears staleness the moment a fresh frame arrives', async () => {
    const db = fakeDb()
    await recordFrame(db, CAMERA_COMMUNITY, frame('a'), T0)
    expect((await recordFrame(db, CAMERA_COMMUNITY, frame('a'), T0 + 5 * MIN)).stale).toBe(true)
    const r = await recordFrame(db, CAMERA_COMMUNITY, frame('b'), T0 + 6 * MIN)
    expect(r.stale).toBe(false)
    expect(r.identicalRun).toBe(1)
    expect(r.justRecovered).toBe(true)
  })

  it('publishes only on transitions and heartbeats, not every frame', async () => {
    const db = fakeDb()
    await recordFrame(db, CAMERA_BOWEN, frame('x'), T0)
    await recordFrame(db, CAMERA_BOWEN, frame('x'), T0 + MIN)
    await recordFrame(db, CAMERA_BOWEN, frame('x'), T0 + 2 * MIN)
    expect(db.state.writes).toHaveLength(1) // the break
    expect(db.state.writes[0][CAMERA_BOWEN].stale).toBe(true)

    // Still broken, well inside the heartbeat window → no further writes.
    await recordFrame(db, CAMERA_BOWEN, frame('x'), T0 + 3 * MIN)
    expect(db.state.writes).toHaveLength(1)

    // Heartbeat due → one more write, so the client can tell "still being
    // checked" from a doc abandoned by a dead poll.
    await recordFrame(db, CAMERA_BOWEN, frame('x'), T0 + 2 * MIN + HEARTBEAT_MS)
    expect(db.state.writes).toHaveLength(2)

    // Recovery publishes immediately.
    const rec = await recordFrame(db, CAMERA_BOWEN, frame('y'), T0 + 3 * MIN + HEARTBEAT_MS)
    expect(rec.justRecovered).toBe(true)
    expect(db.state.writes).toHaveLength(3)
    expect(db.state.writes[2][CAMERA_BOWEN].stale).toBe(false)
  })

  it('tracks the two cameras independently', async () => {
    const db = fakeDb()
    for (const t of [0, MIN, 2 * MIN]) {
      await recordFrame(db, CAMERA_COMMUNITY, frame('frozen'), T0 + t)
      await recordFrame(db, CAMERA_BOWEN, frame(`live-${t}`), T0 + t)
    }
    expect(db.state.doc[CAMERA_COMMUNITY].stale).toBe(true)
    expect(db.state.doc[CAMERA_BOWEN]).toBeUndefined() // healthy → never published
  })

  it('resumes detection from the published doc after a cold start', async () => {
    // Function instances recycle; the in-memory mirror does not survive that,
    // so the hash has to come back from Firestore or a restart would treat
    // the first frame back as a change.
    const db = fakeDb({
      [CAMERA_BOWEN]: {
        hash: frameHash(frame('frozen')),
        lastChangeAt: T0,
        lastFrameAt: T0 + MIN,
        identicalRun: 2,
        stale: false,
        staleSince: null,
      },
    })
    const r = await recordFrame(db, CAMERA_BOWEN, frame('frozen'), T0 + 2 * MIN)
    expect(r.stale).toBe(true)
    expect(r.lastChangeAt).toBe(T0)
  })

  it('publishes enough state to survive a restart mid-outage', async () => {
    // Without hash/run on the doc, the first frame after a cold start looks
    // like a change: a false "recovered" that clears the rider-facing banner
    // on a camera that never came back.
    const db = fakeDb()
    await recordFrame(db, CAMERA_BOWEN, frame('frozen'), T0)
    await recordFrame(db, CAMERA_BOWEN, frame('frozen'), T0 + MIN)
    await recordFrame(db, CAMERA_BOWEN, frame('frozen'), T0 + 2 * MIN)

    _resetHealthCache()
    const r = await recordFrame(db, CAMERA_BOWEN, frame('frozen'), T0 + 3 * MIN)
    expect(r.stale).toBe(true)
    expect(r.justRecovered).toBe(false)
    expect(r.lastChangeAt).toBe(T0)
  })

  it('survives an unreadable health doc', async () => {
    const db = {
      collection: () => ({
        doc: () => ({
          get: async () => {
            throw new Error('permission denied')
          },
          set: async () => {},
        }),
      }),
    }
    expect((await recordFrame(db, CAMERA_BOWEN, frame('a'), T0)).stale).toBe(false)
  })
})

describe('staleSkipMessage', () => {
  it('reports how long the camera has been frozen', () => {
    const msg = staleSkipMessage(
      'Lineup timelapse',
      CAMERA_COMMUNITY,
      { lastChangeAt: T0 },
      T0 + 20 * MIN,
    )
    expect(msg).toContain('Lineup timelapse skipped')
    expect(msg).toContain('Bowen Community Centre')
    expect(msg).toContain('20m')
  })
})

describe('recordFetchFailure', () => {
  beforeEach(() => _resetHealthCache())

  it('lets a single failed capture pass as a blip', async () => {
    const db = fakeDb()
    await recordFrame(db, CAMERA_COMMUNITY, frame('a'), T0)
    const r = await recordFetchFailure(db, CAMERA_COMMUNITY, 'fetch failed', T0 + 5 * MIN)
    expect(r.unreachable).toBe(false)
    expect(db.state.writes).toHaveLength(0)
    // …and a good frame resets the run, so two blips hours apart never add up.
    await recordFrame(db, CAMERA_COMMUNITY, frame('b'), T0 + 10 * MIN)
    const again = await recordFetchFailure(db, CAMERA_COMMUNITY, 'fetch failed', T0 + 15 * MIN)
    expect(again.failedRun).toBe(1)
    expect(again.unreachable).toBe(false)
  })

  it('publishes the camera as unreachable after consecutive failed captures', async () => {
    const db = fakeDb()
    await recordFrame(db, CAMERA_COMMUNITY, frame('a'), T0)
    let r
    for (let i = 1; i <= UNREACHABLE_FAILED_CAPTURES; i++) {
      r = await recordFetchFailure(
        db,
        CAMERA_COMMUNITY,
        'fetch failed (UND_ERR_CONNECT_TIMEOUT)',
        T0 + i * 5 * MIN,
      )
    }
    expect(r.unreachable).toBe(true)
    expect(r.justBroke).toBe(true)
    expect(db.state.writes).toHaveLength(1)
    const pub = db.state.doc[CAMERA_COMMUNITY]
    expect(pub.unreachable).toBe(true)
    // Since the FIRST failure — when photos actually stopped.
    expect(pub.unreachableSince).toBe(T0 + 5 * MIN)
    expect(pub.failReason).toBe('fetch failed (UND_ERR_CONNECT_TIMEOUT)')
    expect(pub.stale).toBe(false)
  })

  it('heartbeats while unreachable and clears on the first frame back', async () => {
    const db = fakeDb()
    await recordFetchFailure(db, CAMERA_COMMUNITY, 'x', T0)
    await recordFetchFailure(db, CAMERA_COMMUNITY, 'x', T0 + 5 * MIN) // breaks → write 1
    await recordFetchFailure(db, CAMERA_COMMUNITY, 'x', T0 + 10 * MIN) // inside heartbeat
    expect(db.state.writes).toHaveLength(1)
    await recordFetchFailure(db, CAMERA_COMMUNITY, 'x', T0 + 5 * MIN + HEARTBEAT_MS) // write 2
    expect(db.state.writes).toHaveLength(2)
    expect(db.state.doc[CAMERA_COMMUNITY].lastCheckedAt).toBe(T0 + 5 * MIN + HEARTBEAT_MS)

    const back = await recordFrame(db, CAMERA_COMMUNITY, frame('a'), T0 + 6 * MIN + HEARTBEAT_MS)
    expect(back.stale).toBe(false)
    expect(db.state.writes).toHaveLength(3)
    const pub = db.state.doc[CAMERA_COMMUNITY]
    expect(pub.unreachable).toBe(false)
    expect(pub.unreachableSince).toBeNull()
    expect(pub.failedRun).toBe(0)
  })

  it('carries an unreachable run across a cold start', async () => {
    const db = fakeDb()
    await recordFetchFailure(db, CAMERA_COMMUNITY, 'x', T0)
    await recordFetchFailure(db, CAMERA_COMMUNITY, 'x', T0 + 5 * MIN)
    _resetHealthCache()
    const r = await recordFetchFailure(db, CAMERA_COMMUNITY, 'x', T0 + 10 * MIN)
    expect(r.justBroke).toBe(false) // still the same outage, not a new one
    expect(r.unreachableSince).toBe(T0)
  })

  it('leaves a frozen-frame stall running underneath', async () => {
    const db = fakeDb()
    await recordFrame(db, CAMERA_COMMUNITY, frame('frozen'), T0)
    await recordFrame(db, CAMERA_COMMUNITY, frame('frozen'), T0 + 5 * MIN) // stalled
    await recordFetchFailure(db, CAMERA_COMMUNITY, 'x', T0 + 10 * MIN)
    await recordFetchFailure(db, CAMERA_COMMUNITY, 'x', T0 + 15 * MIN)
    const pub = db.state.doc[CAMERA_COMMUNITY]
    expect(pub.stale).toBe(true)
    expect(pub.unreachable).toBe(true)
    // Same frozen frame once it answers again: reachable, still stalled.
    const r = await recordFrame(db, CAMERA_COMMUNITY, frame('frozen'), T0 + 20 * MIN)
    expect(r.stale).toBe(true)
    expect(db.state.doc[CAMERA_COMMUNITY].unreachable).toBe(false)
  })
})
