import { logger } from 'firebase-functions/logger'
import { createHash } from 'node:crypto'
import { getStorage } from 'firebase-admin/storage'
import { FieldValue } from 'firebase-admin/firestore'
import sharp from 'sharp'
import { isRecent, nowInVancouver, timeToDate, dayjs, TZ } from './time.js'
import { classifyLineup, lineupModelVersion, modelUsable } from './lineup-classifier.js'
import { isDarkAt } from './daylight.js'
import { classifyTerminal, terminalModelVersion } from './terminal-classifier.js'
import { upsertBowenSailing } from './bowen-sailings-aggregate.js'
import { updateSailingStatus } from './helpers.js'
import { crosswalkRobotStep, MAX_GAP_MS } from './crosswalk-robot.js'
import {
  robotMayFillCrosswalk,
  MIN_ALL_EMPTY_FRAMES,
  FULL_TAIL_FRAMES,
  FULL_CONFIDENT_P,
} from './lineup-labels.js'
import {
  lastBowenDeparture,
  bowenArrivalForCurrentCycle,
  arrivalSignalAvailable,
  timelapseDecision,
  departureTimelapseDecision,
} from './webcam-decision.js'
import {
  recordFrame,
  recordFetchFailure,
  staleSkipMessage,
  CAMERA_BOWEN,
  CAMERA_COMMUNITY,
} from './webcam-health.js'
import { maybeDiagnoseUnreachable, noteReachable } from './webcam-diagnose.js'

// Re-exported so existing imports of the decision logic from this file (and
// the test suite) keep working — the actual definitions now live in
// webcam-decision.js, which has no Storage/logger/sharp dependencies and is
// therefore safe to import from the client bundle (see HomePage.vue's
// debug-info capture).
export {
  lastBowenDeparture,
  bowenArrivalForCurrentCycle,
  arrivalSignalAvailable,
  timelapseDecision,
  departureTimelapseDecision,
}

// Photo filenames are timestamped and never rewritten, so browsers can cache
// them forever — without this, GCS's default 1-hour max-age makes every
// return visit re-download ~hundreds of KB per photo.
const IMMUTABLE_CACHE = 'public, max-age=31536000, immutable'

const WEBCAM_URL = 'https://ccimg.bcferries.com/cc/support/terminals/cam1_bow.jpg'
const COMMUNITY_WEBCAM_URL = 'https://ferrycamera.bowencommunitycentre.com/snapshot.jpg'
const SAMPLE_COUNT = 3
const SAMPLE_DELAY_MS = 1000
// The terminal equivalent, for the departure timelapse's 1-minute cadence.
// Every terminal rule ("two consecutive empty frames", "FULL_TAIL_FRAMES
// confidently-cars frames") means consecutive *in time*, but the streaming
// state is just counters on the doc — they can't tell a real run from one
// stitched across a gap. A stalled camera (or any capture outage) is exactly
// that gap, so frames either side of one must not confirm each other.
const TERMINAL_FRAME_GAP_MAX_MS = 3 * 60 * 1000

// Logs which sailing a capture was attributed to and how late that sailing
// is against its scheduled time — the trace needed to reconstruct why a
// frame landed where it did after the fact (see scheduleWindowEnd in
// matching.js, and the debug-info capture on HomePage.vue which surfaces
// the same lateness/window numbers live). A `warn` once lateness passes
// LATE_ATTRIBUTION_WARN_MIN makes sustained delays searchable in Cloud
// Functions logs even when nobody's watching the departures page.
const LATE_ATTRIBUTION_WARN_MIN = 45

function logAttribution(kind, decision, now) {
  const t = timeToDate(decision.sailingTime)
  const lateMin = t ? Math.round(now.diff(t, 'minute')) : null
  const msg = `${kind} attributed to ${decision.sailingTime}` +
    (lateMin != null ? ` (${lateMin}m late)` : ' (unknown lateness)')
  if (lateMin != null && lateMin >= LATE_ATTRIBUTION_WARN_MIN) {
    logger.warn(msg)
  } else {
    logger.log(msg)
  }
}

// Why a fetch failed, as specifically as the runtime will say. Node's fetch
// reports every network failure as the bare "fetch failed"; the real reason
// (UND_ERR_CONNECT_TIMEOUT, ECONNRESET, ENOTFOUND…) is on `cause`.
export function fetchFailureReason(e) {
  const cause = e?.cause?.code || e?.cause?.message
  const message = e?.message || String(e)
  return cause ? `${message} (${cause})` : message
}

// The community camera's host has, for days at a time, dropped every
// connection from the address this function calls from while answering the
// rest of the world (2026-12-10, 2026-12-14 — docs/webcams.md §Unreachable
// cameras). The app's own site can fetch it for us: a proxy rule there
// (scripts/generate-netlify-redirects.mjs) serves the camera's snapshot from
// a different network. Used ONLY when the direct fetch fails, so a healthy
// camera never touches it. Production only unless WEBCAM_RELAY_BASE is set.
const RELAY_BASES = { 'bowen-ferry': 'https://app.bowenlift.com' }
const RELAY_TIMEOUT_MS = 15000

export function communityRelayBase() {
  if (process.env.WEBCAM_RELAY_BASE) return process.env.WEBCAM_RELAY_BASE
  return RELAY_BASES[process.env.GCLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT] || null
}

// A fresh URL per sample: the camera sends a 30-day cache lifetime, so both
// the path and the query are unique to keep any cache in between from
// answering with an old frame. (If one did anyway, the stalled-camera check
// would catch the repeat rather than file it as new.)
export function communityRelayUrl(now = Date.now()) {
  const base = communityRelayBase()
  return base ? `${base}/camera/community/${now}.jpg?t=${now}` : null
}

const isJpeg = (buf) => buf.length > 2 && buf[0] === 0xff && buf[1] === 0xd8

// Direct fetches known to be failing, per URL, so an outage costs one
// 10-second probe per capture instead of three before the relay is tried.
const directDown = new Set()
export function _resetDirectDown() {
  directDown.clear()
}

// Returns the sample buffers, with on the array:
//   via          'direct' | 'relay' — how the samples were fetched
//   directError  why the direct fetch failed, when it did
//   lastError    the reason to record when NOTHING came back ("direct: …;
//                relay: …" when a relay was tried too)
// `relayUrl` (optional) is a function returning a fresh relay URL per sample.
export async function captureSamples(url, { relayUrl = null } = {}) {
  const samples = []
  samples.via = 'direct'
  const relayAvailable = Boolean(relayUrl?.())
  for (let i = 0; i < SAMPLE_COUNT; i++) {
    if (i > 0) await new Promise(r => setTimeout(r, SAMPLE_DELAY_MS))
    // How long each attempt took is half the diagnosis: ~10 s is a connect
    // timeout (packets dropped), milliseconds is a refusal or a DNS failure.
    const t0 = Date.now()
    try {
      const res = await fetch(url)
      // An error response still has a body, and pickBestFrame prefers the
      // LARGEST buffer when no two samples match — so an HTML error page can
      // outweigh a real 14 KB terminal JPEG and get stored as a .jpg. Reject
      // it here: a camera answering with errors is a failed camera, and
      // "no samples" is already handled by every caller.
      if (!res.ok) {
        samples.lastError = `HTTP ${res.status}`
        logger.warn(
          `Webcam sample ${i} returned HTTP ${res.status} for ${url} after ${Date.now() - t0}ms ` +
            `(server: ${res.headers?.get('server') || '?'}, type: ${res.headers?.get('content-type') || '?'})`,
        )
        continue
      }
      const buf = Buffer.from(await res.arrayBuffer())
      if (buf.length === 0) {
        logger.warn(`Webcam sample ${i} was empty for ${url}`)
        samples.lastError = 'empty response'
        continue
      }
      samples.push(buf)
    } catch (e) {
      samples.lastError = fetchFailureReason(e)
      logger.warn(
        `Webcam sample ${i} failed for ${url} after ${Date.now() - t0}ms:`,
        samples.lastError,
      )
      // Already known to be failing and there is a relay to fall back on: one
      // failed probe is enough, don't spend another 20 s confirming it.
      if (i === 0 && relayAvailable && directDown.has(url)) break
    }
  }

  if (samples.length > 0) {
    directDown.delete(url)
    // Note (rarely, never awaited) the address a working fetch left from.
    noteReachable(url)
    return samples
  }

  directDown.add(url)
  samples.directError = samples.lastError || 'no samples'
  if (relayAvailable) {
    let relayError = null
    for (let i = 0; i < SAMPLE_COUNT; i++) {
      if (i > 0) await new Promise(r => setTimeout(r, SAMPLE_DELAY_MS))
      const target = relayUrl()
      const t0 = Date.now()
      try {
        const res = await fetch(target, { signal: AbortSignal.timeout(RELAY_TIMEOUT_MS) })
        const type = res.headers?.get('content-type') || '?'
        if (!res.ok) {
          relayError = `HTTP ${res.status}`
          logger.warn(
            `Webcam relay sample ${i} returned HTTP ${res.status} for ${target} after ${Date.now() - t0}ms (type: ${type})`,
          )
          continue
        }
        const buf = Buffer.from(await res.arrayBuffer())
        // The site answers unknown paths with a web page; only a JPEG is a frame.
        if (!isJpeg(buf)) {
          relayError = `not a JPEG (${type}, ${buf.length}B)`
          logger.warn(`Webcam relay sample ${i} was ${relayError} for ${target}`)
          continue
        }
        samples.push(buf)
      } catch (e) {
        relayError = fetchFailureReason(e)
        logger.warn(
          `Webcam relay sample ${i} failed for ${target} after ${Date.now() - t0}ms:`,
          relayError,
        )
      }
    }
    if (samples.length > 0) {
      samples.via = 'relay'
      logger.warn(
        `Webcam relay used for ${url}: ${samples.length} of ${SAMPLE_COUNT} samples through ` +
          `${communityRelayBase()} — direct fetch failed (${samples.directError})`,
      )
    } else {
      samples.lastError = `direct: ${samples.directError}; relay: ${relayError || 'no samples'}`
      logger.warn(`Webcam relay failed for ${url} as well — ${samples.lastError}`)
    }
  }
  // The direct fetch got nothing: probe each network layer (throttled,
  // deployed functions only) so the log says where it stops — and whether
  // the relay can see the camera, even when it just did the job.
  await maybeDiagnoseUnreachable(url, { relayUrl: relayAvailable ? relayUrl() : null })
  return samples
}

// The community camera serves 1280×720 JPEGs at ~400 KB — far more than the
// card-sized display needs, and the departures page shows hundreds of them.
// Halve the dimensions and re-encode (~40–60 KB). Compression failure must
// never lose a capture: fall back to the original bytes.
export async function compressSnapshot(buf) {
  try {
    const { width } = await sharp(buf).metadata()
    if (!width) return buf
    return await sharp(buf)
      .resize({ width: Math.round(width / 2) })
      .jpeg({ quality: 80 })
      .toBuffer()
  } catch (e) {
    logger.warn('Snapshot compression failed, storing original:', e.message)
    return buf
  }
}

function pickBestFrame(samples) {
  const byHash = {}
  for (const buf of samples) {
    const h = createHash('md5').update(buf).digest('hex')
    if (!byHash[h]) byHash[h] = []
    byHash[h].push(buf)
  }
  const dupes = Object.values(byHash).find(g => g.length >= SAMPLE_COUNT - 1)
  return dupes ? dupes[0] : samples.sort((a, b) => b.length - a.length)[0]
}

export async function captureBowenWebcam(db, sailingKey, sailingTime, dateIso, recentTime) {
  if (!isRecent(recentTime || sailingTime, 10 * 60 * 1000)) return
  const statusRef = db.collection('sailingStatus').doc(sailingKey)
  const snap = await statusRef.get()
  if (!snap.exists) return
  if (snap.data().webcamSnapshotPath) return

  const samples = await captureSamples(WEBCAM_URL)
  if (samples.length === 0) {
    logger.error('All webcam samples failed for', sailingKey)
    await recordFetchFailure(db, CAMERA_BOWEN, samples.lastError)
    return
  }

  const best = pickBestFrame(samples)
  // A frozen camera would file last hour's picture as this sailing's departure
  // photo. Skipping leaves webcamSnapshotPath unset, so the next poll retries
  // — the photo lands as soon as the camera recovers, inside the 10-min guard.
  const health = await recordFrame(db, CAMERA_BOWEN, best)
  if (health.stale) {
    logger.warn(staleSkipMessage('Departure photo', CAMERA_BOWEN, health))
    return
  }
  const timestamp = Date.now()
  const blobPath = `webcams/bowen/${dateIso}/${sailingKey}_${timestamp}.jpg`
  const bucket = getStorage().bucket()
  const file = bucket.file(blobPath)
  await file.save(best, {
    contentType: 'image/jpeg',
    metadata: { cacheControl: IMMUTABLE_CACHE },
  })
  await file.makePublic()

  const imageUrl = `https://storage.googleapis.com/${bucket.name}/${blobPath}`
  const snapshotKey = `${dateIso}_${sailingTime}_To HSB`
  await db.collection('snapshots').doc('latestBowenDeparture').set({
    imageUrl,
    sailingKey: snapshotKey,
    sailingTime,
    dateIso,
    recordedAt: Date.now(),
  })

  await statusRef.set({ webcamSnapshotPath: blobPath }, { merge: true })
  // recentTime is the actual (matched) departure time — carry it into the
  // aggregate so the departures page can label lateness without waiting for
  // the nightly rebuild to pick up sailingStatus.actualDepartureTime.
  await upsertBowenSailing(db, { dateIso, sailingTime, wp: blobPath, dep: recentTime })
  logger.log(`Saved webcam snapshot: ${blobPath} (${best.length}B, ${samples.length} samples)`)
}

export async function captureBowenCommunityWebcam(db, sailingTime, dateIso, arrivalTime) {
  // Stale-poll guard on the ARRIVAL's recency, not the sailing's scheduled
  // time: a late boarder's target sailing is already minutes past its
  // scheduled time when the ferry docks (arrivalLineupTarget keeps such a
  // sailing as the target on purpose), so gating on sailingTime would skip
  // the photo for any ferry running >10 min late — the exact case the
  // late-boarder targeting exists for. An arrival event older than 10 min is
  // a replayed/stale log, not a fresh docking.
  if (!isRecent(arrivalTime, 10 * 60 * 1000)) return
  const arrivalRef = db.collection('snapshots').doc('latestBowenArrival')
  const snap = await arrivalRef.get()
  if (snap.exists && snap.data().arrivalTime === arrivalTime) return

  const samples = await captureSamples(COMMUNITY_WEBCAM_URL, { relayUrl: communityRelayUrl })
  if (samples.length === 0) {
    logger.error('All community webcam samples failed')
    await recordFetchFailure(db, CAMERA_COMMUNITY, samples.lastError)
    return
  }

  const raw = pickBestFrame(samples)
  // Freshness is judged on the raw upstream bytes, before compression, and
  // before anything is written: a stalled community cam would otherwise file
  // a photo of the previous cycle's lineup as this arrival's. The arrival
  // singleton is left untouched, so the next poll retries.
  const health = await recordFrame(db, CAMERA_COMMUNITY, raw, undefined, { via: samples.via })
  if (health.stale) {
    logger.warn(staleSkipMessage('Arrival photo', CAMERA_COMMUNITY, health))
    return
  }

  const best = await compressSnapshot(raw)
  const timestamp = Date.now()
  const blobPath = `webcams/community/${dateIso}/${sailingTime}_To HSB_${timestamp}.jpg`
  const bucket = getStorage().bucket()
  const file = bucket.file(blobPath)
  await file.save(best, {
    contentType: 'image/jpeg',
    metadata: { cacheControl: IMMUTABLE_CACHE },
  })
  await file.makePublic()

  const imageUrl = `https://storage.googleapis.com/${bucket.name}/${blobPath}`
  const snapshotKey = `${dateIso}_${sailingTime}_To HSB`
  await arrivalRef.set({
    imageUrl,
    arrivalTime,
    sailingKey: snapshotKey,
    dateIso,
    recordedAt: Date.now(),
  })

  // Stamp the sailing the lineup photo predicts (the next Bowen departure), so
  // past sailings keep a pointer to their arrival photo after the singleton
  // doc moves on. Re-captures overwrite: the newest lineup photo wins.
  await db.collection('sailingStatus').doc(snapshotKey).set(
    {
      sailingKey: snapshotKey,
      sailingTime,
      direction: 'To HSB',
      dateIso,
      communitySnapshotPath: blobPath,
      communityArrivalTime: arrivalTime,
    },
    { merge: true },
  )
  await upsertBowenSailing(db, { dateIso, sailingTime, cp: blobPath, ca: arrivalTime })

  logger.log(`Saved community webcam snapshot: ${blobPath} (${best.length}B, ${samples.length} samples)`)
}

// The crosswalk robot's next check photo (see crosswalk-robot.js): set when a
// frame leaves its call open, taken on the next poll instead of waiting for
// the 5-min frame. In memory only — a cold start just drops it, and the open
// check then finishes on the regular 5-min frames (within MAX_GAP_MS).
let lineupCheck = null
export function _resetLineupCheck() {
  lineupCheck = null
}

export async function captureLineupTimelapse(db, data) {
  const now = nowInVancouver()
  let decision = timelapseDecision(data, now)
  if (!decision.capture && !decision.classifyFirst && lineupCheck) {
    const d = timelapseDecision(data, now, { offCadence: true })
    const key = d.sailingTime && `${data.dateIso}_${d.sailingTime}_To HSB`
    if (key === lineupCheck.snapshotKey && now.valueOf() < lineupCheck.until) {
      // Saved whatever it shows: the check frames are the robot's evidence.
      decision = { ...d, capture: true, classifyFirst: false, check: true }
    } else {
      lineupCheck = null
    }
  }
  if (!decision.capture && !decision.classifyFirst) return
  // Classify-first probe (wait gate after the previous departure, or the
  // whole cycle of a post-9pm sailing): the frame is only worth saving if
  // the classifier says the lineup is (or was — sticky) full, so without a
  // usable model there is nothing to do — skip even the fetch.
  if (decision.classifyFirst && !modelUsable()) return

  const samples = await captureSamples(COMMUNITY_WEBCAM_URL, { relayUrl: communityRelayUrl })
  if (samples.length === 0) {
    logger.error('All lineup timelapse samples failed')
    await recordFetchFailure(db, CAMERA_COMMUNITY, samples.lastError)
    return
  }

  const raw = pickBestFrame(samples)
  // Stalled community cam → no frame and, crucially, no crosswalk verdict.
  // Running the classifier on a frozen picture is the dangerous failure: it
  // would keep re-asserting whatever the last live frame showed, and because
  // crosswalkFullAtAuto is permanent and sticky, one bad detection during an
  // outage would pin a wrong "full to crosswalk" time on the sailing and turn
  // every later probe into an unconditional save.
  const health = await recordFrame(db, CAMERA_COMMUNITY, raw, undefined, { via: samples.via })
  if (health.stale) {
    logger.warn(staleSkipMessage('Lineup timelapse', CAMERA_COMMUNITY, health))
    return
  }

  const best = await compressSnapshot(raw)
  const timestamp = Date.now()

  // Classified before the upload (same compressed buffer as always, so
  // training stays consistent): a classify-first probe writes nothing unless
  // the lineup is already full — or was already detected full (sticky).
  //
  // DARK frames are never classified. Unlike the terminal cam (which
  // auto-exposes and where night verdicts proved worth keeping), the
  // community cam genuinely goes black below civil twilight (median frame
  // luminance 0.16 vs 0.47 by day), the model has ~zero labeled dark
  // training frames, and it misreads headlight/streetlight blobs as a
  // queue: of 26 dark detections in the 2026-09-05 archive analysis
  // (training-data/experiments/dark-frame-analysis.mjs), none was
  // human-confirmed, 9 were explicitly refuted, and 14 sat on sailings
  // riders tagged Not Full. crosswalkFullAtAuto is permanent and sticky, so
  // one dark false positive pins a wrong "full to crosswalk" on the sailing
  // and files a wrong robot report. No verdict also means a dark
  // classify-first probe saves nothing — junk night frames stop
  // accumulating. Unconditional captures still save (frames stay taggable,
  // and they build the dark archive a future night model needs).
  const verdict = isDarkAt(timestamp) ? null : await classifyLineup(best, undefined, { ts: timestamp })
  // No verdict, no check: an unclassified frame can't settle anything.
  if (!verdict) lineupCheck = null

  const snapshotKey = `${data.dateIso}_${decision.sailingTime}_To HSB`
  // At most ONE sailingStatus read per invocation: shared by the sticky
  // check below and the pending/auto logic further down.
  let cur = null
  if (verdict || decision.classifyFirst) {
    const snap = await db.collection('sailingStatus').doc(snapshotKey).get()
    cur = snap.exists ? snap.data() : {}
  }

  if (decision.classifyFirst && !verdict?.fullToCrosswalk) {
    // Sticky detection: once the robot has a call on this sailing (open or
    // confirmed — crosswalkRobot; crosswalkFullAtAuto / crosswalkAutoPending
    // on pre-deploy docs), every frame keeps saving until the arrival stop,
    // negatives included — they are what withdraws a wrong call. A
    // non-sticky negative probe is discarded: 1 read, no writes.
    if (!cur.crosswalkRobot && !cur.crosswalkFullAtAuto && !cur.crosswalkAutoPending) return
  } else if (decision.classifyFirst) {
    logger.log(
      `Lineup probe positive (p=${verdict.probability.toFixed(2)}) — capturing frame for ${decision.sailingTime}`,
    )
  }

  // Under webcams/ so cleanupOldWebcams ages frames out; the _{epoch}.jpg
  // suffix keeps the client's captureTimeLabel() parsing working.
  const blobPath = `webcams/community/${data.dateIso}/timelapse/${decision.sailingTime}_To HSB_${timestamp}.jpg`
  const bucket = getStorage().bucket()
  const file = bucket.file(blobPath)
  await file.save(best, {
    contentType: 'image/jpeg',
    metadata: { cacheControl: IMMUTABLE_CACHE },
  })
  await file.makePublic()

  // Automated crosswalk detection (no-op until a trained model is committed —
  // see lib/lineup-classifier.js): the robot reports on the first positive
  // frame, then checks itself with 1-minute photos and confirms or withdraws
  // — and keeps correcting itself until the ferry is back at Bowen. All the
  // rules are in crosswalk-robot.js. Its report (crosswalkFullAt +
  // crosswalkSource:'robot') is only filed when no rider mark exists and no
  // fresher rider "not yet" refute blocks it (robotMayFillCrosswalk), and it
  // only ever withdraws its own report — riders always overwrite or refute
  // it (see user-lineup.js). crosswalkFullAtAuto follows the robot's
  // confirmed call; crosswalkRobotLog keeps every change for scoring.
  const step = crosswalkRobotStep(cur || {}, verdict, timestamp, {
    arrived: Boolean(decision.arrived),
    mayFill: robotMayFillCrosswalk,
    DELETE: FieldValue.delete(),
    model: lineupModelVersion(),
  })
  if (step.event) step.fields.crosswalkRobotLog = FieldValue.arrayUnion(step.event)
  lineupCheck = step.check ? { snapshotKey, until: timestamp + MAX_GAP_MS } : null

  await db.collection('sailingStatus').doc(snapshotKey).set(
    {
      sailingKey: snapshotKey,
      sailingTime: decision.sailingTime,
      direction: 'To HSB',
      dateIso: data.dateIso,
      lineupTimelapsePaths: FieldValue.arrayUnion(blobPath),
      ...step.fields,
    },
    { merge: true },
  )
  // The robot's confirmed call (cwa/cwp) feeds the departures page's "Robot
  // says…" agree-tag; its report (cw/cws) fills the gap when no rider marked.
  await upsertBowenSailing(db, {
    dateIso: data.dateIso,
    sailingTime: decision.sailingTime,
    addLineupTs: timestamp,
    ...step.agg.set,
    ...(step.agg.clear.length ? { clearKeys: step.agg.clear } : {}),
  })

  logAttribution('Lineup timelapse', decision, now)
  if (step.event) {
    const e = step.event
    logger.log(
      `Crosswalk robot ${e.ev} for ${decision.sailingTime} (p=${e.p}${decision.check ? ', check photo' : ''}` +
        `${e.at ? `, call ${dayjs(e.at).tz(TZ).format('HH:mm:ss')}` : ''})`,
    )
  }
  logger.log(`Saved lineup timelapse frame: ${blobPath} (${best.length}B${decision.check ? ', check photo' : ''})`)
  return { robotReported: step.changed }
}

export async function captureDepartureTimelapse(db, data) {
  const now = nowInVancouver()
  const decision = departureTimelapseDecision(data, now)
  if (!decision.capture) return

  const samples = await captureSamples(WEBCAM_URL)
  if (samples.length === 0) {
    logger.error('All departure timelapse samples failed')
    await recordFetchFailure(db, CAMERA_BOWEN, samples.lastError)
    return
  }

  // Terminal cam is already low-resolution (~14 KB); keep it uncompressed to
  // preserve detail (potential future departure-fullness ML), like the single
  // departure photo (captureBowenWebcam).
  const best = pickBestFrame(samples)
  // Stalled terminal cam → no frame and no cars/empty verdict. This one is the
  // worst to get wrong: a frozen empty berth would repeat the "no cars" read
  // every minute and confirm a not-full verdict out of a single stale image,
  // filing a robot capacity report against the sailing.
  const health = await recordFrame(db, CAMERA_BOWEN, best)
  if (health.stale) {
    logger.warn(staleSkipMessage('Departure timelapse', CAMERA_BOWEN, health))
    return
  }
  const timestamp = Date.now()
  const blobPath = `webcams/bowen/${data.dateIso}/timelapse/${decision.sailingTime}_To HSB_${timestamp}.jpg`
  const bucket = getStorage().bucket()
  const file = bucket.file(blobPath)
  await file.save(best, {
    contentType: 'image/jpeg',
    metadata: { cacheControl: IMMUTABLE_CACHE },
  })
  await file.makePublic()

  // Terminal-cars detection (no-op until a trained model is committed — see
  // lib/terminal-classifier.js). Streaming form of the one-way EMPTY-GAP
  // rule in terminalEmptyFrameTs() (lineup-labels.js, 2026-10-19): a
  // not-full verdict needs two CONSECUTIVE empty frames after loading
  // (SOLID cars) was seen, and nothing after that undoes it.
  //  - a lone empty frame is noise → parks as terminalEmptyPending;
  //  - a lone cars frame is likelier a model false positive than a real
  //    queue → parks as terminalCarsPending: it breaks an empty run but
  //    doesn't (yet) count as cars;
  //  - two consecutive cars frames = SOLID: sets terminalCarsSeen (the
  //    cars-first guard). Cars after a stamped verdict are late arrivals —
  //    they rolled up after everyone waiting had boarded — so the stamp
  //    stays (the 2026-08-16 tail rule cleared it here; Tom, 2026-10-19).
  // Once stamped, later EMPTY frames never move the ts (first qualifying
  // pair, matching the batch rule). Human reports never touch the auto
  // fields (they overwrite only lastCapacity/capacitySource).
  const snapshotKey = `${data.dateIso}_${decision.sailingTime}_To HSB`
  const terminalFields = {}
  let firstConfirm = false
  let firstFullConfirm = false
  let fullCleared = false
  let curCapacitySource = null
  let curLastCapacity = null
  const verdict = await classifyTerminal(best, undefined, { ts: timestamp })
  if (verdict) {
    const snap = await db.collection('sailingStatus').doc(snapshotKey).get()
    const cur = snap.exists ? snap.data() : {}
    curCapacitySource = cur.capacitySource || null
    curLastCapacity = cur.lastCapacity || null

    // Frames either side of a capture gap aren't consecutive, so the in-flight
    // run/pending state doesn't carry across one — otherwise the first frame
    // after a stalled camera recovers could confirm a pending parked before
    // the outage, asserting a two-frame agreement that never happened. Only
    // the in-flight counters reset; cumulative facts (terminalCarsSeen,
    // terminalEmptySeen) and already-confirmed verdicts are unaffected.
    const gapBroken =
      cur.terminalLastFrameTs != null &&
      timestamp - cur.terminalLastFrameTs > TERMINAL_FRAME_GAP_MAX_MS
    if (gapBroken) {
      logger.warn(
        `Terminal frame gap of ${Math.round((timestamp - cur.terminalLastFrameTs) / 60000)}m ` +
          `for ${snapshotKey} — resetting in-flight cars/empty/full run state`,
      )
      if (cur.terminalCarsPending) terminalFields.terminalCarsPending = FieldValue.delete()
      if (cur.terminalEmptyPending) terminalFields.terminalEmptyPending = FieldValue.delete()
      if (cur.terminalFullRun) terminalFields.terminalFullRun = 0
    }
    const prev = gapBroken
      ? { ...cur, terminalCarsPending: null, terminalEmptyPending: null, terminalFullRun: 0 }
      : cur
    // NO crosswalk veto here (tried 2026-08-10, removed 2026-08-16): a lineup
    // reaching the crosswalk does NOT contradict an empty terminal. A long
    // line that all gets aboard is exactly "everyone waiting got on" — the
    // two observations are independent, and suppressing the empty pair threw
    // away the informative busy-but-everyone-fit sailings. The crosswalk
    // signal is a veto for FULL, not for not-full: no crossing means the
    // ferry was definitely not full (notFullByCrosswalk), and since the only
    // "full" claim anywhere comes from the crosswalk classifier itself, that
    // veto is inherent rather than something to enforce here.
    //
    // NOTE on dark frames (lib/daylight.js): below civil twilight the model
    // misreads headlights (~2× the daytime error) — dark frames still count
    // (an exclusion was tried 2026-08-11 and rolled back: it also silenced
    // ~50 CORRECT night verdicts); the report page marks them so night
    // verdicts are easy to eyeball, and a dedicated night model is the
    // winter plan.
    if (verdict.carsPresent === true) {
      if (prev.terminalEmptyPending) terminalFields.terminalEmptyPending = FieldValue.delete()
      if (prev.terminalCarsPending) {
        // Second consecutive cars frame — solid: loading has been seen. A
        // stamped not-full verdict is untouched (one-way rule).
        if (!cur.terminalCarsSeen) terminalFields.terminalCarsSeen = true
        terminalFields.terminalCarsPending = FieldValue.delete()
      } else {
        terminalFields.terminalCarsPending = { ts: timestamp }
      }
    } else if (verdict.carsPresent === null) {
      // Unknown (reserved for e.g. a future night model declining to
      // answer): confirms nothing, counts as nothing — breaks both the
      // empty run and cars solidity.
      if (prev.terminalEmptyPending) terminalFields.terminalEmptyPending = FieldValue.delete()
      if (prev.terminalCarsPending) terminalFields.terminalCarsPending = FieldValue.delete()
    } else {
      // Empty frame. An isolated preceding cars frame was a blip: forget it.
      if (prev.terminalCarsPending) terminalFields.terminalCarsPending = FieldValue.delete()
      const emptySeen = (cur.terminalEmptySeen || 0) + 1
      terminalFields.terminalEmptySeen = emptySeen
      // Cars-first guard, softened by the long quiet window (mirrors
      // MIN_ALL_EMPTY_FRAMES in the batch rule).
      const confirmable = cur.terminalCarsSeen || emptySeen >= MIN_ALL_EMPTY_FRAMES
      if (cur.ferryNotFullAuto) {
        // Already stamped in this tail — keep the original confirming ts.
      } else if (prev.terminalEmptyPending && confirmable) {
        terminalFields.terminalEmptyFrameTs = timestamp
        terminalFields.ferryNotFullAuto = true
        terminalFields.terminalEmptyProb = Math.round((1 - verdict.probability) * 1000) / 1000
        const modelVersion = terminalModelVersion()
        if (modelVersion != null) terminalFields.terminalAutoModel = modelVersion
        firstConfirm = true
      } else if (!prev.terminalEmptyPending) {
        // Including after a gap: the pending from before the outage was
        // dropped above, so this frame starts a fresh run rather than
        // silently leaving the sailing with no pending at all.
        terminalFields.terminalEmptyPending = { ts: timestamp }
      }
    }

    // FULL verdict, streaming form of terminalFullAtDeparture()
    // (lineup-labels.js): FULL_TAIL_FRAMES consecutive confidently-cars
    // frames (p >= FULL_CONFIDENT_P — stricter than the 0.5 cars call)
    // running through the window's end mean cars were still waiting when
    // the ferry left. The run counter makes "through the end" streamable:
    // any sub-0.7 frame resets it AND clears a stamped full verdict, so the
    // final state after the last frame equals the batch rule. Gated on the
    // crosswalk (Tom's rule: the lineup never reaching the crosswalk vetoes
    // any full claim). The EFFECTIVE mark decides: the robot's own detection
    // is copied into it when its call stands (crosswalk-robot.js report())
    // and a rider's "not yet" clears it, so crosswalkFullAtAuto on its own
    // is an overruled detection and must not open the gate (2026-10-17: a
    // refuted 09:30 detection let a full stamp through on the 10:00).
    // Limitation: a crosswalk verdict landing after the window's last frame
    // means the server never stamps; the browser mirror recomputes it.
    // A stamped not-full outranks it (lineup-labels.js): four confident
    // cars frames after the lane emptied are late arrivals, not a full
    // ferry, so no full stamp lands on a not-full sailing.
    if (verdict.probability >= FULL_CONFIDENT_P) {
      const fullRun = (prev.terminalFullRun || 0) + 1
      terminalFields.terminalFullRun = fullRun
      const crosswalkOk = cur.crosswalkFullAt != null
      if (fullRun >= FULL_TAIL_FRAMES && crosswalkOk && !cur.ferryFullAuto && !cur.ferryNotFullAuto) {
        terminalFields.ferryFullAuto = true
        terminalFields.terminalFullProb = Math.round(verdict.probability * 1000) / 1000
        const modelVersion = terminalModelVersion()
        if (modelVersion != null) terminalFields.terminalAutoModel = modelVersion
        firstFullConfirm = true
      }
    } else {
      if (cur.terminalFullRun) terminalFields.terminalFullRun = 0
      if (cur.ferryFullAuto) {
        fullCleared = true
        terminalFields.ferryFullAuto = FieldValue.delete()
        terminalFields.terminalFullProb = FieldValue.delete()
        // Shared field: leave it when a not-full stamp (existing, or written
        // by THIS frame's empty branch above) still owns it.
        if (!cur.ferryNotFullAuto && terminalFields.ferryNotFullAuto !== true)
          terminalFields.terminalAutoModel = FieldValue.delete()
        if (cur.capacitySource === 'robot' && cur.lastCapacity === 'Full') {
          // Withdraw only the robot's own 'Full' report.
          terminalFields.lastCapacity = FieldValue.delete()
          terminalFields.capacitySource = FieldValue.delete()
        }
      }
    }
  }

  await db.collection('sailingStatus').doc(snapshotKey).set(
    {
      sailingKey: snapshotKey,
      sailingTime: decision.sailingTime,
      direction: 'To HSB',
      dateIso: data.dateIso,
      departureTimelapsePaths: FieldValue.arrayUnion(blobPath),
      // Capture time of this frame — the next frame checks it to tell a real
      // consecutive run from one stitched across a camera outage.
      terminalLastFrameTs: timestamp,
      ...terminalFields,
    },
    { merge: true },
  )

  // First confirmed verdict → record it as a robot capacity report
  // ('Not Full' or 'Full'; the two can't confirm on the same frame).
  // updateSailingStatus re-reads the doc and enforces automated > user >
  // robot, so a rider tag that landed during this capture is never clobbered.
  let robotReported = false
  const reportedCapacity = firstFullConfirm ? 'Full' : firstConfirm ? 'Not Full' : null
  if (reportedCapacity) {
    const { capacityApplied } = await updateSailingStatus(
      snapshotKey,
      decision.sailingTime,
      'To HSB',
      data.dateIso,
      db,
      { lastCapacity: reportedCapacity, capacitySource: 'robot' },
    )
    robotReported = capacityApplied
  }

  // The auto flags are `true` on a fresh stamp but a FieldValue.delete()
  // sentinel (truthy!) on a cleared one — compare against true explicitly.
  // An invalidated full verdict also withdraws its aggregate key (and the
  // robot's capacity, when the robot's report of THAT verdict was showing).
  // A not-full stamp is never invalidated (one-way rule).
  const clearKeys = []
  if (fullCleared) {
    clearKeys.push('fl')
    if (curCapacitySource === 'robot' && curLastCapacity === 'Full') clearKeys.push('cap', 'src')
  }
  // upsertBowenSailing applies clearKeys AFTER scalars — when this same
  // frame files a fresh robot report (empty frame: full cleared + not-full
  // stamped), the clear must not delete it.
  const aggClearKeys = robotReported ? clearKeys.filter((k) => k !== 'cap' && k !== 'src') : clearKeys
  await upsertBowenSailing(db, {
    dateIso: data.dateIso,
    sailingTime: decision.sailingTime,
    addDepartureTs: timestamp,
    ...(terminalFields.ferryNotFullAuto === true ? { nf: true } : {}),
    ...(terminalFields.ferryFullAuto === true ? { fl: true } : {}),
    ...(robotReported ? { cap: reportedCapacity, src: 'robot' } : {}),
    ...(aggClearKeys.length ? { clearKeys: aggClearKeys } : {}),
  })

  logAttribution('Departure timelapse', decision, now)
  logger.log(`Saved departure timelapse frame: ${blobPath} (${best.length}B)`)
  return { robotReported }
}

export async function cleanupOldWebcams() {
  const bucket = getStorage().bucket()
  const cutoff = nowInVancouver().subtract(42, 'day')
  let deleted = 0
  let failed = 0

  const [files] = await bucket.getFiles({ prefix: 'webcams/' })
  for (const file of files) {
    // getFiles() already returns metadata — a per-file getMetadata() call
    // here would cost one Class B op per stored photo, every night.
    const meta = file.metadata || {}
    if (meta.timeCreated && dayjs(meta.timeCreated) < cutoff) {
      try {
        await file.delete()
        deleted++
      } catch (e) {
        logger.error(`Failed to delete ${file.name}:`, e.message)
        failed++
      }
    }
  }

  logger.log(`Webcam cleanup: deleted ${deleted}, failed ${failed}, remaining ${files.length - deleted}`)
}
