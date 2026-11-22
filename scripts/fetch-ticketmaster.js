/**
 * fetch-ticketmaster.js
 *
 * Pulls upcoming events in the Akron / Summit County area from the
 * Ticketmaster Discovery API and upserts them into the events table.
 *
 * Usage:
 *   node scripts/fetch-ticketmaster.js
 *
 * Required .env vars:
 *   TICKETMASTER_API_KEY      — your Ticketmaster consumer key
 *   VITE_SUPABASE_URL         — Supabase project URL
 *   SUPABASE_SERVICE_ROLE_KEY — Supabase service role key
 */

import { pathToFileURL } from 'node:url'
import 'dotenv/config'
import { supabaseAdmin } from './lib/supabase-admin.js'
import { logUpsertResult, enrichWithImageDimensions, upsertEventSafe, linkEventVenue, linkEventOrganization, easternToIso } from './lib/normalize.js'
import { preloadSummitCountyBoundary, classifySummitLocation } from './lib/summit-county.js'

// Checked in main(), not at import time — importing this module for tests
// must never exit the process (see feedback: scraper modules import-safe).
const TM_KEY = process.env.TICKETMASTER_API_KEY

const BASE_URL    = 'https://app.ticketmaster.com/discovery/v2'
const RADIUS_MILES = 25
const DAYS_AHEAD   = 180  // Match Akron Life's horizon — major concerts go on sale 4–6 months out
const PAGE_SIZE    = 50   // TM max per page

// ── Akron, OH coordinates ──────────────────────────────────────────
const AKRON_LAT = 41.0814
const AKRON_LNG = -81.5190

// ── Ticketmaster classifications → our category ────────────────────
// Genre beats segment: TM files comedians, plays, and dance under the
// "Arts & Theatre" segment, where only the genre distinguishes a stand-up
// show from a gallery night. Segment is the fallback; "Miscellaneous" and
// "Family" map to NO content hint (text inference decides) — the Family
// segment instead sets the is_family facet. See docs/tagging-audit-2026-06.md.
const TM_GENRE_MAP = {
  'comedy':                  'comedy',
  'theatre':                 'theater',
  'musical':                 'theater',
  'dance':                   'theater',
  'magic & illusion':        'theater',
  'circus & specialty acts': 'theater',
  'opera':                   'theater',
  'fine art':                'visual-art',
  'visual arts':             'visual-art',
  'fairs & festivals':       'festival',
  'food & drink':            'food',
  'film':                    'film',
}

const TM_SEGMENT_MAP = {
  'Music':         'music',
  'Sports':        'sports',
  'Arts & Theatre':'theater',
  'Film':          'film',
}

// ── Helpers ───────────────────────────────────────────────────────

/**
 * Ticketmaster's `ev.info` field is plain text that uses ALL-CAPS phrases as
 * section headers (e.g. "BIOGRAPHY", "THE EARLY YEARS", "MYSTIC OF TODAY").
 * Insert double newlines around these headers so descriptions store with real
 * paragraph structure rather than as a single wall of text.
 */
/**
 * Repair Ticketmaster's mojibake apostrophes: their API delivers some titles
 * with a literal "???" where a right single quote belongs ("Rachmaninoff???s
 * Symphonic Dances", 5 Blossom listings on 2026-07-16). Only the
 * letter-???-letter shape is rewritten so genuine question marks survive.
 */
function fixTmMojibake(raw) {
  if (!raw) return raw
  return String(raw).replace(/([A-Za-z])\?\?\?([A-Za-z])/g, '$1’$2')
}

function normalizeTmDescription(raw) {
  if (!raw) return null
  return raw
    .replace(
      /(^|[.!?"])\s+([A-Z]{2}[A-Z ]{0,40}[A-Z])\s+(?=[A-Z][a-z])/g,
      (_, punct, header) => `${punct}\n\n${header}\n\n`,
    )
    .replace(/^([A-Z]{2}[A-Z ]{0,40}[A-Z])\s+(?=[A-Z][a-z])/, '$1\n\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

async function tm(path, params = {}) {
  const url = new URL(`${BASE_URL}${path}`)
  url.searchParams.set('apikey', TM_KEY)
  Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, String(v)))

  const res = await fetch(url.toString())

  if (!res.ok) {
    const body = await res.text()
    throw new Error(`Ticketmaster API error ${res.status}: ${body}`)
  }

  return res.json()
}

function parsePrice(priceRanges = []) {
  if (!priceRanges.length) return { price_min: null, price_max: null }
  const mins = priceRanges.map(p => p.min).filter(p => p != null)
  const maxs = priceRanges.map(p => p.max).filter(p => p != null)
  // If every range reports 0, it's genuinely free
  const min  = mins.length ? Math.min(...mins) : null
  const max  = maxs.length ? Math.max(...maxs) : null
  return {
    price_min: min,
    price_max: max && max > min ? max : null,
  }
}

/**
 * Resolve a v2 category from TM classifications: genre → subGenre → segment.
 * Returns null (no hint) for Miscellaneous/Family/unknown so text inference
 * decides — passing a hint that maps to 'other' was how TM events used to
 * land with an Other primary badge.
 */
function parseCategory(classifications = []) {
  const c = classifications[0]
  const genre    = (c?.genre?.name    ?? '').toLowerCase()
  const subGenre = (c?.subGenre?.name ?? '').toLowerCase()
  return TM_GENRE_MAP[genre]
      ?? TM_GENRE_MAP[subGenre]
      ?? TM_SEGMENT_MAP[c?.segment?.name]
      ?? null
}

/** The TM "Family" segment is an audience flag, not a content category. */
function parseIsFamily(classifications = []) {
  return classifications[0]?.segment?.name === 'Family' || undefined
}

function parseTags(classifications = []) {
  const tags = []
  const c = classifications[0]
  if (c?.genre?.name    && c.genre.name    !== 'Undefined') tags.push(c.genre.name.toLowerCase())
  if (c?.subGenre?.name && c.subGenre.name !== 'Undefined') tags.push(c.subGenre.name.toLowerCase())
  return tags
}

// ── Venue upsert ───────────────────────────────────────────────────

async function upsertVenue(tmVenue) {
  if (!tmVenue?.id) return null

  const row = {
    name:         tmVenue.name,
    address:      tmVenue.address?.line1 ?? null,
    city:         tmVenue.city?.name     ?? 'Akron',
    state:        tmVenue.state?.stateCode ?? 'OH',
    zip:          tmVenue.postalCode     ?? null,
    lat:          tmVenue.location?.latitude  ? parseFloat(tmVenue.location.latitude)  : null,
    lng:          tmVenue.location?.longitude ? parseFloat(tmVenue.location.longitude) : null,
    parking_type: 'unknown',
    website:      tmVenue.url ?? null,
  }

  const { data: existing } = await supabaseAdmin
    .from('venues')
    .select('id')
    .eq('name', row.name)
    .eq('city', row.city)
    .maybeSingle()

  if (existing) return existing.id

  const { data, error } = await supabaseAdmin
    .from('venues')
    .insert(row)
    .select('id')
    .single()

  if (error) {
    console.warn(`  ⚠ Could not upsert venue "${row.name}":`, error.message)
    return null
  }

  return data.id
}

// ── Organizer upsert (TM calls these "attractions") ────────────────

async function upsertOrganizer(attractions = []) {
  const attraction = attractions[0]
  if (!attraction?.name) return null

  const row = {
    name:      attraction.name,
    image_url: attraction.images?.find(i => i.ratio === '16_9' && i.width > 500)?.url ?? null,
  }

  const { data: existing } = await supabaseAdmin
    .from('organizations')
    .select('id')
    .eq('name', row.name)
    .maybeSingle()

  if (existing) return existing.id

  const { data, error } = await supabaseAdmin
    .from('organizations')
    .insert(row)
    .select('id')
    .single()

  if (error) {
    console.warn(`  ⚠ Could not upsert organizer "${row.name}":`, error.message)
    return null
  }

  return data.id
}

// ── Main ───────────────────────────────────────────────────────────

async function fetchAllPages() {
  const startDateTime = new Date().toISOString().split('.')[0] + 'Z'
  const endDateTime   = new Date(Date.now() + DAYS_AHEAD * 86400_000).toISOString().split('.')[0] + 'Z'

  let page     = 0
  let hasMore  = true
  const all    = []

  console.log(`\n🔍  Searching Ticketmaster within ${RADIUS_MILES} miles of Akron, OH…`)

  while (hasMore) {
    const data = await tm('/events.json', {
      latlong:           `${AKRON_LAT},${AKRON_LNG}`,
      radius:            RADIUS_MILES,
      unit:              'miles',
      countryCode:       'US',
      startDateTime,
      endDateTime,
      size:              PAGE_SIZE,
      page,
      sort:              'date,asc',
    })

    const events = data._embedded?.events ?? []
    all.push(...events)

    const totalPages = data.page?.totalPages ?? 1
    console.log(`  Page ${page + 1}/${totalPages}: ${events.length} events (total: ${all.length})`)

    hasMore = page + 1 < totalPages
    page++

    if (hasMore) await new Promise(r => setTimeout(r, 200))
  }

  return all
}

// ── Dedicated-scraper exclusion list ──────────────────────────────────────
// Events covered by a purpose-built scraper are skipped here to prevent
// cross-source duplicates.  The dedicated scrapers produce richer data
// (promotions, exact venue coords, etc.) so they're always the canonical copy.
//
// Match rule: ev.name (lowercased) contains any of these substrings.
const DEDICATED_SCRAPER_KEYWORDS = [
  'rubberducks',  // scrape-rubberducks.js owns all Akron RubberDucks home games
]

function isDedicatedlyScraped(ev) {
  const name = (ev.name ?? '').toLowerCase()
  return DEDICATED_SCRAPER_KEYWORDS.some(kw => name.includes(kw))
}

/**
 * Summit County locality gate — NEVER trust the API's radius search (the
 * 25-mile circle around Akron reaches Hartville, Canton, and Rootstown; the
 * 2026-07-08 audit found 28 of 140 upcoming rows out-of-county, cf. the
 * Eventbrite NE-Ohio incident). classifySummitLocation is the shared source
 * of truth: coords → point-in-polygon; coord-less → city allowlist /
 * blocklist; neither → 'unknown', which processEvents routes to the review
 * queue instead of publishing. Strict Summit mandate (2026-07-14) — replaces
 * the old default-in behavior for unknown geo (TM venues virtually always
 * carry coords, so that path stays rare).
 */
export function classifySummitVenue(tmVenue) {
  return classifySummitLocation({
    lat:  tmVenue?.location?.latitude,
    lng:  tmVenue?.location?.longitude,
    city: tmVenue?.city?.name,
  })
}

/** Strict boolean wrapper — kept for tests/back-compat; only 'in' passes. */
export function isSummitVenue(tmVenue) {
  return classifySummitVenue(tmVenue) === 'in'
}

/**
 * Resolve start/end times from a TM `dates` object.
 *
 * TM sends a filler `dateTime` (often local midnight or a placeholder hour)
 * even when the show time is unannounced, flagged by `start.timeTBA`,
 * `start.noSpecificTime`, or a missing `start.localTime`. Trusting that
 * dateTime published invented times as if confirmed. Instead:
 *   - dateTBA, or no localDate and no dateTime → start_at null (row skipped)
 *   - time unknown → noon Eastern on localDate, time_inferred: true
 *     (upsertEventSafe then adds the disclosure note + needs_review)
 *   - otherwise → TM's dateTime verbatim (or localDate+localTime in ET)
 * end_at is always null — TM rarely provides end times.
 */
export function resolveTmTimes(dates) {
  const start = dates?.start ?? {}
  const none = { start_at: null, end_at: null, time_inferred: false }
  if (start.dateTBA === true || (!start.localDate && !start.dateTime)) return none

  const timeUnknown = start.timeTBA === true || start.noSpecificTime === true || !start.localTime
  if (timeUnknown) {
    const start_at = easternToIso(start.localDate, '12:00:00')
    return start_at ? { start_at, end_at: null, time_inferred: true } : none
  }
  // Real localTime but no UTC dateTime: build it from the Eastern wall clock.
  const start_at = start.dateTime ?? easternToIso(start.localDate, start.localTime)
  return { start_at: start_at ?? null, end_at: null, time_inferred: false }
}

async function processEvents(rawEvents) {
  let inserted = 0
  let skipped  = 0

  for (const ev of rawEvents) {
    try {
      // Skip events owned by a dedicated scraper — avoids cross-source duplicates.
      if (isDedicatedlyScraped(ev)) {
        skipped++
        continue
      }

      const venue     = ev._embedded?.venues?.[0]

      const locality = classifySummitVenue(venue)
      if (locality === 'out') {
        console.log(`  ⛔ Skipping "${ev.name}" — outside Summit County (${venue?.city?.name ?? 'unknown city'})`)
        skipped++
        continue
      }
      const geoUnknown = locality === 'unknown'
      if (geoUnknown) {
        console.log(`  🟡 Unknown locality for "${ev.name}" (${venue?.city?.name ?? 'no city'}) → review queue`)
      }

      const venueId   = await upsertVenue(venue)
      const orgId     = await upsertOrganizer(ev._embedded?.attractions)

      const { price_min, price_max } = parsePrice(ev.priceRanges)
      const category = parseCategory(ev.classifications)
      const tags     = parseTags(ev.classifications)

      // Best available image (prefer 16:9 at reasonable size)
      const image = ev.images
        ?.filter(i => i.ratio === '16_9')
        ?.sort((a, b) => b.width - a.width)[0]?.url ?? null

      const row = {
        // TM's own data carries mojibake apostrophes as literal "???"
        // ("Rachmaninoff???s", observed 2026-07-16 on 5 Blossom listings).
        // Repair only the letter???letter shape so real question marks survive.
        title:           fixTmMojibake(ev.name),
        description:     fixTmMojibake(normalizeTmDescription(ev.info ?? ev.pleaseNote ?? null)),
        // start_at / end_at / time_inferred — never trust TM's filler dateTime
        // when the show time is TBA (see resolveTmTimes).
        ...resolveTmTimes(ev.dates),
        category,
        is_family:       parseIsFamily(ev.classifications),
        tags,
        price_min,
        price_max,
        age_restriction: 'not_specified',
        image_url:       image,
        ticket_url:      ev.url ?? null,
        source:          'ticketmaster',
        source_id:       String(ev.id),
        // Unknown locality → review queue, never the public calendar.
        status:          geoUnknown ? 'pending_review' : 'published',
        needs_review:    geoUnknown ? true : undefined,
        featured:        false,
      }

      if (!row.start_at) { skipped++; continue }

      const enrichedRow = await enrichWithImageDimensions(row)
      const { data: upserted, error } = await upsertEventSafe(enrichedRow)

      if (error) {
        console.warn(`  ⚠ Upsert failed for "${row.title}":`, error.message)
        skipped++
      } else {
        await linkEventVenue(upserted.id, venueId)
        await linkEventOrganization(upserted.id, orgId)
        inserted++
      }

    } catch (err) {
      console.warn(`  ⚠ Error processing "${ev.name}":`, err.message)
      skipped++
    }
  }

  return { inserted, skipped }
}

async function main() {
  console.log('🚀  Starting Ticketmaster ingestion…')
  const start = Date.now()

  if (!TM_KEY) {
    console.error('❌  Missing TICKETMASTER_API_KEY in .env')
    process.exit(1)
  }

  try {
    // Polygon for the locality gate — pointInSummitCounty() throws if unloaded.
    await preloadSummitCountyBoundary()

    const rawEvents = await fetchAllPages()
    console.log(`\n📥  Processing ${rawEvents.length} events…`)

    const { inserted, skipped } = await processEvents(rawEvents)
    logUpsertResult('ticketmaster', inserted, 0, skipped)

    console.log(`\n✅  Done in ${((Date.now() - start) / 1000).toFixed(1)}s`)
  } catch (err) {
    console.error('\n❌  Fatal error:', err.message)
    process.exit(1)
  }
}

// Run only when invoked directly (`node scripts/fetch-ticketmaster.js`); importing the module
// for tests exposes the pure parsers without triggering a live run.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main()
}
