/**
 * scrape-killbox-comedy.js
 *
 * Fetches upcoming shows from The KillBox Comedy Club (Akron) — a stand-up
 * comedy venue at 1305 E Tallmadge Ave that books open mics, weeknight
 * specials, and multi-show weekend headliners.
 *
 * Platform: thekillboxcomedyclub.com runs on Seat Engine, which renders a
 * client-hydrated React listing at /events plus per-show detail pages at
 * /events/<slug>. The detail page is the canonical source of truth — it
 * carries the title, image, full description, price range, and one or more
 * showtimes broken out as `Weekday • Mon DD H:MM AM/PM` blocks. Each
 * showtime becomes its own DB row keyed by `<slug>-<YYYY-MM-DD-HH-MM>` so
 * Friday/Saturday weekend runs surface as distinct events.
 *
 * Strategy:
 *   1. Ask Seat Engine's public GraphQL API (the same `eventsList` query the
 *      listing page hydrates from) for the slug list + showtimes. If the API
 *      throws or returns 0 slugs, fall back to rendering /events with
 *      Puppeteer and harvesting the hydrated `/events/<slug>` anchors.
 *   2. For each slug render the detail page and extract title / description
 *      / image / price / showtimes via in-page DOM inspection.
 *   3. Emit one row per showtime (multi-show weekend headliners fan out).
 *   4. Upsert via the shared pipeline.
 *
 * Year inference: detail-page dates omit the year (`Jun 11`). We infer the
 * current year first; if the resulting date is more than a week behind
 * today, we roll it forward a year so winter shows posted in autumn don't
 * land in the past.
 *
 * Usage:
 *   node scripts/scrape-killbox-comedy.js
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
  enrichWithImageDimensions,
  upsertEventSafe,
  linkEventVenue,
  linkEventOrganization,
  ensureVenueFromInfo,
  ensureOrganization,
  linkOrganizationVenue,
  easternToIso,
} from './lib/normalize.js'
import { withBrowser, newConfiguredPage } from './lib/puppeteer.js'
import { fetchWithRetry } from './lib/http.js'

const SOURCE_KEY   = 'killbox_comedy'
const BASE_URL     = 'https://www.thekillboxcomedyclub.com'
const LISTING_URL  = `${BASE_URL}/events`
const NAV_TIMEOUT  = 30_000
const HYDRATE_WAIT = 1_800   // ms — Seat Engine hydrates anchors after first paint

// Seat Engine public GraphQL endpoint + this venue's uuid. The /events listing
// is client-rendered from this exact query, so asking it directly removes the
// hydrate-wait dependency that zeroed the 2026-12-04 run. No storefront token
// or cart id is needed (or sent) for this read-only query.
const SE_API_URL     = 'https://services.seatengine.com/api/v3/public'
const VENUE_UUID     = '177514d4-26b2-4714-8312-ad2b55e329e1'
const API_WINDOW_DAYS = 90
const EVENTS_LIST_QUERY = `query EventsList($venueUuid: UUID4!, $startDate: String, $endDate: String) {
  eventsList(venueUuid: $venueUuid, startDate: $startDate, endDate: $endDate) {
    events { uuid name page { path } shows { start_date_time cancelled_at status sold_out } }
  }
}`
// Same single-segment filter the DOM harvest uses, so source_ids don't churn.
const SLUG_PATH_RE = /^\/events\/([A-Za-z0-9_-]+)$/
const MONTH_ABBR = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec']

// KillBox lists ~35–36 shows every night; a zero-event scrape has never been a
// legitimate state for this source. Flip to `true` (and say why) only if the
// club actually goes dark — same explicit-true opt-out convention as
// `allowEmptyFeed` in lib/ics.js.
const ALLOW_EMPTY_LISTING = false

const VENUE_INFO = {
  name:    'The KillBox Comedy Club',
  address: '1305 E Tallmadge Ave',
  city:    'Akron',
  state:   'OH',
  zip:     '44310',
  // Geo is carried by the source so the venue always plots on the map and lands
  // in the right neighborhood embed; without it the venue had null coordinates
  // and was invisible on map views.
  //
  // These coordinates are verified against Nominatim for 1305 E Tallmadge Ave
  // and resolve to 'chapel-hill' through public/akron-neighborhoods.geojson.
  // The previous values (41.107830, -81.510390) were copied off a stray
  // duplicate venue row during the 2026-06-15 merge and were about 2.4 miles
  // off, which is what put the venue in 'north-hill'. Deliberately no
  // neighborhood_slug here: the polygon resolver derives it from these
  // coordinates, and a hand-asserted slug sitting next to coordinates that
  // already derive it is exactly how the wrong slug survived that merge.
  //
  // The venue row also pins lat/lng/neighborhood_slug in
  // venues.manual_overrides, so at runtime the DB pin is authoritative and
  // this constant only governs a fresh mint: trg_enforce_manual_overrides_venues
  // is BEFORE UPDATE only, so it does not fire on INSERT. Both have to stay
  // correct, and neither is safe to "simplify" away.
  lat:     41.102280,
  lng:     -81.467839,
  website: BASE_URL,
  description:
    "Akron's dedicated stand-up comedy club — open mics, weeknight specials, and " +
    "multi-show weekend headliner runs. Shows are 21+ unless noted otherwise.",
  parking_type:  'lot',
  parking_notes: 'Free parking lot on-site.',
}

const ORG_INFO = {
  name: 'The KillBox Comedy Club',
  details: {
    website: BASE_URL,
    description:
      'Stand-up comedy club at 1305 E Tallmadge Ave in Akron, hosting open mics, ' +
      'touring headliners, and special-event shows. Ticketing powered by Seat Engine.',
  },
}

const MONTH_MAP = {
  Jan: 1, Feb: 2, Mar: 3, Apr: 4, May: 5, Jun: 6,
  Jul: 7, Aug: 8, Sep: 9, Sept: 9, Oct: 10, Nov: 11, Dec: 12,
}

// ── Listing via Seat Engine API ───────────────────────────────────────────

/** Today's date in America/New_York as 'YYYY-MM-DD', plus `days` later. */
function easternDateWindow(days, now = new Date()) {
  const today = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(now)
  const [y, m, d] = today.split('-').map(Number)
  const end = new Date(Date.UTC(y, m - 1, d + days))
  const pad = (n) => String(n).padStart(2, '0')
  return { startDate: today, endDate: `${end.getUTCFullYear()}-${pad(end.getUTCMonth() + 1)}-${pad(end.getUTCDate())}` }
}

/**
 * Convert a Seat Engine `start_date_time` (naive UTC, e.g. '2026-12-06T01:00:00')
 * to the Eastern wall-clock showtime shape the detail-page parser emits
 * ({ year, month, day, hour (12h), minute, meridiem }), so the downstream
 * start_at and source_id are built exactly as before. Pure; null when invalid.
 */
export function apiShowToShowtime(startDateTime) {
  if (typeof startDateTime !== 'string' || !startDateTime.trim()) return null
  const naive = startDateTime.trim().replace(/(Z|[+-]\d{2}:?\d{2})$/, '')
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(naive)) return null
  const instant = new Date(`${naive}Z`)
  if (Number.isNaN(instant.getTime())) return null
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', year: 'numeric', month: 'numeric', day: 'numeric',
    hour: 'numeric', minute: 'numeric', hour12: false,
  }).formatToParts(instant)
  const get = (t) => parseInt(parts.find((p) => p.type === t)?.value ?? '', 10)
  const h24 = get('hour') % 24
  return {
    year:     get('year'),
    month:    MONTH_ABBR[get('month') - 1],
    day:      get('day'),
    hour:     h24 % 12 === 0 ? 12 : h24 % 12,
    minute:   get('minute'),
    meridiem: h24 >= 12 ? 'PM' : 'AM',
  }
}

/**
 * Parse an EventsList GraphQL response into `{ slugs, showtimesBySlug,
 * droppedShows }`. Pure. Nested page paths are skipped (same filter as the
 * DOM harvest); shows that are cancelled, not UPCOMING, or have no usable
 * time are dropped, and a slug with no remaining shows is omitted entirely.
 */
export function parseEventsListResponse(json) {
  const events = json?.data?.eventsList?.events
  const showtimesBySlug = {}
  let droppedShows = 0
  if (!Array.isArray(events)) return { slugs: [], showtimesBySlug, droppedShows }
  for (const ev of events) {
    const m = typeof ev?.page?.path === 'string' ? ev.page.path.match(SLUG_PATH_RE) : null
    if (!m) continue
    for (const show of Array.isArray(ev.shows) ? ev.shows : []) {
      const st = (show?.cancelled_at || show?.status !== 'UPCOMING')
        ? null
        : apiShowToShowtime(show.start_date_time)
      if (!st) { droppedShows++; continue }
      ;(showtimesBySlug[m[1]] ??= []).push(st)
    }
  }
  return { slugs: Object.keys(showtimesBySlug), showtimesBySlug, droppedShows }
}

/** POST the EventsList query for today..today+90d. Throws on non-ok or GraphQL errors. */
export async function fetchListingViaApi({ fetchImpl, sleep, now } = {}) {
  const res = await fetchWithRetry(SE_API_URL, {
    method:    'POST',
    retries:   3,
    timeoutMs: 20_000,
    headers:   { 'Content-Type': 'application/json', Accept: 'application/json' },
    body:      JSON.stringify({
      query: EVENTS_LIST_QUERY,
      variables: { venueUuid: VENUE_UUID, ...easternDateWindow(API_WINDOW_DAYS, now) },
    }),
    ...(fetchImpl ? { fetchImpl } : {}),
    ...(sleep ? { sleep } : {}),
  })
  if (!res.ok) throw new Error(`Seat Engine API HTTP ${res.status}`)
  const json = await res.json()
  if (Array.isArray(json?.errors) && json.errors.length > 0) {
    throw new Error(`Seat Engine API GraphQL error: ${json.errors.map((e) => e?.message).join('; ')}`)
  }
  return json
}

// ── Page fetch via Puppeteer ──────────────────────────────────────────────

/**
 * Open the listing page and harvest unique `/events/<slug>` paths.
 * The listing is server-rendered but the slug anchors are React-hydrated,
 * so we wait a beat after `networkidle2` before reading the DOM.
 *
 * Returns `{ slugs, hydrateTimedOut }` — the hydrate wait is still
 * non-fatal, but whether it timed out now reaches scraper_runs via
 * emptyListingOutcome() instead of being swallowed.
 */
async function harvestSlugs(browser) {
  let hydrateTimedOut = false
  const page = await newConfiguredPage(browser)
  await page.goto(LISTING_URL, { waitUntil: 'networkidle2', timeout: NAV_TIMEOUT })
  await page.waitForFunction(
    () => document.querySelectorAll('a[href^="/events/"]').length > 1,
    { timeout: NAV_TIMEOUT },
  ).catch(() => { hydrateTimedOut = true })
  // Extra short pause — some cards hydrate in a second render pass.
  await new Promise(r => setTimeout(r, HYDRATE_WAIT))

  const slugs = await page.evaluate(() => {
    const seen = new Set()
    document.querySelectorAll('a[href^="/events/"]').forEach((a) => {
      const href = a.getAttribute('href')
      if (!href) return
      // Filter to single-segment event slugs ("/events/foo"), skip the bare
      // "/events" listing or any nested asset/api path.
      const m = href.match(/^\/events\/([A-Za-z0-9_-]+)$/)
      if (m) seen.add(m[1])
    })
    return Array.from(seen)
  })

  await page.close()
  return { slugs, hydrateTimedOut }
}

/**
 * Render a single detail page and pull the structured fields we need.
 *
 * Returns:
 *   {
 *     title, description, imageUrl, priceMin, priceMax,
 *     showtimes: [{ month, day, year, hour, minute }]
 *   }
 */
async function fetchDetailPage(browser, slug) {
  const page = await newConfiguredPage(browser)
  const url  = `${BASE_URL}/events/${slug}`
  try {
    await page.goto(url, { waitUntil: 'networkidle2', timeout: NAV_TIMEOUT })
    await page.waitForSelector('h1', { timeout: NAV_TIMEOUT }).catch(() => {})
    await new Promise(r => setTimeout(r, HYDRATE_WAIT))

    return await page.evaluate(() => {
      const text = document.body.innerText
      const title = document.querySelector('h1')?.textContent?.trim() ?? null

      // Image: first Seat Engine CDN asset — the per-show banner is the
      // first `<img>` element in the hydrated card.
      const imageUrl = Array.from(document.querySelectorAll('img'))
        .map(i => i.src)
        .find(s => s && /files\.seatengine\.com/i.test(s)) ?? null

      // Showtimes parsing uses this marker too; compute once.
      const endMarker = text.indexOf('Know Before You Go')

      // Description hierarchy:
      //   1. Schema.org Event JSON-LD — Seat Engine emits this on most
      //      ticketed shows and it carries the full artist bio.
      //   2. The "Price includes fee" → "Know Before You Go:" slice that
      //      worked before JSON-LD coverage existed. Still the best
      //      source for show-specific blurbs that don't make it into
      //      the structured-data block.
      // Open-mic / standing-night listings legitimately have no bio,
      // so a null fallthrough is acceptable.
      let description = null
      for (const s of document.querySelectorAll('script[type="application/ld+json"]')) {
        try {
          const parsed = JSON.parse(s.textContent || '')
          const items = Array.isArray(parsed) ? parsed : [parsed]
          for (const it of items) {
            const entries = it && it['@graph'] ? it['@graph'] : [it]
            for (const e of entries) {
              if (e && (e['@type'] === 'Event' || (Array.isArray(e['@type']) && e['@type'].includes('Event')))) {
                if (typeof e.description === 'string' && e.description.trim()) {
                  description = e.description.trim()
                  break
                }
              }
            }
            if (description) break
          }
          if (description) break
        } catch { /* skip invalid JSON */ }
      }
      if (!description) {
        const startMarker = text.indexOf('Price includes fee')
        if (startMarker !== -1 && endMarker !== -1 && endMarker > startMarker) {
          description = text.slice(startMarker + 'Price includes fee'.length, endMarker).trim()
        }
      }

      // Price: first "$" amount. May be a range "$13.75 - $17.00".
      const priceLine = text.match(/\$\s?([\d.,]+)\s*-\s*\$\s?([\d.,]+)/)
        ?? text.match(/\$\s?([\d.,]+)/)
      let priceMin = null, priceMax = null
      if (priceLine) {
        const a = parseFloat(priceLine[1].replace(/,/g, ''))
        const b = priceLine[2] != null ? parseFloat(priceLine[2].replace(/,/g, '')) : null
        if (Number.isFinite(a)) {
          priceMin = a
          priceMax = Number.isFinite(b) ? b : null
        }
      }

      // Showtimes: lines after "Know Before You Go" are
      //   Weekday \n • \n Mon DD \n H:MM AM \n [H:MM PM \n ...]
      // We walk the lines, latch onto a date when we see "Mon DD", and
      // then emit a showtime for every subsequent "H:MM AM/PM" line until
      // we see another weekday/date.
      const showtimes = []
      const weekdays = new Set(['Monday','Tuesday','Wednesday','Thursday','Friday','Saturday','Sunday'])
      const monthRe  = /^(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sept?|Oct|Nov|Dec)\s+(\d{1,2})$/
      const timeRe   = /^(\d{1,2}):(\d{2})\s*(AM|PM)$/i

      const lines = text
        .slice(endMarker === -1 ? 0 : endMarker)
        .split(/\n+/)
        .map(s => s.trim())
        .filter(Boolean)

      let currentDate = null
      for (const line of lines) {
        if (weekdays.has(line) || line === '•') continue
        const md = line.match(monthRe)
        if (md) {
          currentDate = { month: md[1], day: parseInt(md[2], 10) }
          continue
        }
        const tm = line.match(timeRe)
        if (tm && currentDate) {
          showtimes.push({
            month:    currentDate.month,
            day:      currentDate.day,
            hour:     parseInt(tm[1], 10),
            minute:   parseInt(tm[2], 10),
            meridiem: tm[3].toUpperCase(),
          })
        }
      }

      return { title, description, imageUrl, priceMin, priceMax, showtimes }
    })
  } finally {
    await page.close()
  }
}

// ── Date helpers ──────────────────────────────────────────────────────────

/**
 * Infer the year for a (month, day) pair given today's date. If the
 * resulting date is more than 7 days in the past, roll it to next year —
 * Seat Engine never shows past events, so a date in the past is a December
 * listing crossing into January, not a stale entry.
 */
function inferYear(monthName, day) {
  const m = MONTH_MAP[monthName]
  if (!m) return null
  const today = new Date()
  const candidate = new Date(today.getFullYear(), m - 1, day)
  const oneWeekAgo = new Date(today.getTime() - 7 * 86_400_000)
  if (candidate < oneWeekAgo) candidate.setFullYear(today.getFullYear() + 1)
  return candidate.getFullYear()
}

/** Convert {month, day, hour, minute, meridiem} → ISO UTC string. */
function showtimeToIso({ year: knownYear, month, day, hour, minute, meridiem }) {
  const year = knownYear ?? inferYear(month, day)
  if (!year) return null
  const m = MONTH_MAP[month]
  let h = hour % 12
  if (meridiem === 'PM') h += 12
  const mm = String(m).padStart(2, '0')
  const dd = String(day).padStart(2, '0')
  const hh = String(h).padStart(2, '0')
  const min = String(minute).padStart(2, '0')
  return easternToIso(`${year}-${mm}-${dd} ${hh}:${min}:00`)
}

/**
 * `<slug>-YYYYMMDD-HHMM`. HH is the 12-hour clock hour exactly as the detail
 * page prints it (an 8:00 PM show keys as -0800) and YYYY comes from start_at;
 * both are long-standing quirks kept verbatim so existing rows' keys match.
 */
export function buildSourceId(slug, st, startAt) {
  const pad = (n) => String(n).padStart(2, '0')
  return `${slug}-${startAt.slice(0, 4)}${pad(MONTH_MAP[st.month])}${pad(st.day)}-${pad(st.hour)}${pad(st.minute)}`
}

// ── Category & tags ───────────────────────────────────────────────────────

// Category is always 'comedy' — Killbox is a comedy-only venue.

function mapTags(title = '') {
  const tags = ['comedy', 'stand-up', 'akron', '21-and-over']
  const lower = title.toLowerCase()
  if (lower.includes('open mic'))                tags.push('open-mic')
  if (lower.includes('special event'))           tags.push('special-event')
  return [...new Set(tags)]
}

// ── Process & upsert ──────────────────────────────────────────────────────

async function processEvents(detailRows, venueId, organizerId) {
  let inserted = 0, skipped = 0

  for (const { slug, data } of detailRows) {
    if (!data || !data.title || data.showtimes.length === 0) {
      skipped++
      continue
    }

    const { title, description, imageUrl, priceMin, priceMax, showtimes } = data
    // Drop "*SPECIAL EVENT*" prefix from titles — the tag captures it.
    const cleanTitle = title.replace(/^\*?\s*SPECIAL EVENT\s*\*?\s*/i, '').trim()

    for (const st of showtimes) {
      try {
        const startAt = showtimeToIso(st)
        if (!startAt) { skipped++; continue }

        // Past-show guard: never store anything more than a day old.
        if (new Date(startAt).getTime() < Date.now() - 86_400_000) {
          skipped++
          continue
        }

        const sourceId = buildSourceId(slug, st, startAt)

        const row = {
          title:           cleanTitle,
          description:     description || null,
          start_at:        startAt,
          end_at:          null,
          category:        'comedy',
          tags:            mapTags(title),
          price_min:       priceMin,
          price_max:       priceMax ?? priceMin,
          age_restriction: '21_plus',
          image_url:       imageUrl,
          ticket_url:      `${BASE_URL}/events/${slug}`,
          source:          SOURCE_KEY,
          source_id:       sourceId,
          status:          'published',
          featured:        false,
        }

        const enrichedRow = await enrichWithImageDimensions(row)
        const { data: upserted, error } = await upsertEventSafe(enrichedRow)

        if (error) {
          console.warn(`  ⚠ Upsert failed for "${row.title}" (${sourceId}):`, error.message)
          skipped++
        } else {
          if (venueId)     await linkEventVenue(upserted.id, venueId)
          if (organizerId) await linkEventOrganization(upserted.id, organizerId)
          inserted++
        }
      } catch (err) {
        console.warn(`  ⚠ Error processing showtime for "${title}":`, err.message)
        skipped++
      }
    }
  }

  return { inserted, skipped }
}

/**
 * Decide how a zero-event scrape should be reported, and say which stage came
 * back empty. Pure.
 *
 * WHY (2026-09-23): the listing's hydrate wait swallowed its timeout with
 * `.catch(() => {})`, per-slug detail failures were only `console.warn`ed, and
 * the run then logged 0 events through `logUpsertResult`, which defaults to
 * `status='success'`. A night where Seat Engine never hydrated was therefore
 * indistinguishable in scraper_runs from a healthy night, and nothing alerted.
 * A silently empty scrape is a broken scrape until a maintainer says
 * otherwise, so the default is `error`, and the failing stage (hydrate
 * timeout / no anchors / every detail page failed) rides along in the message
 * so the cause is visible without re-running.
 *
 * `events_found` stays 0 either way, so scraper_health's consecutive-zero
 * streak still answers "is this source producing"; `status` only answers "did
 * the pipeline work".
 *
 * @param {object} [config]
 * @param {boolean} [config.allowEmptyFeed]  listing is legitimately empty
 * @param {number}  [config.slugsFound]      `/events/<slug>` anchors harvested
 * @param {number}  [config.detailFailures]  detail pages that failed to fetch
 * @param {boolean} [config.hydrateTimedOut] listing hydrate wait timed out
 * @param {string}  [config.apiError]        Seat Engine API failure, if any
 * @param {'api'|'dom'} [config.listingSource] which listing path produced the slugs
 * @returns {{status: 'success'|'error', errorMessage: string|null, reason: string}}
 */
export function emptyListingOutcome({ allowEmptyFeed, slugsFound, detailFailures, hydrateTimedOut, apiError, listingSource } = {}) {
  if (allowEmptyFeed === true) {
    return {
      status: 'success',
      errorMessage: null,
      reason: 'Listing parsed cleanly and is empty — expected for this source, recording 0 events',
    }
  }

  const slugs    = Number.isFinite(slugsFound) ? slugsFound : 0
  const failures = Number.isFinite(detailFailures) ? detailFailures : 0

  let msg
  if (slugs === 0 && hydrateTimedOut === true) {
    msg = `Listing hydrated no /events/<slug> links (hydrate wait timed out after ${NAV_TIMEOUT / 1000}s)`
  } else if (slugs === 0) {
    msg = 'Listing hydrated no /events/<slug> links (page loaded, 0 slug anchors)'
  } else {
    // Rows are empty, so every harvested slug failed; fall back to the slug
    // count if the tally wasn't passed.
    msg = `${slugs} slugs found but all ${failures > 0 ? failures : slugs} detail pages failed to fetch`
  }
  if (listingSource === 'api' || listingSource === 'dom') msg += ` [listing: ${listingSource}]`
  if (typeof apiError === 'string' && apiError) msg += ` [api: ${apiError}]`
  return { status: 'error', errorMessage: msg, reason: msg }
}

// ── Entry point ───────────────────────────────────────────────────────────

async function main() {
  console.log('🎤  Starting KillBox Comedy Club ingestion…')
  const start = Date.now()

  try {
    const venueId = await ensureVenueFromInfo(VENUE_INFO)
    const organizerId = await ensureOrganization(ORG_INFO.name, ORG_INFO.details)
    if (venueId && organizerId) await linkOrganizationVenue(organizerId, venueId)

    const { detailRows, slugsFound, detailFailures, hydrateTimedOut, apiError, listingSource } = await withBrowser(async (browser) => {
      let slugs = []
      let showtimesBySlug = {}
      let hydrateTimedOut = false
      let apiError = null
      let listingSource = 'api'
      console.log(`\n🔍  Fetching listing via Seat Engine API: ${SE_API_URL}`)
      try {
        const parsed = parseEventsListResponse(await fetchListingViaApi())
        slugs = parsed.slugs
        showtimesBySlug = parsed.showtimesBySlug
        if (parsed.droppedShows) console.log(`  Dropped ${parsed.droppedShows} cancelled/past/untimed shows`)
        if (slugs.length === 0) apiError = 'API returned 0 upcoming event slugs'
      } catch (err) {
        apiError = err.message
      }
      if (slugs.length === 0) {
        console.warn(`  ⚠ API listing unusable (${apiError}) — falling back to DOM: ${LISTING_URL}`)
        listingSource = 'dom'
        showtimesBySlug = {}
        ;({ slugs, hydrateTimedOut } = await harvestSlugs(browser))
        if (hydrateTimedOut) console.warn(`  ⚠ Listing hydrate wait timed out after ${NAV_TIMEOUT / 1000}s`)
      }
      console.log(`  Found ${slugs.length} event slugs (listing: ${listingSource})`)

      const rows = []
      let failures = 0
      for (const slug of slugs) {
        try {
          const data = await fetchDetailPage(browser, slug)
          // API showtimes carry the real year and drop cancelled shows; the
          // detail page still supplies title/description/image/price.
          if (data && showtimesBySlug[slug]) data.showtimes = showtimesBySlug[slug]
          rows.push({ slug, data })
        } catch (err) {
          failures++
          console.warn(`  ⚠ Failed to fetch ${slug}: ${err.message}`)
        }
      }
      return { detailRows: rows, slugsFound: slugs.length, detailFailures: failures, hydrateTimedOut, apiError, listingSource }
    })

    if (detailRows.length === 0) {
      const outcome = emptyListingOutcome({
        allowEmptyFeed: ALLOW_EMPTY_LISTING,
        slugsFound,
        detailFailures,
        hydrateTimedOut,
        apiError,
        listingSource,
      })
      await logUpsertResult(SOURCE_KEY, 0, 0, 0, {
        status:       outcome.status,
        errorMessage: outcome.errorMessage,
        eventsFound:  0,
        durationMs:   Date.now() - start,
      })
      console.warn(`  ⚠ ${outcome.reason} — exiting 0 so the next scheduled run still tries.`)
      process.exit(0)
    }

    console.log(`\n📥  Processing ${detailRows.length} events…`)
    const { inserted, skipped } = await processEvents(detailRows, venueId, organizerId)

    await logUpsertResult(SOURCE_KEY, inserted, 0, skipped, {
      eventsFound: detailRows.length,
      durationMs:  Date.now() - start,
    })
    console.log(`\n✅  Done in ${((Date.now() - start) / 1000).toFixed(1)}s — ${inserted} inserted, ${skipped} skipped`)
  } catch (err) {
    await logScraperError(SOURCE_KEY, err, start)
    process.exit(1)
  }
}

// Run only when invoked directly (`node scripts/scrape-killbox-comedy.js`); importing the module
// for tests exposes the pure parsers without triggering a live run.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main()
}
