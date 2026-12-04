// Where did the poll think the ferry was? Reads the per-poll "AIS-DIAG" lines
// (functions/index.js) back out of Cloud Logging and prints the ones where the
// boat was slow near a terminal, with its distance from the terminal's
// reference point, its speed, and what the poll classified it as — so a dock
// radius that's too small, or a berth speed above the "stopped" limit, shows
// up as rows marked "<-- not docked" with the reason. A row or two of "moving"
// as the boat berths or pulls away is normal; a run of them is not.
//
//   npm run production:ais-log                 today since 05:00
//   npm run production:ais-log -- --hours 3    the last 3 hours
//   npm run production:ais-log -- --all        every poll, not just near a terminal
//
// Read-only. Signs in as the `firebase login` account (script-auth.js).

import { detectProjectId, firebaseCliAuthClient } from './script-auth.js'

// The app's clock is pinned to UTC-7 (BC permanent summer time).
const UTC_OFFSET_H = -7
// "Near a terminal and slow": wide enough to catch a berth outside the dock
// radius or a boat holding against the dock above the stopped speed.
const NEAR_M = 2000
const SLOW_KNOTS = 2

const args = process.argv.slice(2)
const flag = (name) => {
  const i = args.indexOf(name)
  return i === -1 ? null : args[i + 1]
}
const projectId = detectProjectId()
if (!projectId) {
  console.error('No project ID — pass --project <id>.')
  process.exit(1)
}
const showAll = args.includes('--all')

function sinceIso() {
  const hours = Number(flag('--hours'))
  if (hours > 0) return new Date(Date.now() - hours * 3600e3).toISOString()
  // 05:00 today on the app's clock.
  const local = new Date(Date.now() + UTC_OFFSET_H * 3600e3)
  local.setUTCHours(5, 0, 0, 0)
  return new Date(local.getTime() - UTC_OFFSET_H * 3600e3).toISOString()
}

async function fetchEntries(token, filter) {
  const entries = []
  let pageToken
  do {
    const res = await fetch('https://logging.googleapis.com/v2/entries:list', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        resourceNames: [`projects/${projectId}`],
        filter,
        orderBy: 'timestamp asc',
        pageSize: 1000,
        pageToken,
      }),
    })
    if (!res.ok) throw new Error(`Cloud Logging ${res.status}: ${await res.text()}`)
    const body = await res.json()
    entries.push(...(body.entries || []))
    pageToken = body.nextPageToken
  } while (pageToken)
  return entries
}

const { authClient, email } = await firebaseCliAuthClient()
const { token } = await authClient.getAccessToken()
const since = sinceIso()
const filter =
  `timestamp >= "${since}" AND ` + `(textPayload:"AIS-DIAG" OR jsonPayload.message:"AIS-DIAG")`
console.log(`${projectId} as ${email} — AIS-DIAG since ${since}\n`)

const entries = await fetchEntries(token, filter)
// Why a slow poll near a terminal wasn't classified as docked there. One or
// two "moving" rows as the boat berths or pulls away are normal; a run of
// them, or any "outside radius", is the fault.
const why = (d, dist) =>
  [
    dist > d.dockRadiusM && `outside ${d.dockRadiusM} m radius`,
    d.sog > d.stoppedSogKnots && `moving, over ${d.stoppedSogKnots} kn`,
  ]
    .filter(Boolean)
    .join(' + ') || 'unknown'
const worst = {} // per terminal: furthest distance and highest speed while slow and near
let polls = 0
let missed = 0

for (const e of entries) {
  const msg = e.textPayload ?? e.jsonPayload?.message ?? ''
  const at = msg.indexOf('AIS-DIAG ')
  if (at === -1) continue
  const rest = msg.slice(at + 'AIS-DIAG '.length)
  if (!rest.startsWith('{')) {
    console.log(`        ${rest}`) // "transition X -> Y @ HH:mm: injected N event(s)"
    continue
  }
  let d
  try {
    d = JSON.parse(rest)
  } catch {
    continue
  }
  polls++
  const [terminal, dist] = Object.entries(d.distancesM || {})
    .filter(([, m]) => m != null)
    .sort((a, b) => a[1] - b[1])[0] || [null, null]
  const nearAndSlow = dist != null && dist <= NEAR_M && d.sog <= SLOW_KNOTS
  if (!nearAndSlow && !showAll) continue

  const notDocked = nearAndSlow && d.classified !== terminal
  if (nearAndSlow) {
    const w = (worst[terminal] ||= { dist: 0, sog: 0, n: 0, missed: 0 })
    w.n++
    w.dist = Math.max(w.dist, dist)
    w.sog = Math.max(w.sog, d.sog)
    if (notDocked) {
      w.missed++
      missed++
    }
  }
  console.log(
    `${d.now}  ${String(terminal).padEnd(13)} ${String(dist).padStart(5)} m  ` +
      `${Number(d.sog).toFixed(2)} kn  -> ${String(d.classified ?? 'transit').padEnd(13)}` +
      `${d.usingFallback ? ' fallback' : ''}${d.isFresh ? '' : ' stale'}` +
      `${notDocked ? `  <-- not docked (${why(d, dist)})` : ''}`,
  )
}

console.log(`\n${polls} polls read.`)
for (const [terminal, w] of Object.entries(worst)) {
  console.log(
    `${terminal}: ${w.n} polls slow and within ${NEAR_M} m — furthest ${w.dist} m, ` +
      `fastest ${w.sog.toFixed(2)} kn, ${w.missed} not classified as docked`,
  )
}
if (!polls) console.log('No AIS-DIAG lines in that window — check the project and the time range.')
else if (!missed) console.log('Every slow poll near a terminal was classified as docked there.')
else
  console.log('Look for runs of "<-- not docked" rows above: a row or two per berthing is normal.')
