import { describe, it, expect } from 'vitest'
import { cameraOf, summariseLog, summariseSaved, verdict } from '../webcam-log.js'

const T = Date.parse('2026-12-13T21:00:00Z') // 2:00 pm on the app's clock
const MIN = 60_000
const line = (min, msg) => ({ ts: T + min * MIN, msg })

describe('cameraOf', () => {
  it('names the camera from each capture path’s give-up line', () => {
    expect(cameraOf('Error: All lineup timelapse samples failed')).toBe('community')
    expect(cameraOf('Error: All community webcam samples failed')).toBe('community')
    expect(cameraOf('All departure timelapse samples failed')).toBe('bowen')
    expect(cameraOf('All webcam samples failed for 2026-12-13_2:00 pm_To HSB')).toBe('bowen')
    expect(cameraOf('Webcam sample 0 failed: fetch failed')).toBeNull()
    expect(
      cameraOf('Webcam fetch diagnostics for https://ferrycamera.bowencommunitycentre.com/snapshot.jpg from 1.2.3.4: …'),
    ).toBe('community')
  })
})

describe('summariseLog', () => {
  it('counts failed captures per camera with the reasons their samples gave', () => {
    const cams = summariseLog([
      // Old format: no URL, no cause.
      line(0, 'Webcam sample 0 failed: fetch failed'),
      line(0, 'Webcam sample 1 failed: fetch failed'),
      line(0, 'Webcam sample 2 failed: fetch failed'),
      line(0, 'Error: All lineup timelapse samples failed'),
      // One lost sample in a terminal capture that still succeeded: not a
      // failed capture, and not the community camera's reason either.
      line(3, 'Webcam sample 1 returned HTTP 500 for https://ccimg.bcferries.com/cc/support/terminals/cam1_bow.jpg'),
      line(3, 'Saved departure timelapse frame: webcams/bowen/2026-12-13/timelapse/x.jpg (14142B)'),
      // New format: URL, timing, cause.
      line(5, 'Webcam sample 0 failed for https://ferrycamera.bowencommunitycentre.com/snapshot.jpg after 10004ms: fetch failed (UND_ERR_CONNECT_TIMEOUT)'),
      line(5, 'Webcam sample 1 returned HTTP 403 for https://ferrycamera.bowencommunitycentre.com/snapshot.jpg after 80ms (server: Apache, type: text/html)'),
      line(5, 'Error: All community webcam samples failed'),
      line(5, 'Webcam fetch diagnostics for https://ferrycamera.bowencommunitycentre.com/snapshot.jpg from 1.2.3.4: dns …'),
      line(6, 'Webcam unreachable: Bowen Community Centre has failed 2 captures in a row since …'),
      line(7, 'Departure timelapse skipped: Bowen terminal camera is stalled (frozen 4m) — no capture, no prediction'),
    ])
    expect(cams.community.failedCaptures).toEqual([T, T + 5 * MIN])
    expect(cams.community.reasons).toEqual({
      'fetch failed': 3,
      'fetch failed (UND_ERR_CONNECT_TIMEOUT)': 1,
      'HTTP 403': 1,
    })
    expect(cams.community.diagnostics).toHaveLength(1)
    expect(cams.community.transitions).toHaveLength(1)
    expect(cams.bowen.failedCaptures).toEqual([])
    expect(cams.bowen.staleSkips).toBe(1)
  })
})

describe('summariseSaved / verdict', () => {
  const sailings = [
    { d: '2026-12-09', t: '8:30 pm', lt: [T - 4 * 24 * 60 * MIN], dt: [T - 4 * 24 * 60 * MIN] },
    { d: '2026-12-13', t: '2:00 pm', dt: [T - 30 * MIN, T - 2 * MIN], wp: 'x' },
  ]

  it('finds the newest saved frame per camera and today’s sailings', () => {
    const s = summariseSaved(sailings, T)
    expect(s.today).toBe('2026-12-13')
    expect(s.rows.map((r) => r.t)).toEqual(['2:00 pm'])
    expect(s.last.bowen).toBe(T - 2 * MIN)
    expect(s.last.community).toBe(T - 4 * 24 * 60 * MIN)
  })

  it('says failing when the last failure is newer than the last saved frame', () => {
    const s = summariseSaved(sailings, T)
    expect(verdict(s.last.community, [T - 10 * MIN, T - 5 * MIN], T)).toMatch(
      /^FAILING — last failed capture 1:55 pm \(5 min ago\), nothing saved since 12-09 2:00 pm/,
    )
    expect(verdict(s.last.bowen, [], T)).toBe('OK — last frame saved 1:58 pm (2 min ago), no failed captures')
    expect(verdict(T - MIN, [T - 10 * MIN], T)).toMatch(/^OK now — .* recovered after the failure at 1:50 pm/)
    // Answered again (a probe that saved nothing) after the last failure.
    expect(verdict(s.last.community, [T - 20 * MIN], T, T - 5 * MIN)).toMatch(
      /^REACHABLE AGAIN — the camera answered at 1:55 pm \(5 min ago\) after the failure at 1:40 pm/,
    )
    // …and failing again after that.
    expect(verdict(s.last.community, [T - 2 * MIN], T, T - 5 * MIN)).toMatch(/^FAILING/)
  })
})

describe('relay fallback in the log', () => {
  const CAM = 'https://ferrycamera.bowencommunitycentre.com/snapshot.jpg'
  const RELAY = 'https://app.bowenlift.com/camera/community/1797262989480.jpg?t=1797262989480'

  it('counts relay-rescued captures apart from failed ones', () => {
    const cams = summariseLog([
      // Rescued: direct probe fails, relay delivers.
      line(0, `Webcam sample 0 failed for ${CAM} after 10004ms: fetch failed (UND_ERR_CONNECT_TIMEOUT)`),
      line(0, `Webcam relay used for ${CAM}: 3 of 3 samples through https://app.bowenlift.com — direct fetch failed (fetch failed (UND_ERR_CONNECT_TIMEOUT))`),
      line(0, "Webcam relay in use: Bowen Community Centre can't be fetched directly — capturing through the relay"),
      // Both fail.
      line(5, `Webcam sample 0 failed for ${CAM} after 10004ms: fetch failed (UND_ERR_CONNECT_TIMEOUT)`),
      line(5, `Webcam relay sample 0 returned HTTP 404 for ${RELAY} after 80ms (type: text/html)`),
      line(5, `Webcam relay sample 1 was not a JPEG (text/html, 3449B) for ${RELAY}`),
      line(5, `Webcam relay sample 2 failed for ${RELAY} after 15001ms: The operation was aborted due to timeout`),
      line(5, `Webcam relay failed for ${CAM} as well — direct: fetch failed (UND_ERR_CONNECT_TIMEOUT); relay: HTTP 404`),
      line(5, 'Error: All lineup timelapse samples failed'),
    ])
    const c = cams.community
    expect(c.relayCaptures).toEqual([T])
    expect(c.relayDirectReasons).toEqual({ 'fetch failed (UND_ERR_CONNECT_TIMEOUT)': 1 })
    expect(c.failedCaptures).toEqual([T + 5 * MIN])
    expect(c.reasons).toEqual({ 'fetch failed (UND_ERR_CONNECT_TIMEOUT)': 1 })
    expect(c.relayReasons).toEqual({
      'HTTP 404': 1,
      'not a JPEG (text/html)': 1,
      'The operation was aborted due to timeout': 1,
    })
    expect(c.transitions).toHaveLength(1)
  })

  it('says OK VIA RELAY while the relay is carrying the captures', () => {
    const relay = { lastRelay: T - 2 * MIN, lastDirectOk: T - 600 * MIN }
    expect(verdict(T - 2 * MIN, [T - 300 * MIN], T, T - 2 * MIN, relay)).toMatch(
      /^OK VIA RELAY — the direct fetch is failing; the last capture came through the relay at 1:58 pm \(2 min ago\); last frame saved 1:58 pm/,
    )
    // Direct came back after the last relay capture → plain OK again.
    expect(
      verdict(T - MIN, [T - 300 * MIN], T, T - MIN, { lastRelay: T - 10 * MIN, lastDirectOk: T - MIN }),
    ).toMatch(/^OK now/)
    // Relay stopped working too.
    expect(verdict(T - 10 * MIN, [T - 2 * MIN], T, T - 10 * MIN, { lastRelay: T - 10 * MIN })).toMatch(
      /^FAILING/,
    )
  })
})
