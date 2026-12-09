/**
 * scrape-summit-artspace.js
 *
 * Fetches upcoming events from Summit Artspace (summitartspace.org) via
 * The Events Calendar (Tribe) REST API — no HTML scraping needed.
 *
 * Usage:
 *   node scripts/scrape-summit-artspace.js
 *
 * Required .env vars:
 *   VITE_SUPABASE_URL         — Supabase project URL
 *   SUPABASE_SERVICE_ROLE_KEY — Supabase service role key
 */

import { pathToFileURL } from 'node:url'
import 'dotenv/config'
import { supabaseAdmin } from './lib/supabase-admin.js'
import {
  logUpsertResult, logScraperError, stripHtml, enrichWithImageDimensions, upsertEventSafe,
  linkEventVenue, linkEventOrganization, ensureVenue, linkOrganizationVenue,
  parseCostFromTribe, parseTagsFromTribe, ensureOrganization,
  easternTodayIso,
} from './lib/normalize.js'

const BASE_URL   = 'https://www.summitartspace.org/wp-json/tribe/events/v1/events'
const PER_PAGE   = 50
const DAYS_AHEAD = 180   // 6 months out

// ── Helpers ───────────────────────────────────────────────────────────────

// stripHtml imported from normalize.js — handles all named + numeric HTML entities

/** Extract the first usable image URL from the Tribe image object or description HTML */
function parseImage(imageObj, descriptionHtml = '') {
  // Tribe API `image` field
  if (imageObj && imageObj.url) return imageObj.url

  // Fall back to first <img> src in description
  const match = descriptionHtml.match(/<img[^>]+src="([^"]+)"/)
  return match?.[1] ?? null
}

/** Map Tribe category slugs → v2 category. Audience/purpose slugs
 *  (family, nonprofit/fundrais) are facet territory — text inference
 *  flags those; content stays on the arts default. */
function parseCategory(categories = []) {
  const slugs = categories.map(c => c.slug?.toLowerCase() ?? '')
  const has = (kw) => slugs.some(s => s.includes(kw))
  const hasWord = (kw) => slugs.some(s => new RegExp(`\\b${kw}\\b`).test(s))

  if (has('music') || has('concert') || has('perform')) return 'music'
  if (has('art') || has('exhibit') || has('gallery')) return 'visual-art'
  if (has('market')) return 'market'
  if (has('food') || has('culinary')) return 'food'
  if (has('fitness') || hasWord('run')) return 'fitness'
  if (hasWord('sport')) return 'sports'
  if (has('educat') || has('workshop') || hasWord('class')) return 'visual-art' // art classes at an art org

  // Summit Artspace is primarily an arts org — default to visual-art
  return 'visual-art'
}

// ── Occurrence sanity checks ──────────────────────────────────────────────

/** Parse a Tribe UTC timestamp ('YYYY-MM-DD HH:MM:SS') as UTC → epoch ms, or NaN. */
function parseUtcMs(value) {
  if (typeof value !== 'string' || !value.trim()) return NaN
  let iso = value.trim().replace(' ', 'T')
  if (!/(Z|[+-]\d{2}:?\d{2})$/i.test(iso)) iso += 'Z'
  return Date.parse(iso)
}

const normalizeTitle = (title) => String(title ?? '').trim().toLowerCase().replace(/\s+/g, ' ')

const DAY_MS = 86_400_000

// Standalone 19xx/20xx year. The look-arounds skip both halves of season
// ranges ("2026-27", "2025 - 26", "2025 – 2026", "2025 — 2026", "2026/27") and
// founding years ("since 1998", "est. 1985", "founded in 1975").
const TITLE_YEAR_RE =
  /(?<![\d\-–—/]\s*)(?<!\b(?:since|est\.?|founded(?:\s+in)?)\s+)\b((?:19|20)\d{2})\b(?!\s*[-–—/]\s*\d)/gi

/**
 * Ghost test for one same-title group (members sorted by start, each with a
 * parseable span). Tribe expands a recurring long exhibition into occurrences
 * that all share ONE duration, so a ghost series is: every span ≥ 24h, all
 * spans less than 1 day apart (absorbs a 1h DST shift), and at least one
 * adjacent pair where the earlier occurrence is still running when the next
 * starts (gap > 0, span > gap).
 * A long exhibition plus a short reception, or a festival listed once per day
 * with a shared end date (3d/2d/1d, or even 2d/1d), fails the equal-span test.
 */
function isGhostSeries(spanned) {
  if (spanned.length < 2) return false
  const spans = spanned.map(m => m.spanMs)
  if (Math.min(...spans) < DAY_MS || Math.max(...spans) - Math.min(...spans) >= DAY_MS) return false
  return spanned.some((m, i) => {
    const next = spanned[i + 1]
    if (!next) return false
    const gapMs = next.startMs - m.startMs
    return gapMs > 0 && m.spanMs > gapMs
  })
}

/**
 * Decide, per raw Tribe event, whether to keep, skip or flag it — pure, no I/O.
 * Same-title groups use the normalized title; untitled events are never grouped.
 *
 * 1. skip 'recurring-exhibition': the group passes isGhostSeries() over its
 *    members with a parseable start AND end. The WHOLE group is dropped,
 *    including members whose end (or start) is missing: they carry the same
 *    title as a confirmed ghost and would otherwise be ingested as stray
 *    copies of it. Skip, never flag: a needs_review row stays published.
 * 2. flag 'overlapping-occurrences': in a non-ghost group, an occurrence that
 *    starts strictly after an earlier same-title occurrence and before the
 *    latest end seen so far (running max, so 10–15 / 11–12 / 12–13 flags all
 *    three). Both it and the occurrence holding that max end are flagged.
 *    Identical-start duplicates are left alone.
 * 3. flag 'past-year-in-title': a standalone year in the title earlier than
 *    the occurrence's Eastern start year (ev.start_date wall date).
 * 4. flag 'long-span': any non-skipped occurrence spanning > maxSpanDays. A lone
 *    ghost tail (one occurrence left in the window) cannot be told apart from
 *    a real long one-off, so it lands here and goes to needs_review.
 *
 * A missing/unparseable end yields span 0, so no span rule fires for it.
 *
 * @param {object[]} rawEvents Tribe REST events
 * @param {{ maxSpanDays?: number }} [opts]
 * @returns {{ action: 'keep'|'skip'|'flag', reason: string|null }[]} aligned with rawEvents
 */
export function assessOccurrences(rawEvents, { maxSpanDays = 14 } = {}) {
  const events = Array.isArray(rawEvents) ? rawEvents : []
  const info = events.map((ev, index) => {
    const startMs  = parseUtcMs(ev?.utc_start_date)
    const endMs    = parseUtcMs(ev?.utc_end_date)
    const hasSpan  = Number.isFinite(startMs) && Number.isFinite(endMs)
    const spanMs   = hasSpan ? Math.max(0, endMs - startMs) : 0
    return { index, key: normalizeTitle(ev?.title), startMs, spanMs, hasSpan }
  })

  const groups = new Map()
  for (const item of info) {
    if (!item.key) continue // untitled: treat as a singleton
    if (!groups.has(item.key)) groups.set(item.key, [])
    groups.get(item.key).push(item)
  }

  const ghostKeys  = new Set()
  const overlapIdx = new Set()
  for (const [key, members] of groups) {
    if (members.length < 2) continue
    const dated = members.filter(m => Number.isFinite(m.startMs)).sort((a, b) => a.startMs - b.startMs)
    if (isGhostSeries(dated.filter(m => m.hasSpan))) { ghostKeys.add(key); continue }

    let owner = null // the earlier occurrence with the latest end so far
    for (const m of dated) {
      if (owner && m.startMs > owner.startMs && m.startMs < owner.startMs + owner.spanMs) {
        overlapIdx.add(owner.index).add(m.index)
      }
      if (!owner || m.startMs + m.spanMs > owner.startMs + owner.spanMs) owner = m
    }
  }

  const maxSpanMs = maxSpanDays * DAY_MS
  return info.map(({ index, key, spanMs }) => {
    if (ghostKeys.has(key)) return { action: 'skip', reason: 'recurring-exhibition' }
    if (overlapIdx.has(index)) return { action: 'flag', reason: 'overlapping-occurrences' }

    const ev = events[index]
    const startYear = Number(String(ev?.start_date ?? '').slice(0, 4))
    if (Number.isInteger(startYear) && startYear > 0) {
      const years = [...String(ev?.title ?? '').matchAll(TITLE_YEAR_RE)].map(m => Number(m[1]))
      if (years.some(y => y < startYear)) return { action: 'flag', reason: 'past-year-in-title' }
    }

    if (spanMs > maxSpanMs) return { action: 'flag', reason: 'long-span' }

    return { action: 'keep', reason: null }
  })
}

// ── Fetch all pages ───────────────────────────────────────────────────────

async function fetchAllPages() {
  const startDate = easternTodayIso()
  const endDate   = new Date(Date.now() + DAYS_AHEAD * 86400_000).toISOString().split('T')[0]

  let page     = 1
  let hasMore  = true
  const all    = []

  console.log(`\n🔍  Fetching Summit Artspace events via Tribe REST API…`)

  while (hasMore) {
    const url = new URL(BASE_URL)
    url.searchParams.set('per_page',   PER_PAGE)
    url.searchParams.set('page',       page)
    url.searchParams.set('start_date', startDate)
    url.searchParams.set('end_date',   endDate)
    url.searchParams.set('status',     'publish')

    const res = await fetch(url.toString(), {
      headers: {
        'Accept':     'application/json',
        'User-Agent': 'Mozilla/5.0 (compatible; The330-bot/1.0)',
      },
      redirect: 'follow',
    })

    if (!res.ok) {
      const body = await res.text()
      throw new Error(`Summit Artspace API error ${res.status}: ${body}`)
    }

    const data   = await res.json()
    const events = data.events ?? []

    all.push(...events)
    console.log(`  Page ${page}/${data.total_pages}: ${events.length} events (total: ${all.length})`)

    hasMore = page < (data.total_pages ?? 1)
    page++

    if (hasMore) await new Promise(r => setTimeout(r, 200))
  }

  return all
}

// ── Process events ────────────────────────────────────────────────────────

export async function processEvents(rawEvents, venueId, organizerId) {
  let inserted = 0
  let skipped  = 0

  // Assess the whole batch once: ghost-series detection needs every occurrence.
  const plan = assessOccurrences(rawEvents)
  const skippedByReason = {}
  const skippedTitles   = new Set()
  const flaggedTitles   = new Set()
  let flagged = 0

  for (const [i, ev] of rawEvents.entries()) {
    const decision = plan[i]
    if (decision.action === 'skip') {
      skipped++
      skippedByReason[decision.reason] = (skippedByReason[decision.reason] ?? 0) + 1
      skippedTitles.add(ev.title)
      continue
    }

    try {
      const { price_min, price_max } = parseCostFromTribe(ev.cost, ev.cost_details)
      const category  = parseCategory(ev.categories)
      const tags      = parseTagsFromTribe(ev.categories, ev.tags, [])
      const imageUrl  = parseImage(ev.image, ev.description)
      const descText  = stripHtml(ev.description)

      // Prefer the event's own venue if it has one; fall back to Summit Artspace
      let eventVenueId = venueId
      if (ev.venue && ev.venue.id) {
        const v = ev.venue
        const { data: existingV } = await supabaseAdmin
          .from('venues')
          .select('id')
          .eq('name', v.venue)
          .maybeSingle()

        if (existingV) {
          eventVenueId = existingV.id
        } else {
          const { data: newV } = await supabaseAdmin
            .from('venues')
            .insert({
              name:         v.venue,
              address:      v.address ?? null,
              city:         v.city ?? 'Akron',
              state:        v.stateprovince ?? 'OH',
              zip:          v.zip ?? null,
              lat:          v.geo_lat ? parseFloat(v.geo_lat) : null,
              lng:          v.geo_lng ? parseFloat(v.geo_lng) : null,
              parking_type: 'unknown',
              website:      v.website ?? null,
            })
            .select('id')
            .single()

          if (newV) eventVenueId = newV.id
        }
      }

      const row = {
        title:           ev.title,
        description:     descText || null,
        start_at:        ev.utc_start_date ? ev.utc_start_date.replace(' ', 'T') + 'Z' : null,
        end_at:          ev.utc_end_date   ? ev.utc_end_date.replace(' ', 'T') + 'Z'   : null,
        category,
        tags,
        price_min,
        price_max,
        age_restriction: 'not_specified',
        image_url:       imageUrl,
        // ev.website is the OPTIONAL "Event Website" field organizers fill in
        // (often blank for in-house programming like Spring Exhibitions).
        // ev.url is the Tribe Events Calendar canonical detail page on
        // summitartspace.org — always present. Use website for ticket_url
        // when set, and the source detail page as a guaranteed fallback so
        // every event has at least one outbound link.
        ticket_url:      ev.website || null,
        source_url:      ev.url || ev.website || null,
        source:          'summit_artspace',
        source_id:       String(ev.id),
        status:          'published',
        // NEVER machine-set `featured`. It's a human-only editorial call made
        // in the admin UI; a source flagging its own event says nothing about
        // whether it deserves the digest hero slot. (Was `ev.featured ?? false`.)
        featured:        false,
      }

      // Suspicious occurrence (overlap, stale year in title, very long span):
      // ingest it but route it to the admin review queue.
      if (decision.action === 'flag') {
        row.needs_review = true
        flagged++
        flaggedTitles.add(row.title)
      }

      if (!row.start_at) { skipped++; continue }

      const enrichedRow = await enrichWithImageDimensions(row)
      const { data: upserted, error } = await upsertEventSafe(enrichedRow)

      if (error) {
        console.warn(`  ⚠ Upsert failed for "${row.title}":`, error.message)
        skipped++
      } else {
        await linkEventVenue(upserted.id, eventVenueId)
        await linkEventOrganization(upserted.id, organizerId)
        inserted++
      }

    } catch (err) {
      console.warn(`  ⚠ Error processing "${ev.title}":`, err.message)
      skipped++
    }
  }

  const skippedTotal = Object.values(skippedByReason).reduce((a, b) => a + b, 0)
  if (skippedTotal || flagged) {
    const reasons = Object.entries(skippedByReason).map(([r, n]) => `${r}=${n}`).join(', ')
    const list = (titles) => {
      if (!titles.size) return ''
      const all = [...titles]
      const more = all.length > 10 ? ` (+${all.length - 10} more)` : ''
      return ` [${all.slice(0, 10).join(' | ')}${more}]`
    }
    console.warn(
      `  ⚠ Occurrence check: skipped ${skippedTotal}${reasons ? ` (${reasons})` : ''}${list(skippedTitles)}`
      + `; flagged ${flagged} for review${list(flaggedTitles)}`,
    )
  }

  return { inserted, skipped }
}

// ── Entry point ───────────────────────────────────────────────────────────

async function main() {
  console.log('🚀  Starting Summit Artspace ingestion…')
  const start = Date.now()

  try {
    const venueId = await ensureVenue('Summit Artspace', {
      address:      '140 E Market St',
      city:         'Akron',
      state:        'OH',
      zip:          '44308',
      lat:          41.0821,
      lng:          -81.5148,
      parking_type: 'street',
      website:      'https://www.summitartspace.org',
    })

    const organizerId = await ensureOrganization('Summit Artspace', {
      website:     'https://www.summitartspace.org',
      description: 'Summit Artspace is a multi-disciplinary arts center in downtown Akron, OH.',
    })

    await linkOrganizationVenue(organizerId, venueId)

    const rawEvents = await fetchAllPages()
    console.log(`\n📥  Processing ${rawEvents.length} events…`)

    const { inserted, skipped } = await processEvents(rawEvents, venueId, organizerId)
    await logUpsertResult('summit_artspace', inserted, 0, skipped, {
      eventsFound: rawEvents.length,
      durationMs:  Date.now() - start,
    })
    console.log(`\n✅  Done in ${((Date.now() - start) / 1000).toFixed(1)}s`)
  } catch (err) {
    await logScraperError('summit_artspace', err, start)
    process.exit(1)
  }
}

// Run only when invoked directly (`node scripts/scrape-summit-artspace.js`); importing the module
// for tests exposes the pure parsers without triggering a live run.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main()
}
