/**
 * scrape-visit-akron-cvb.js
 *
 * Ingests events from Visit Akron / Summit County (the regional CVB) via
 * their Simpleview REST API.
 *
 * Endpoint:  /includes/rest_v2/plugins_events_events_by_date/find/
 * Auth:      a long-lived public token from /plugins/core/get_simple_token/
 *            — same token the browser app uses.
 * Query:     MongoDB-style filter ($and / $in / $date / $gte / $lte) wrapped
 *            in {filter, options, sort, fields}.
 *
 * API quirks worth knowing:
 *   • `date_range.start` and `date_range.end` MUST be at 00:00 in the
 *     client timezone — the API rejects anything else with HTTP 500.
 *     For an Akron-based scraper that means 04:00 UTC during EDT or
 *     05:00 UTC during EST.  We compute the right offset per call.
 *   • Response shape is double-nested: `{ docs: { count, docs: [...] } }`.
 *   • One row per event-occurrence-in-window: a recurring event surfaces
 *     once with `date` set to the next occurrence inside the queried range.
 *     `recid` is stable across runs so we use it as source_id.
 *   • Same Simpleview install also fronts the John S. Knight Center —
 *     JSK events surface in this feed automatically.
 *
 * Geographic scope: every doc is gated with classifySummitLocation on its
 * coords/city — 'out' is skipped, 'unknown' publishes as pending_review.
 * We do NOT trust the CVB's own Summit-County scoping: source-side geo
 * filtering is exactly what failed in the Eventbrite incident (738 NE-Ohio
 * events published despite the API's own location parameters), and this
 * same Simpleview install fronts the John S. Knight Center plus partner
 * listings that can carry regional draws.
 *
 * Usage:
 *   node scripts/scrape-visit-akron-cvb.js
 *
 * Required .env vars:
 *   VITE_SUPABASE_URL         — Supabase project URL
 *   SUPABASE_SERVICE_ROLE_KEY — Supabase service role key
 */

import { pathToFileURL } from 'node:url'
import 'dotenv/config'
import {
  logUpsertResult,
  logScraperError,
  htmlToText,
  inferCategory,
  enrichWithImageDimensions,
  upsertEventSafe,
  linkEventVenue,
  linkEventOrganization,
  ensureVenue,
  ensureOrganization,
} from './lib/normalize.js'
import { preloadSummitCountyBoundary, classifySummitLocation } from './lib/summit-county.js'
// The date-only default-time disclosure lives in lib/ics.js next to the other
// consumers of the same product decision. The CVB feed is not an ICS feed, but
// the note string is what the digest matches on, so it is shared rather than
// re-declared.

// ── Constants ──────────────────────────────────────────────────────────────

const SOURCE_KEY    = 'visit_akron_cvb'
const BASE_URL      = 'https://www.visitakron-summit.org'
const TOKEN_PATH    = '/plugins/core/get_simple_token/'
const EVENTS_PATH   = '/includes/rest_v2/plugins_events_events_by_date/find/'

const DAYS_AHEAD    = 180
// Page size, and the floor the adaptive retry may shrink it to.
//
// The site's edge (Akamai) answers "HTTP 403 Access Denied" to any response
// from this endpoint larger than roughly 250 KB. It is the RESPONSE size, not
// the request, the caller's address or the user agent: measured 2026-11-10
// with the full field list, limit 105 returned 200 (248 KB) and limit 110
// returned 403, from a residential IP, with a bot, Firefox and Chrome UA
// alike; either half of the same window on its own returned 200. At the old
// page size of 200 the first page crossed that line on 2026-09-10 as the
// autumn calendar filled, and every run failed for two months.
//
// 50 rows is about 120 KB today. Descriptions vary, so fetchAllEvents also
// halves the page and retries when a page is refused, down to MIN_PAGE_SIZE.
const PAGE_SIZE     = 50
const MIN_PAGE_SIZE = 5
const MAX_PAGES     = 80      // hard ceiling — sanity guard against runaway pagination (4,000 rows at PAGE_SIZE)
const PAGE_DELAY_MS = 300     // be nice to the CVB

// ── Eastern-midnight ISO helper ────────────────────────────────────────────
//
// The Simpleview events_by_date endpoint validates that date_range bounds
// fall on 00:00 in the requester's local timezone.  We pick the right
// UTC offset based on whether the date falls in Eastern Daylight Time
// (UTC-4, March → November) or Eastern Standard Time (UTC-5).  The
// arithmetic boundary check is only ever evaluated at NOON of the target
// date (see the probe below), so the 00:00-02:00 transition-morning
// ambiguity that made normalize.js switch to Intl cannot occur here.

function nthWeekdayOfMonth(year, month, dayOfWeek, n) {
  const first  = new Date(Date.UTC(year, month, 1))
  const offset = (dayOfWeek - first.getUTCDay() + 7) % 7
  return new Date(Date.UTC(year, month, 1 + offset + (n - 1) * 7))
}

function isEDT(date) {
  const y = date.getUTCFullYear()
  const dstStart = nthWeekdayOfMonth(y, 2,  0, 2)  // 2nd Sunday in March
  const dstEnd   = nthWeekdayOfMonth(y, 10, 0, 1)  // 1st Sunday in November
  return date >= dstStart && date < dstEnd
}

/**
 * Return an ISO timestamp that represents 00:00 ET on the *calendar date*
 * of `local`.  Example: midnight ET on 2026-06-15 (EDT) → "2026-06-15T04:00:00.000Z".
 */
function easternMidnightUtcIso(local) {
  const probe = new Date(Date.UTC(
    local.getFullYear(), local.getMonth(), local.getDate(), 12, 0, 0
  ))
  const offsetHrs = isEDT(probe) ? 4 : 5
  const pad = n => String(n).padStart(2, '0')
  return `${local.getFullYear()}-${pad(local.getMonth() + 1)}-${pad(local.getDate())}T${pad(offsetHrs)}:00:00.000Z`
}

// ── HTTP ───────────────────────────────────────────────────────────────────

async function fetchToken() {
  const res = await fetch(BASE_URL + TOKEN_PATH, {
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; AkronEventsBot/1.0)' },
  })
  if (!res.ok) throw new Error(`Token fetch failed: HTTP ${res.status}`)
  const token = (await res.text()).trim()
  if (!token || token.length < 16) throw new Error(`Token response unexpected: "${token.slice(0, 40)}"`)
  return token
}

/**
 * Fetch a single page of events from the Simpleview rest_v2 endpoint.
 * Returns `{ count, docs }`.
 */
async function fetchEventsPage(token, startIso, endIso, skip, limit = PAGE_SIZE) {
  const query = {
    filter: {
      active: true,
      date_range: {
        start: { '$date': startIso },
        end:   { '$date': endIso },
      },
    },
    options: {
      limit,
      skip,
      count:    true,
      castDocs: false,
      sort:     { date: 1, rank: 1, title_sort: 1 },
      fields:   {
        _id: 1, recid: 1, cms_title: 1, title: 1,
        date: 1, startDate: 1, endDate: 1, nextDate: 1,
        startTime: 1, endTime: 1, recurrence: 1,
        location: 1, address1: 1, city: 1, region: 1, postalCode: 1,
        loc: 1, latitude: 1, longitude: 1,
        linkUrl: 1, hostname: 1, admission: 1,
        description: 1, categories: 1, filter_tags: 1,
        media_raw: 1, accountId: 1,
      },
    },
  }
  const url = BASE_URL + EVENTS_PATH + '?json=' + encodeURIComponent(JSON.stringify(query)) + '&token=' + encodeURIComponent(token)
  const res = await fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (compatible; AkronEventsBot/1.0)',
      'Accept':     'application/json',
    },
  })
  if (!res.ok) {
    const body = await res.text()
    const err = new Error(`Events fetch failed: HTTP ${res.status} ${body.slice(0, 200)}`)
    err.status = res.status
    throw err
  }
  const data = await res.json()
  if (!data || !data.docs) throw new Error(`Unexpected response shape: top-level keys=${Object.keys(data || {}).join(',')}`)
  return data.docs
}

/**
 * The page size to retry with after `err`, or null when the error is not the
 * edge's size refusal or the page cannot shrink further. Pure; exported for
 * tests.
 */
function nextPageSize(limit, err) {
  if (err?.status !== 403) return null
  const smaller = Math.floor(limit / 2)
  return smaller >= MIN_PAGE_SIZE ? smaller : null
}

async function fetchAllEvents({
  fetchPage = fetchEventsPage,
  getToken = fetchToken,
  sleep = (ms) => new Promise(r => setTimeout(r, ms)),
} = {}) {
  const token   = await getToken()
  const today   = new Date();              today.setHours(0, 0, 0, 0)
  const horizon = new Date(today);         horizon.setDate(horizon.getDate() + DAYS_AHEAD)
  const startIso = easternMidnightUtcIso(today)
  const endIso   = easternMidnightUtcIso(horizon)

  console.log(`\n🔍  Querying Visit Akron CVB for events ${today.toISOString().slice(0,10)} → ${horizon.toISOString().slice(0,10)}…`)

  const all = []
  let skip = 0
  let reportedCount = null

  let limit = PAGE_SIZE
  for (let page = 0; page < MAX_PAGES; page++) {
    let result
    try {
      result = await fetchPage(token, startIso, endIso, skip, limit)
    } catch (err) {
      const smaller = nextPageSize(limit, err)
      if (smaller === null) throw err
      console.warn(`  ⚠ Page of ${limit} refused (HTTP 403, response too large for the edge) — retrying with ${smaller}`)
      limit = smaller
      page-- // the refused request fetched nothing; do not spend a page on it
      await sleep(PAGE_DELAY_MS)
      continue
    }
    const { count, docs } = result
    if (reportedCount === null) reportedCount = count

    if (!docs || docs.length === 0) break
    all.push(...docs)
    console.log(`  Page ${page + 1}: ${docs.length} events (total: ${all.length} of ${reportedCount})`)

    if (docs.length < limit) break
    skip += docs.length
    if (page + 1 < MAX_PAGES) await sleep(PAGE_DELAY_MS)
  }

  if (reportedCount != null && all.length < reportedCount) {
    console.warn(`  ⚠ Pagination short by ${reportedCount - all.length} of ${reportedCount}; consider raising MAX_PAGES.`)
  }
  return all
}

// ── Field mapping ──────────────────────────────────────────────────────────

const CATEGORY_OVERRIDES = {
  // Simpleview top-level catNames → v2 slugs.
  // We prefer text-based inferCategory(); these are fallbacks when nothing
  // matches the title. 'family' is an audience, not content — it feeds the
  // is_family facet (pickIsFamily) instead of a category.
  'eat':            'food',
  'drink':          'food',
  'annual events':  'festival',      // CVB's bucket for recurring signature events
  'to do':          null,            // too generic — defer to text inference
  'stay':           null,            // hotel packages, not really events
  'arts & culture': 'visual-art',
  'music':          'music',
  'family':         null,
  'outdoors':       'outdoors',
  'sports':         'sports',
}

/** is_family facet from Simpleview catNames; undefined (not false) when absent. */
function pickIsFamily(doc) {
  return (doc.categories || []).some((c) => /family/i.test(c.catName || '')) || undefined
}

function pickCategory(doc) {
  const text = (doc.description || '')
  const fromText = inferCategory(doc.cms_title || doc.title || '', text)
  if (fromText !== 'other') return fromText
  for (const cat of doc.categories || []) {
    const mapped = CATEGORY_OVERRIDES[(cat.catName || '').toLowerCase().trim()]
    if (mapped) return mapped
  }
  return 'other'
}

function buildTags(doc) {
  const tags = []
  for (const cat of doc.categories || []) {
    const name = (cat.catName || '').toLowerCase().trim()
    if (name && name.length < 30) tags.push(name)
  }
  for (const t of doc.filter_tags || []) {
    if (typeof t === 'string' && t.length < 30) tags.push(t.toLowerCase())
  }
  tags.push('visit-akron')
  return [...new Set(tags)]
}

function parseAdmission(admission) {
  if (!admission) return { price_min: null, price_max: null }
  const s = String(admission).trim().toLowerCase()
  if (/^free\b/.test(s) || s === '0' || s === '$0') return { price_min: 0, price_max: 0 }
  const nums = s.match(/\d+(?:\.\d+)?/g)?.map(Number).filter(n => !isNaN(n))
  if (!nums?.length) return { price_min: null, price_max: null }
  const min = Math.min(...nums)
  const max = Math.max(...nums)
  return { price_min: min, price_max: max > min ? max : null }
}

/**
 * Resolve a Simpleview date field to its **Eastern calendar date** (yyyy-mm-dd).
 *
 * The rest_v2 feed mixes two timestamp conventions for the same calendar day
 * (verified live against recid 1231 on 2026-06-11):
 *
 *   • `startDate`              — midnight ET at the START of the day:
 *                                 "2026-06-20T04:00:00.000Z"  (= Jun 20 00:00 EDT)
 *   • `date`/`nextDate`/`endDate` — one second before midnight at the END of
 *                                 the day: "2026-06-21T03:59:59.000Z"
 *                                 (= Jun 20 23:59:59 EDT — still June 20!)
 *
 * A naive `iso.slice(0, 10)` on the end-of-day shape reads the *UTC* date and
 * lands one calendar day late — that bug shifted every visit_akron_cvb event
 * +1 day. Converting the instant to Eastern time first yields the correct
 * calendar date for BOTH shapes, in both EDT and EST.
 */
function etCalendarDate(iso) {
  if (!iso || typeof iso !== 'string') return null
  const d = new Date(iso)
  if (isNaN(d.getTime())) return null
  const offsetHrs = isEDT(d) ? 4 : 5
  return new Date(d.getTime() - offsetHrs * 3600_000).toISOString().slice(0, 10)
}

/**
 * Combine the event occurrence's Eastern calendar date (see etCalendarDate)
 * with `doc.startTime`/`doc.endTime` (local HH:MM:SS) into proper UTC ISO
 * timestamps for storage.
 */
// SANCTIONED-DEFAULT-TIME
// A CVB doc that gives a date but no parseable startTime gets 9am Eastern.
// That is deliberate, not an oversight. The alternatives were both rejected:
// a null start_at is not storable (every feed orders and filters on it), and
// midnight is actively harmful, because the list, map, first-page, and digest
// feeds all filter `.gte('start_at', now())` with no grace window. A midnight
// row matches at exactly 00:00:00 and then drops out of the entire site from
// 00:00:01 ET on its own day, the one day it matters. A daytime default is
// what keeps a timeless listing visible to the people it is for.
//
// 9am, not the noon most scrapers use, because 9am predates this fix — it is
// retained as-is so already-stored CVB rows see no start_at churn.
//
// The default must never be silent, so buildStartEnd reports whether the time
// was invented; when it was, buildCvbRow marks the row `time_inferred` and
// upsertEventSafe (scripts/lib/normalize.js) appends the shared disclosure
// sentence and flags needs_review — unless a human has locked start_at via
// manual_overrides. The review queue is the only audit trail we have for an
// invented time. Do not "fix" this back to midnight.
const DATE_ONLY_DEFAULT_TIME = '09:00:00'

/** End-of-day ET wall time for a date with no trustworthy end clock. */
const ALL_DAY_END_TIME = '23:59:59'

// RESALE-PARTNER-PLACEHOLDER-TIME
// Resale-partner syndications (SeatGig / FindTick, and anything tagged
// utm_source=CitiesEvent) reach this feed with a uniform 15:30 startTime that
// is a placeholder, not the real show time. Treat their times as absent so
// they take the SANCTIONED-DEFAULT-TIME path above (disclosed + needs_review).
// Gate on provenance (doc.linkUrl), never on the clock value: a first-party
// event that genuinely starts at 15:30 must keep its time.
const RESALE_PARTNER_HOSTS = ['seatgig.com', 'findtick.com']

export function isResalePartnerListing(doc) {
  if (!doc?.linkUrl) return false
  let url
  try {
    url = new URL(doc.linkUrl)
  } catch {
    return false
  }
  if (url.searchParams.get('utm_source')?.toLowerCase() === 'citiesevent') return true
  // The host itself or a true subdomain (tickets.seatgig.com). Suffix-anchored
  // on a dot, so lookalikes such as seatgig.com.evil.example and
  // notseatgig.com are not treated as partners.
  const host = url.hostname.toLowerCase()
  return RESALE_PARTNER_HOSTS.some((h) => host === h || host.endsWith('.' + h))
}

function buildStartEnd(doc) {
  const occurrenceIso = doc.date || doc.nextDate || doc.startDate
  const datePart = etCalendarDate(occurrenceIso)
  if (!datePart) return { start_at: null, end_at: null, timeSynthesized: true }

  // timeSynthesized gates on parse ABSENCE, never on the output value: a doc
  // whose startTime is genuinely 09:00:00 must not be disclosed as invented.
  // Resale-partner times are placeholders (RESALE-PARTNER-PLACEHOLDER-TIME).
  const partner = isResalePartnerListing(doc)
  const parsedStart = partner ? null
    : /^\d{2}:\d{2}:\d{2}$/.test(doc.startTime || '') ? doc.startTime : null
  const startTime = parsedStart ?? DATE_ONLY_DEFAULT_TIME
  const endTime   = partner ? null
    : /^\d{2}:\d{2}:\d{2}$/.test(doc.endTime   || '') ? doc.endTime   : null

  const start_at = easternLocalToUtcIso(`${datePart} ${startTime}`)
  let end_at = endTime
    ? easternLocalToUtcIso(`${useEndDatePart(doc, datePart)} ${endTime}`)
    : null
  // A multi-day partner listing has no trustworthy endTime, but its endDate is
  // still real: keep it visible through the end of that ET day (23:59:59, the
  // all-day end convention in scripts/lib/tribe-events.js) rather than letting
  // the start_at + 24h grace in processEvents drop it after day one.
  if (partner) {
    const endDay = etCalendarDate(doc.endDate)
    if (endDay && endDay !== datePart) end_at = easternLocalToUtcIso(`${endDay} ${ALL_DAY_END_TIME}`)
  }
  return { start_at, end_at, timeSynthesized: parsedStart == null }
}

/**
 * Multi-day events have `endDate` set; use that as the end-side date so the
 * stored end_at reflects the final day's endTime rather than wrapping back.
 * `endDate` uses the end-of-day timestamp shape, so it goes through
 * etCalendarDate like everything else.
 */
function useEndDatePart(doc, fallbackDate) {
  return etCalendarDate(doc.endDate) || fallbackDate
}

/**
 * Convert "YYYY-MM-DD HH:MM:SS" interpreted as Eastern local time to
 * a UTC ISO string. Local copy of easternToIso so this file is self-contained
 * for the Simpleview-specific code path.
 */
function easternLocalToUtcIso(localStr) {
  const [datePart, timePart = '00:00:00'] = localStr.split(' ')
  const [yr, mo, dy] = datePart.split('-').map(Number)
  const [hr, mn, sc] = timePart.split(':').map(Number)
  if (!yr || !mo || !dy) return null
  const localUtcMs = Date.UTC(yr, mo - 1, dy, hr, mn, sc || 0)
  const probe = new Date(localUtcMs + 5 * 3600_000)
  const offsetHrs = isEDT(probe) ? 4 : 5
  return new Date(localUtcMs + offsetHrs * 3600_000).toISOString()
}

function bestImage(media) {
  if (!Array.isArray(media) || !media.length) return null
  // Prefer image mediatype, then lowest sortorder
  const sorted = media
    .filter(m => m && m.mediaurl)
    .sort((a, b) => {
      const aIsImg = (a.mediatype || '').toLowerCase() === 'image'
      const bIsImg = (b.mediatype || '').toLowerCase() === 'image'
      if (aIsImg !== bIsImg) return aIsImg ? -1 : 1
      return (a.sortorder ?? 999) - (b.sortorder ?? 999)
    })
  return sorted[0]?.mediaurl ?? null
}

// ── Venue / Organizer ──────────────────────────────────────────────────────

const venueCache = new Map()

async function ensureEventVenue(doc) {
  const name = (doc.location || '').trim()
  if (!name) return null
  const cacheKey = `${name}|${(doc.city || '').trim()}`
  if (venueCache.has(cacheKey)) return venueCache.get(cacheKey)

  // GeoJSON coordinates are [lng, lat]; latitude/longitude are also returned
  // as separate strings on the doc — fall back to those if loc is missing.
  let lat = null, lng = null
  if (doc.loc?.coordinates?.length === 2) {
    [lng, lat] = doc.loc.coordinates
  } else if (doc.latitude && doc.longitude) {
    lat = parseFloat(doc.latitude) || null
    lng = parseFloat(doc.longitude) || null
  }

  // doc.hostname in Simpleview's payload is the partner-listing's
  // *name* (e.g. "Bath Business Association"), NOT a URL hostname,
  // despite the field name. Past versions of this scraper trusted
  // it as a domain and wrote rows like website="https://All Forward"
  // into the venues table. Only honor doc.hostname when it actually
  // looks like a hostname (has a dot, no whitespace, valid label
  // characters), otherwise leave website unset.
  const candidateWebsite = typeof doc.hostname === 'string'
    ? doc.hostname.replace(/^https?:\/\//, '').trim()
    : ''
  const isRealHostname = /^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}$/i.test(candidateWebsite)
  const website = isRealHostname ? `https://${candidateWebsite}` : undefined

  const venueId = await ensureVenue(name, {
    address: doc.address1 || undefined,
    city:    doc.city     || undefined,
    state:   doc.region   || 'OH',
    zip:     doc.postalCode || undefined,
    lat:     typeof lat === 'number' ? lat : null,
    lng:     typeof lng === 'number' ? lng : null,
    website,
  })
  venueCache.set(cacheKey, venueId)
  return venueId
}

// ── Organizer ("hostname") ─────────────────────────────────────────────────
//
// The CVB is an AGGREGATOR: it republishes events run by partner venues and
// orgs. It must never be credited as the presenter of those events — doing so
// told the public that Visit Akron hosts 45 events it has nothing to do with,
// and sent them the resulting phone calls. See AGGREGATOR_SELF_ORG in
// lib/source-tiers.js for the policy.
//
// The rest_v2 payload does carry a real organizer in `hostname` (already
// requested in the fields list below, previously unused). Audited over the
// full 180-day window on 2026-07-15: populated on 27/106 events (25%), and
// never the CVB itself. Real values look like "Porthouse Theatre", "City of
// Akron", "Highland Square Neighborhood Association", "Bluecoats".
//
// Deliberately NOT used as organizer:
//   - `contact`  — holds a natural PERSON ("Katie Orlando") or a bare phone
//                  number ("8332027626"). People are not organizations.
//   - `host_id`  — an opaque CRM id (populated on 26/106) with no name we can
//                  resolve from this endpoint. `hostname` is not always
//                  present when host_id is.
//   - `location` — that's the venue, handled separately by ensureEventVenue.
//
// Note this feeds ensureOrganization, which matches orgs by exact name and
// then loosely (orgNameKey: "The X" ↔ "X", case, whitespace) — so a hostname
// of "City of Akron" resolves onto the SAME org row that
// scrape-city-of-akron-lock3.js already maintains, rather than minting a
// duplicate. That's why we normalize whitespace but do not otherwise rewrite
// the value.
const MAX_HOSTNAME_LEN = 120

/**
 * Real organizer name from a CVB doc's free-text `hostname`, or null.
 *
 * `hostname` is partner-entered free text, so it needs defensive cleaning
 * before it can become an organization record. Pure + exported for tests.
 */
export function cvbOrganizerName(doc) {
  const raw = doc?.hostname
  if (raw === undefined || raw === null) return null
  // stripHtml is not used here on purpose: it flattens ALL whitespace, which
  // is what we want, but htmlToText is the tag-aware one. hostname is a plain
  // text CRM field with no markup, so a simple collapse is correct.
  const name = String(raw).replace(/\s+/g, ' ').trim()
  if (!name) return null
  // Junk guards: a bare phone number or an email is not an organization name
  // (the sibling `contact` field is full of both, and partners sometimes put
  // the same thing here).
  if (/^[\d\s()+.-]+$/.test(name)) return null
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(name)) return null
  if (name.length < 2 || name.length > MAX_HOSTNAME_LEN) return null
  return name
}

// ── Title normalization ────────────────────────────────────────────────────

/**
 * Clean up CVB titles before insert.
 *
 *   1. Strip the trailing " (NNN)" recid suffix that Simpleview's CMS
 *      bakes into cms_title — pure noise for end users.
 *   2. De-shout titles that arrive in ALL CAPS. The CVB feed mixes
 *      cased and shouted titles inconsistently ("ART AND JEWELRY
 *      FUSION EXPERIENCE" vs. "Roast Battle Cleveland"); we Title-Case
 *      the screamers and leave normal titles alone so we never
 *      down-case a legitimate proper-noun title.
 *
 * Heuristic: a title is "shouted" if at least 6 of its letters are
 * uppercase and ALL letters are uppercase. Single short tokens like
 * "EJ" or "OH" don't trip the threshold.
 */
function normalizeCvbTitle(raw) {
  if (!raw) return ''
  let t = raw.trim().replace(/\s+/g, ' ')
  // Drop the recid suffix: "Art Show (263)" → "Art Show".
  t = t.replace(/\s*\(\d+\)\s*$/, '').trim()
  // De-shout: only if EVERY letter is uppercase and we have enough
  // letters to be confident. Preserves acronyms like "BBQ" inside an
  // otherwise mixed-case title.
  const letters = t.replace(/[^A-Za-z]/g, '')
  if (letters.length >= 6 && letters === letters.toUpperCase()) {
    t = t.toLowerCase().replace(/\b([a-z])/g, (m, c) => c.toUpperCase())
  }
  return t
}

// ── First-party suppression ──────────────────────────────────────────────────
//
// Visit Akron is a tourism aggregator: it re-lists events that a first-party
// scraper already owns. When the CVB title diverges from the official one, the
// cross-source dedupe misses the pair and both go live — e.g. CVB's "Akron Pride
// March & Festival" shadowed akron_pride's "Akron Pride Festival and Equity
// March 2026". We cede those events to the first-party source at ingest (same
// approach as the downtown_akron aggregator suppression), so the canonical
// record is the only one that survives a re-scrape.
const FIRST_PARTY_OWNED_TITLE_PATTERNS = [
  { pattern: /\bakron\s+pride\b/i, scraper: 'akron_pride' },
]

/**
 * True when a CVB title belongs to a first-party scraper and should be ceded
 * (not ingested by the aggregator). Exported for tests.
 */
export function isFirstPartyOwnedTitle(title) {
  return FIRST_PARTY_OWNED_TITLE_PATTERNS.some((p) => p.pattern.test(String(title || '')))
}

// ── Process ────────────────────────────────────────────────────────────────

/**
 * Build the events row for one CVB doc. Pure (no I/O); exported so tests can
 * feed the exact row shape through upsertEventSafe.
 */
export function buildCvbRow(doc, { title, start_at, end_at, timeSynthesized, geo, sourceId }) {
  const { price_min, price_max } = parseAdmission(doc.admission)
  const description = doc.description ? htmlToText(doc.description) : null

  // CVB detail page lives at /event/{slug}/{recid}/. The slug is a
  // lowercased, hyphenated form of the title — but the server
  // redirects on any slug as long as the recid is correct, so the
  // exact slug only matters for prettier URLs in the address bar.
  const titleSlug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  const detailUrl = `${BASE_URL}/event/${titleSlug || 'event'}/${sourceId}/`

  return {
    title,
    description,
    start_at,
    end_at,
    category:        pickCategory(doc),
    is_family:       pickIsFamily(doc),
    tags:            buildTags(doc),
    price_min,
    price_max,
    age_restriction: 'not_specified',
    image_url:       bestImage(doc.media_raw),
    // Direct ticketing/registration link advertised by the source.
    // Many CVB listings omit this; the source_url fallback below
    // guarantees the event page always has at least one outbound
    // CTA so users can finish the action they came for.
    ticket_url:      doc.linkUrl || null,
    source_url:      detailUrl,
    source:          SOURCE_KEY,
    source_id:       sourceId,
    // Regional aggregator with patchy geo data: unknown locality goes to
    // the review queue rather than publishing OR silently vanishing.
    status:          geo === 'unknown' ? 'pending_review' : 'published',
    ...(geo === 'unknown' ? { needs_review: true } : {}),
    // Invented 9am (SANCTIONED-DEFAULT-TIME; resale-partner listings reach
    // it via isResalePartnerListing). upsertEventSafe turns this transient
    // key into the disclosure note + needs_review AFTER the manual_overrides
    // strip, so a human-locked start_at is never re-flagged or re-noted.
    time_inferred:   timeSynthesized || undefined,
    featured:        false,
  }
}

async function processEvents(docs) {
  let inserted = 0, updated = 0, skipped = 0, organizerLinked = 0

  for (const doc of docs) {
    try {
      const title = normalizeCvbTitle(doc.cms_title || doc.title || '')
      if (!title || title.length < 3) { skipped++; continue }

      // Cede events owned by a first-party scraper (e.g. Akron Pride → akron_pride)
      // so this aggregator's copy never shadows the canonical record.
      if (isFirstPartyOwnedTitle(title)) {
        console.log(`  ⤷ Ceding "${title}" to a first-party scraper`)
        skipped++
        continue
      }

      const { start_at, end_at, timeSynthesized } = buildStartEnd(doc)
      if (!start_at) { skipped++; continue }

      // Filter out occurrences that have already passed.  We compare against
      // end_at if set (multi-day events stay surfaced through their last day),
      // otherwise start_at + 24h grace so same-day events stay visible.
      const endMs   = end_at ? new Date(end_at).getTime() : new Date(start_at).getTime() + 86_400_000
      if (endMs < Date.now()) { skipped++; continue }

      // ── Strict Summit gate ────────────────────────────────────────────────
      // Same coord precedence as ensureEventVenue: GeoJSON loc first, then the
      // separate latitude/longitude strings (classifySummitLocation coerces
      // and rejects the (0,0) placeholder). Coord-less docs fall back to city.
      const geo = classifySummitLocation({
        lat:  doc.loc?.coordinates?.length === 2 ? doc.loc.coordinates[1] : doc.latitude,
        lng:  doc.loc?.coordinates?.length === 2 ? doc.loc.coordinates[0] : doc.longitude,
        city: doc.city,
      })
      if (geo === 'out') {
        console.log(`  ⤷ Summit gate: skipping "${title}" (${doc.city || 'no city'})`)
        skipped++
        continue
      }

      const sourceId = doc.recid ? String(doc.recid) : (doc._id ? String(doc._id) : null)
      if (!sourceId) { skipped++; continue }

      const row = buildCvbRow(doc, { title, start_at, end_at, timeSynthesized, geo, sourceId })

      const venueId    = await ensureEventVenue(doc)
      const enrichedRow = await enrichWithImageDimensions(row)
      const { data: upserted, error, isNew } = await upsertEventSafe(enrichedRow)

      if (error) {
        console.warn(`  ⚠ Upsert failed for "${title}":`, error.message)
        skipped++
      } else {
        if (venueId) await linkEventVenue(upserted.id, venueId)
        // Real organizer from `hostname`, or NO organizer at all — never the
        // CVB itself. See cvbOrganizerName() above.
        const organizerName = cvbOrganizerName(doc)
        if (organizerName) {
          const orgId = await ensureOrganization(organizerName)
          if (orgId) {
            await linkEventOrganization(upserted.id, orgId, { source: SOURCE_KEY })
            organizerLinked++
          }
        }
        if (isNew) inserted++; else updated++
      }
    } catch (err) {
      console.warn(`  ⚠ Error processing "${doc.cms_title ?? doc.title ?? '(no title)'}":`, err.message)
      skipped++
    }
  }

  return { inserted, updated, skipped, organizerLinked }
}

// ── Entry point ────────────────────────────────────────────────────────────

async function main() {
  console.log('🚀  Starting Visit Akron / Summit County CVB ingestion…')
  const start = Date.now()

  try {
    await preloadSummitCountyBoundary()
    const docs = await fetchAllEvents()
    console.log(`\n📥  Processing ${docs.length} events…`)

    const { inserted, updated, skipped, organizerLinked } = await processEvents(docs)
    console.log(`   ${organizerLinked}/${inserted + updated} event(s) had a real organizer (hostname); the rest get none.`)

    await logUpsertResult(SOURCE_KEY, inserted, updated, skipped, {
      eventsFound: docs.length,
      durationMs:  Date.now() - start,
    })
    console.log(`\n✅  Done in ${((Date.now() - start) / 1000).toFixed(1)}s`)
  } catch (err) {
    await logScraperError(SOURCE_KEY, err, start)
    process.exit(1)
  }
}

// Pure parsers exported for unit tests (scripts/tests/test-visit-akron-cvb.js).
export {
  etCalendarDate,
  buildStartEnd,
  useEndDatePart,
  easternLocalToUtcIso,
  easternMidnightUtcIso,
  normalizeCvbTitle,
  parseAdmission,
  isEDT,
  fetchAllEvents,
  nextPageSize,
  PAGE_SIZE,
  MIN_PAGE_SIZE,
}

// Run only when invoked directly (`node scripts/scrape-visit-akron-cvb.js`); importing the module
// for tests exposes the pure parsers without triggering a live run.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main()
}
