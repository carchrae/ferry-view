// Are the camera captures working? Puts the two halves of the answer side by
// side: what the poll SAVED (the departures aggregate — the same doc the app
// reads) and what it LOGGED when it couldn't (failed samples, the per-layer
// network diagnostics from lib/webcam-diagnose.js, stalled / unreachable
// transitions from lib/webcam-health.js), then says in one line per camera
// whether it is capturing now.
//
//   npm run production:webcam-log                 the last 24 hours
//   npm run production:webcam-log -- --hours 3    the last 3 hours
//   npm run production:webcam-log -- --lines      every matching log line, not just the summary
//
// Read-only. Signs in as the `firebase login` account (script-auth.js).

import { pathToFileURL } from 'node:url'
import { connectAdmin, detectProjectId, firebaseCliAuthClient } from './script-auth.js'

// The app's clock is pinned to UTC-7 (BC permanent summer time).
const UTC_OFFSET_MS = -7 * 3600e3
const local = (ms) => new Date(ms + UTC_OFFSET_MS)
const dayOf = (ms) => local(ms).toISOString().slice(0, 10)
function clock(ms, now = Date.now()) {
  if (!ms) return 'never'
  const d = local(ms)
  const h = d.getUTCHours()
  const t = `${h % 12 || 12}:${String(d.getUTCMinutes()).padStart(2, '0')} ${h < 12 ? 'am' : 'pm'}`
  return dayOf(ms) === dayOf(now) ? t : `${d.toISOString().slice(5, 10)} ${t}`
}
const ago = (ms, now) => {
  const m = Math.round((now - ms) / 60000)
  return m < 90 ? `${m} min ago` : `${(m / 60).toFixed(1)} h ago`
}

const CAMERAS = {
  community: { label: 'Community Centre (lineup / crosswalk)', host: 'bowencommunitycentre' },
  bowen: { label: 'Bowen terminal (departure)', host: 'bcferries' },
}

// Which camera a log line is about, or null when the line doesn't say (the
// pre-2026-12-13 "Webcam sample N failed: fetch failed" named no URL).
export function cameraOf(msg) {
  if (/lineup timelapse|community webcam|Community Centre|Arrival photo/i.test(msg)) return 'community'
  if (/departure timelapse|All webcam samples failed|Bowen terminal|Departure (photo|timelapse)/i.test(msg))
    return 'bowen'
  for (const [camera, c] of Object.entries(CAMERAS)) if (msg.includes(c.host)) return camera
  if (msg.includes('/camera/community/')) return 'community' // the relay's own URL
  return null
}

// Sorts the log lines into what happened to each camera. A "failed capture"
// is one where every sample failed — the line each capture path logs as it
// gives up; the sample lines before it carry the reason.
export function summariseLog(entries) {
  const cams = Object.fromEntries(
    Object.keys(CAMERAS).map((c) => [
      c,
      {
        failedCaptures: [],
        reasons: {},
        diagnostics: [],
        transitions: [],
        staleSkips: 0,
        lastFetchOk: 0,
        // Captures the relay rescued (direct fetch failed, the app's site
        // fetched the frame instead), why direct failed, and relay failures.
        relayCaptures: [],
        relayDirectReasons: {},
        relayReasons: {},
      },
    ]),
  )
  // Sample failures waiting for their capture's give-up line. A capture can
  // lose one sample and still succeed (no give-up line follows), so each is
  // kept with its camera and time and only counted by a give-up line for the
  // same camera within the capture's own duration.
  let pendingReasons = []
  const CAPTURE_SPAN_MS = 90_000
  for (const { ts, msg } of entries) {
    const camera = cameraOf(msg)
    if (camera && /Webcam relay sample \d+ /.test(msg)) {
      const failed = /failed for \S+ after \d+ms:\s*(.*)$/.exec(msg)?.[1]
      const http = /returned (HTTP \d+)/.exec(msg)?.[1]
      const notJpeg = /was (not a JPEG \([^,)]*)/.exec(msg)?.[1]
      const r = failed || http || (notJpeg ? `${notJpeg})` : 'failed')
      cams[camera].relayReasons[r] = (cams[camera].relayReasons[r] || 0) + 1
      continue
    }
    if (camera && /^Webcam relay used for/.test(msg)) {
      const c = cams[camera]
      c.relayCaptures.push(ts)
      c.lastFetchOk = ts
      const why = /direct fetch failed \((.*)\)$/.exec(msg)?.[1] || 'failed'
      c.relayDirectReasons[why] = (c.relayDirectReasons[why] || 0) + 1
      pendingReasons = []
      continue
    }
    if (/Webcam sample \d+ /.test(msg)) {
      // "…failed: <reason>" (old) or "…failed for <url> after <n>ms: <reason>".
      const failed = /Webcam sample \d+ failed(?: for \S+ after \d+ms)?:\s*(.*)$/.exec(msg)?.[1]
      const http = /returned (HTTP \d+)/.exec(msg)?.[1]
      const reason = failed || http || (/was empty/.test(msg) ? 'empty response' : 'failed')
      pendingReasons.push({ ts, camera, reason })
      continue
    }
    if (/samples failed/.test(msg) && camera) {
      const c = cams[camera]
      c.failedCaptures.push(ts)
      for (const p of pendingReasons) {
        if (ts - p.ts > CAPTURE_SPAN_MS || (p.camera && p.camera !== camera)) continue
        c.reasons[p.reason] = (c.reasons[p.reason] || 0) + 1
      }
      pendingReasons = []
      continue
    }
    if (!camera) continue
    // A fetch can succeed and save nothing (a probe that found no full
    // lineup), so the log's own "it answered" lines count as contact too.
    if (/^Webcam fetch ok for|Webcam reachable again/.test(msg)) cams[camera].lastFetchOk = ts
    // The newest evidence of how frames are arriving: straight from the
    // camera, or only through the relay.
    if (/^Webcam fetch ok for|Webcam direct fetch restored/.test(msg)) cams[camera].lastDirectOk = ts
    if (/^Webcam fetch (diagnostics|ok) for/.test(msg)) cams[camera].diagnostics.push({ ts, msg })
    else if (/Webcam (stalled|recovered|unreachable|reachable again|relay in use|direct fetch restored)/.test(msg))
      cams[camera].transitions.push({ ts, msg })
    else if (/skipped: .* camera is stalled/.test(msg)) cams[camera].staleSkips++
  }
  return cams
}

// Newest saved frame per camera, and today's sailings, from the aggregate's
// compact records (lt / dt = lineup / departure timelapse frame epochs).
export function summariseSaved(sailings, now = Date.now()) {
  const today = dayOf(now)
  const last = { community: 0, bowen: 0 }
  const rows = []
  for (const r of sailings || []) {
    last.community = Math.max(last.community, ...(r.lt || []))
    last.bowen = Math.max(last.bowen, ...(r.dt || []))
    if (r.d === today) rows.push(r)
  }
  rows.sort((a, b) => (a.lt?.[0] || a.dt?.[0] || 0) - (b.lt?.[0] || b.dt?.[0] || 0))
  return { today, last, rows }
}

// One line: is this camera capturing right now?
export function verdict(lastSaved, failedCaptures, now = Date.now(), lastFetchOk = 0, relay = {}) {
  const lastFail = failedCaptures.at(-1) || 0
  // The latest capture came through the relay, and neither a later failure
  // nor a later direct fetch has superseded it.
  const lastRelay = relay.lastRelay || 0
  if (lastRelay && lastRelay > lastFail && lastRelay > (relay.lastDirectOk || 0)) {
    const savedPart = lastSaved
      ? `last frame saved ${clock(lastSaved, now)} (${ago(lastSaved, now)})`
      : 'no frame saved yet'
    return `OK VIA RELAY — the direct fetch is failing; the last capture came through the relay at ` +
      `${clock(lastRelay, now)} (${ago(lastRelay, now)}); ${savedPart}`
  }
  const saved = lastSaved
    ? `last frame saved ${clock(lastSaved, now)} (${ago(lastSaved, now)})`
    : 'no frame saved in the six-week window'
  if (lastFail > Math.max(lastSaved, lastFetchOk))
    return `FAILING — last failed capture ${clock(lastFail, now)} (${ago(lastFail, now)}), ` +
      `nothing saved since ${clock(lastSaved, now)}`
  // Reached again after the failures, but nothing saved yet: the next
  // unconditional frame (or arrival photo) is what proves it end to end.
  if (lastFetchOk > lastSaved && lastFail)
    return `REACHABLE AGAIN — the camera answered at ${clock(lastFetchOk, now)} (${ago(lastFetchOk, now)}) ` +
      `after the failure at ${clock(lastFail, now)}; ${saved}, none since it came back yet`
  if (!lastSaved) return 'NOTHING SAVED in the six-week window, and no failures logged in this one'
  if (lastFail) return `OK now — ${saved}; it recovered after the failure at ${clock(lastFail, now)}`
  return `OK — ${saved}, no failed captures`
}

async function fetchEntries(token, projectId, filter) {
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

async function main() {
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
  const hours = Number(flag('--hours')) > 0 ? Number(flag('--hours')) : 24
  const now = Date.now()
  const since = new Date(now - hours * 3600e3).toISOString()

  const { authClient, email } = await firebaseCliAuthClient()
  const { token } = await authClient.getAccessToken()
  const { db } = await connectAdmin(projectId)
  console.log(`${projectId} as ${email} — camera captures, last ${hours} h (now ${clock(now)})\n`)

  const terms = ['Webcam', 'samples failed', 'camera is stalled']
  const filter =
    `timestamp >= "${since}" AND (` +
    terms.flatMap((t) => [`textPayload:"${t}"`, `jsonPayload.message:"${t}"`]).join(' OR ') +
    ')'
  const [raw, aggSnap, healthSnap] = await Promise.all([
    fetchEntries(token, projectId, filter),
    db.doc('aggregates/bowenSailings').get(),
    db.doc('snapshots/webcamHealth').get(),
  ])
  const entries = raw
    .map((e) => ({
      ts: Date.parse(e.timestamp),
      // First line only: logger.error appends a stack trace to every message.
      msg: String(e.textPayload ?? e.jsonPayload?.message ?? '').split('\n')[0].trim(),
      detail: e.jsonPayload,
    }))
    .filter((e) => e.msg)

  // What was saved.
  const saved = summariseSaved(aggSnap.data()?.sailings, now)
  console.log(`Saved today (${saved.today})`)
  console.log('  sailing     lineup frames (last)     arrival photo   departure frames   departure photo')
  for (const r of saved.rows) {
    const lt = r.lt || []
    console.log(
      `  ${String(r.t).padEnd(10)}  ${String(lt.length).padStart(3)} ${(lt.length ? `(${clock(lt.at(-1), now)})` : '').padEnd(19)}  ` +
        `${(r.cp ? 'yes' : '-').padEnd(14)}  ${String((r.dt || []).length).padStart(3)}                ${r.wp ? 'yes' : '-'}`,
    )
  }
  if (!saved.rows.length) console.log('  (no sailings with photos yet today)')

  // What was logged.
  const cams = summariseLog(entries)
  const health = healthSnap.data() || {}
  console.log('')
  for (const [camera, c] of Object.entries(cams)) {
    console.log(`${CAMERAS[camera].label}`)
    console.log(
      `  ${verdict(saved.last[camera], c.failedCaptures, now, c.lastFetchOk, {
        lastRelay: c.relayCaptures.at(-1) || 0,
        lastDirectOk: c.lastDirectOk || 0,
      })}`,
    )
    const tally = (o) =>
      Object.entries(o)
        .sort((a, b) => b[1] - a[1])
        .map(([r, n]) => `${r} ×${n}`)
        .join(', ')
    if (c.relayCaptures.length)
      console.log(
        `  ${c.relayCaptures.length} captures rescued by the relay, ${clock(c.relayCaptures[0], now)} – ` +
          `${clock(c.relayCaptures.at(-1), now)} — direct fetch: ${tally(c.relayDirectReasons)}`,
      )
    if (Object.keys(c.relayReasons).length)
      console.log(`  relay sample failures: ${tally(c.relayReasons)}`)
    if (c.failedCaptures.length) {
      const reasons = Object.entries(c.reasons)
        .sort((a, b) => b[1] - a[1])
        .map(([r, n]) => `${r} ×${n}`)
        .join(', ')
      console.log(
        `  ${c.failedCaptures.length} failed captures (nothing fetched, direct or relay), ${clock(c.failedCaptures[0], now)} – ` +
          `${clock(c.failedCaptures.at(-1), now)}${reasons ? ` — ${reasons}` : ''}`,
      )
      const perHour = {}
      for (const ts of c.failedCaptures) {
        const k = `${dayOf(ts).slice(5)} ${String(local(ts).getUTCHours()).padStart(2, '0')}h`
        perHour[k] = (perHour[k] || 0) + 1
      }
      for (const [k, n] of Object.entries(perHour)) console.log(`    ${k}  ${'#'.repeat(n)} ${n}`)
    }
    if (c.staleSkips) console.log(`  ${c.staleSkips} captures skipped because the picture was frozen`)
    // In time order, so an address change between a working capture and a
    // failing one reads straight down the page.
    const events = [...c.transitions, ...c.diagnostics].sort((a, b) => a.ts - b.ts)
    for (const e of events) console.log(`  ${clock(e.ts, now)}  ${e.msg}`)
    const h = health[camera]
    if (h?.unreachable)
      console.log(`  health doc: UNREACHABLE since ${clock(h.unreachableSince, now)} — ${h.failReason || '?'}`)
    if (h?.stale) console.log(`  health doc: STALLED, picture unchanged since ${clock(h.lastChangeAt, now)}`)
    console.log('')
  }

  // The structured detail of the most recent diagnostics run: the cause chain
  // per network layer, and the address our requests left from.
  const lastDetail = entries.filter((e) => e.detail?.tcp443).at(-1)
  if (lastDetail) {
    console.log(`Latest network diagnostics (${clock(lastDetail.ts, now)}), in full:`)
    const d = { ...lastDetail.detail }
    delete d.message
    delete d.severity
    console.log(JSON.stringify(d, null, 2))
    console.log('')
  }

  if (args.includes('--lines')) {
    console.log('Log lines:')
    for (const e of entries) console.log(`  ${clock(e.ts, now)}  ${e.msg}`)
  } else if (entries.length) {
    console.log(`${entries.length} log lines read — add "-- --lines" to print them all.`)
  } else {
    console.log('No camera lines in the log for that window — nothing failed, stalled or was diagnosed.')
  }
}

// Run only as a script, so the tests can import the pure helpers above.
if (import.meta.url === pathToFileURL(process.argv[1] || '').href) await main()
