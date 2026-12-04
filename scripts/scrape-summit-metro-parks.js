/**
 * scrape-summit-metro-parks.js
 *
 * Fetches upcoming events from Summit Metro Parks via their
 * WordPress / The Events Calendar (Tribe) REST API.
 *
 * Usage:
 *   node scripts/scrape-summit-metro-parks.js
 *
 * Required .env vars:
 *   VITE_SUPABASE_URL         — Supabase project URL
 *   SUPABASE_SERVICE_ROLE_KEY — Supabase service role key
 */

import { pathToFileURL } from 'node:url'
import 'dotenv/config'

import {
  logUpsertResult, logScraperError, stripHtml, enrichWithImageDimensions, upsertEventSafe,
  setEventVenue, linkEventOrganization, ensureVenue, linkOrganizationVenue,
  parseCostFromTribe, parseTagsFromTribe, ensureOrganization,
  easternTodayIso, isVirtualVenueName,
} from './lib/normalize.js'
import { fetchTribeEvents, resolveTribeTimes } from './lib/tribe-events.js'

const BASE_URL   = 'https://www.summitmetroparks.org/wp-json/tribe/events/v1/events'
const PER_PAGE   = 50
const DAYS_AHEAD = 180

// ── Category mapping ───────────────────────────────────────────────────────

function parseCategory(categories = [], tags = []) {
  const names = [
    ...categories.map(c => (c.name ?? c.slug ?? '').toLowerCase()),
    ...tags.map(t => (t.name ?? t.slug ?? '').toLowerCase()),
  ]
  // Word-boundary helpers — prevents substring false positives like
  // "pruning" → fitness, "classical" → education, "transport" → sports.
  const has    = (kw) => names.some(n => n.includes(kw))
  const hasWord = (kw) => names.some(n => new RegExp(`\\b${kw}\\b`).test(n))

  if (has('music') || has('concert')) return 'music'
  if (has('fitness') || hasWord('run') || hasWord('bike') || has('paddle')) return 'fitness'
  if (hasWord('sport')) return 'sports'
  // Everything else from Summit Metro Parks is nature-flavored. The
  // education-keyword branch (workshops, programs, classes) and the
  // generic fallback used to return 'community' / 'education' — both
  // were re-tagged to 'nature' by the May 2026 backfill, so future
  // scrapes match that decision.
  if (has('educat') || has('program') || hasWord('class') || has('workshop') || has('learn')) return 'outdoors'
  return 'outdoors'
}

// ── Venue cache ────────────────────────────────────────────────────────────

const venueCache = new Map()

async function ensureOrgVenue() {
  if (venueCache.has('__org__')) return venueCache.get('__org__')

  const venueId = await ensureVenue('Summit Metro Parks', {
    address:       '975 Treaty Line Rd',
    city:          'Akron',
    state:         'OH',
    zip:           '44313',
    lat:           41.1567,
    lng:           -81.5940,
    parking_type:  'lot',
    parking_notes: 'Free parking available at most park trailheads.',
    website:       'https://www.summitmetroparks.org',
  })

  venueCache.set('__org__', venueId)
  return venueId
}

async function ensureEventVenue(tribeVenue, orgVenueId, organizerId) {
  if (!tribeVenue?.venue) return orgVenueId

  const name = tribeVenue.venue.trim()
  if (!name) return orgVenueId
  // "Virtual" / "Online" programs: ensureVenue refuses to mint these names
  // anyway; link the SMP HQ venue so the event is never venue-less. buildRow
  // marks the row event_attendance_mode 'online'.
  if (isVirtualVenueName(name)) return orgVenueId
  if (venueCache.has(name)) return venueCache.get(name)

  // Use API-provided venue details only — no org-specific fallbacks
  const venueId = await ensureVenue(name, {
    address:      tribeVenue.address ?? null,
    city:         tribeVenue.city ?? 'Akron',
    state:        tribeVenue.stateprovince ?? 'OH',
    zip:          tribeVenue.zip ?? null,
    lat:          tribeVenue.geo_lat ? parseFloat(tribeVenue.geo_lat) : null,
    lng:          tribeVenue.geo_lng ? parseFloat(tribeVenue.geo_lng) : null,
    parking_type: tribeVenue.address ? 'lot' : 'unknown',
    website:      tribeVenue.website ?? null,
  })

  // All SMP park venues are owned/operated by the organization
  if (venueId && organizerId) {
    await linkOrganizationVenue(organizerId, venueId)
  }

  venueCache.set(name, venueId ?? orgVenueId)
  return venueId ?? orgVenueId
}

// ── Fetch ──────────────────────────────────────────────────────────────────

async function fetchAllPages() {
  const startDate = easternTodayIso()
  const endDate   = new Date(Date.now() + DAYS_AHEAD * 86400_000).toISOString().split('T')[0]

  console.log('\n🔍  Fetching Summit Metro Parks events via Tribe REST API…')

  return fetchTribeEvents({
    baseUrl:   BASE_URL,
    label:     "Summit Metro Parks",
    startDate,
    endDate,
    perPage:   PER_PAGE,
    userAgent: 'Mozilla/5.0 (compatible; The330-bot/1.0)',
    stopOnEmptyPage: true,
    errorBodyLimit: Infinity,
  })
}

// ── Build row (pure) ───────────────────────────────────────────────────────

/**
 * Map one raw Tribe event to the events row this scraper upserts (minus venue
 * and organization links, which need the DB). Pure, so tests exercise the real
 * mapping. All-day events get a noon-ET start via resolveTribeTimes and carry
 * the transient `time_inferred` key, which upsertEventSafe turns into the
 * disclosure note + needs_review (respecting manual_overrides locks).
 */
export function buildRow(ev) {
  const { price_min, price_max } = parseCostFromTribe(ev.cost, ev.cost_details)
  const { start_at, end_at, time_inferred } = resolveTribeTimes(ev)

  return {
    title:           ev.title,
    description:     stripHtml(ev.description ?? '') || null,
    start_at,
    end_at,
    ...(time_inferred ? { time_inferred: true } : {}),
    category:        parseCategory(ev.categories, ev.tags),
    tags:            parseTagsFromTribe(ev.categories, ev.tags, ['parks', 'outdoors', 'nature']),
    price_min,
    price_max,
    age_restriction: 'not_specified',
    image_url:       ev.image?.url ?? null,
    ticket_url:      ev.website || ev.url || null,
    source:          'summit_metro_parks',
    source_id:       String(ev.id),
    status:          'published',
    event_attendance_mode: isVirtualVenueName(ev.venue?.venue) ? 'online' : 'offline',
    // NEVER machine-set `featured`. It's a human-only editorial call made
    // in the admin UI; a source flagging its own event says nothing about
    // whether it deserves the digest hero slot. (Was `ev.featured ?? false`.)
    featured:        false,
  }
}

// ── Process ────────────────────────────────────────────────────────────────

async function processEvents(rawEvents, orgVenueId, organizerId) {
  let inserted = 0, skipped = 0

  for (const ev of rawEvents) {
    try {
      const venueId = await ensureEventVenue(ev.venue, orgVenueId, organizerId)
      const row = buildRow(ev)

      if (!row.start_at) { skipped++; continue }

      const enrichedRow = await enrichWithImageDimensions(row)
      const { data: upserted, error } = await upsertEventSafe(enrichedRow)

      if (error) {
        console.warn(`  ⚠ Upsert failed for "${row.title}":`, error.message)
        skipped++
      } else {
        // setEventVenue (not linkEventVenue): replaces a stale link when the
        // program's venue changes, and honours an admin venue lock.
        await setEventVenue(upserted.id, venueId)
        await linkEventOrganization(upserted.id, organizerId)
        inserted++
      }
    } catch (err) {
      console.warn(`  ⚠ Error processing "${ev.title}":`, err.message)
      skipped++
    }
  }

  return { inserted, skipped }
}

// ── Entry point ────────────────────────────────────────────────────────────

async function main() {
  console.log('🚀  Starting Summit Metro Parks ingestion…')
  const start = Date.now()

  try {
    const orgVenueId = await ensureOrgVenue()
    const organizerId = await ensureOrganization('Summit Metro Parks', {
      website:     'https://www.summitmetroparks.org',
      description: 'Summit Metro Parks is a system of parks and green spaces serving Summit County, Ohio, offering trails, nature programs, and outdoor recreation.',
    })

    await linkOrganizationVenue(organizerId, orgVenueId)

    const rawEvents = await fetchAllPages()
    console.log(`\n📥  Processing ${rawEvents.length} events…`)

    const { inserted, skipped } = await processEvents(rawEvents, orgVenueId, organizerId)
    await logUpsertResult('summit_metro_parks', inserted, 0, skipped, {
      eventsFound: rawEvents.length,
      durationMs:  Date.now() - start,
    })
    console.log(`\n✅  Done in ${((Date.now() - start) / 1000).toFixed(1)}s`)
  } catch (err) {
    await logScraperError('summit_metro_parks', err, start)
    process.exit(1)
  }
}

// Run only when invoked directly (`node scripts/scrape-summit-metro-parks.js`); importing the module
// for tests exposes the pure parsers without triggering a live run.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main()
}
