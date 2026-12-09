/**
 * test-summit-artspace.js
 *
 * Integration tests for the Summit Artspace scraper's data processing pipeline.
 * Tests every permutation of the Tribe API response structure to ensure proper
 * normalization, category mapping, tag parsing, and error handling.
 *
 * Summit Artspace is a multi-disciplinary arts center that defaults events to 'art'.
 *
 * Run:
 *   node --test scripts/tests/test-summit-artspace.js
 */

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

// ── Set dummy env vars before any imports ────────────────────────────────────
process.env.VITE_SUPABASE_URL        = process.env.VITE_SUPABASE_URL        || 'https://dummy.supabase.co'
process.env.SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || 'dummy-key'

// ── Import fixtures ──────────────────────────────────────────────────────────
import {
  COMPLETE_EVENT,
  MUSIC_EVENT,
  FOOD_MARKET_EVENT,
  FITNESS_EVENT,
  WORKSHOP_EVENT,
  FUNDRAISER_EVENT,
  FAMILY_EVENT,
  MISSING_START_DATE,
  NO_DESCRIPTION_EVENT,
  DEFAULT_ART_EVENT,
  FEATURED_EVENT,
  IMAGE_IN_DESCRIPTION,
  ALL_FIXTURES,
  GHOST_SPRING_SERIES,
  GHOST_HOLIDAY_SERIES,
  EXHIBITION_PLUS_RECEPTION,
  FESTIVAL_PER_DAY,
  OVERLAP_CHAIN,
  WEEKLY_CLASS_SERIES,
  DUPLICATE_PLUS_WEEKLY,
  SAME_DAY_OVERLAP,
  SIX_WEEK_EXHIBITION,
  PAST_YEAR_TITLE,
  SEASON_RANGE_TITLE,
  CURRENT_YEAR_TITLE,
  NO_YEAR_TITLE,
  EASTERN_YEAR_BOUNDARY,
  MISSING_END_DATE,
} from './fixtures/summit-artspace-events.js'

// ── Import shared utilities (pure functions) ─────────────────────────────────
import { stripHtml, parseCostFromTribe, parseTagsFromTribe } from '../lib/normalize.js'

// ════════════════════════════════════════════════════════════════════════════
// RE-IMPLEMENT SCRAPER LOGIC FOR TESTABILITY
// ════════════════════════════════════════════════════════════════════════════

// ── Image extraction with fallback ───────────────────────────────────────────

function parseImage(imageObj, descriptionHtml = '') {
  if (imageObj && imageObj.url) return imageObj.url
  if (!descriptionHtml) return null
  const match = descriptionHtml.match(/<img[^>]+src="([^"]+)"/)
  return match?.[1] ?? null
}

// ── Category mapping (mirrors scraper) ───────────────────────────────────────

function parseCategory(categories = []) {
  const slugs = categories.map(c => c.slug?.toLowerCase() ?? '')

  if (slugs.some(s => s.includes('music') || s.includes('concert') || s.includes('perform'))) return 'music'
  if (slugs.some(s => s.includes('art') || s.includes('exhibit') || s.includes('gallery'))) return 'art'
  if (slugs.some(s => s.includes('food') || s.includes('market') || s.includes('culinary'))) return 'food'
  if (slugs.some(s => s.includes('sport') || s.includes('fitness') || s.includes('run'))) return 'sports'
  if (slugs.some(s => s.includes('educat') || s.includes('workshop') || s.includes('class'))) return 'education'
  if (slugs.some(s => s.includes('nonprofit') || s.includes('fundrais') || s.includes('benefit'))) return 'nonprofit'
  if (slugs.some(s => s.includes('communit') || s.includes('family'))) return 'community'

  // Summit Artspace is primarily an arts org — default to 'art'
  return 'art'
}

function normalizeEvent(ev) {
  const { price_min, price_max } = parseCostFromTribe(ev.cost, ev.cost_details)
  const category = parseCategory(ev.categories)
  const tags = parseTagsFromTribe(ev.categories, ev.tags, [])
  const imageUrl = parseImage(ev.image, ev.description)
  const descText = stripHtml(ev.description ?? '')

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
    ticket_url:      ev.website || null,
    source:          'summit_artspace',
    source_id:       String(ev.id),
    status:          'published',
    // Mirrors the scraper: featured is human-only, never derived from source.
    featured:        false,
  }

  if (!row.start_at) return null
  return row
}

// ════════════════════════════════════════════════════════════════════════════
// TESTS: Category Mapping
// ════════════════════════════════════════════════════════════════════════════

describe('Summit Artspace: Category Mapping', () => {
  it('maps music/concert/perform to music', () => {
    assert.equal(parseCategory([{ slug: 'music' }]), 'music')
    assert.equal(parseCategory([{ slug: 'concert' }]), 'music')
    assert.equal(parseCategory([{ slug: 'performance' }]), 'music')
  })

  it('maps art/exhibit/gallery to art', () => {
    assert.equal(parseCategory([{ slug: 'art' }]), 'art')
    assert.equal(parseCategory([{ slug: 'exhibition' }]), 'art')
    assert.equal(parseCategory([{ slug: 'gallery' }]), 'art')
  })

  it('maps food/market/culinary to food', () => {
    assert.equal(parseCategory([{ slug: 'food' }]), 'food')
    assert.equal(parseCategory([{ slug: 'market' }]), 'food')
    assert.equal(parseCategory([{ slug: 'culinary' }]), 'food')
  })

  it('maps sport/fitness/run to sports', () => {
    assert.equal(parseCategory([{ slug: 'sports' }]), 'sports')
    assert.equal(parseCategory([{ slug: 'fitness' }]), 'sports')
    assert.equal(parseCategory([{ slug: 'run' }]), 'sports')
  })

  it('maps education/workshop/class to education', () => {
    assert.equal(parseCategory([{ slug: 'education' }]), 'education')
    assert.equal(parseCategory([{ slug: 'workshop' }]), 'education')
    assert.equal(parseCategory([{ slug: 'class' }]), 'education')
  })

  it('maps nonprofit/fundrais/benefit to nonprofit', () => {
    assert.equal(parseCategory([{ slug: 'nonprofit' }]), 'nonprofit')
    assert.equal(parseCategory([{ slug: 'fundraiser' }]), 'nonprofit')
    assert.equal(parseCategory([{ slug: 'benefit' }]), 'nonprofit')
  })

  it('maps community/family to community', () => {
    assert.equal(parseCategory([{ slug: 'community' }]), 'community')
    assert.equal(parseCategory([{ slug: 'family' }]), 'community')
  })

  it('defaults to art for unknown categories', () => {
    assert.equal(parseCategory([]), 'art')
    assert.equal(parseCategory([{ slug: 'unknown' }]), 'art')
  })
})

// ════════════════════════════════════════════════════════════════════════════
// TESTS: Image Parsing with Fallback
// ════════════════════════════════════════════════════════════════════════════

describe('Summit Artspace: Image Parsing', () => {
  it('extracts URL from image object', () => {
    const url = parseImage({ url: 'https://example.com/art.jpg' })
    assert.equal(url, 'https://example.com/art.jpg')
  })

  it('falls back to img src in description HTML', () => {
    const desc = '<p>Info</p><img src="https://example.com/fallback.jpg">'
    const url = parseImage(null, desc)
    assert.equal(url, 'https://example.com/fallback.jpg')
  })

  it('prefers image object over description fallback', () => {
    const desc = '<img src="https://example.com/fallback.jpg">'
    const url = parseImage({ url: 'https://example.com/primary.jpg' }, desc)
    assert.equal(url, 'https://example.com/primary.jpg')
  })

  it('returns null if no image sources available', () => {
    const url = parseImage(null, '<p>Just text</p>')
    assert.equal(url, null)
  })
})

// ════════════════════════════════════════════════════════════════════════════
// TESTS: Tag Parsing
// ════════════════════════════════════════════════════════════════════════════

describe('Summit Artspace: Tag Parsing', () => {
  it('extracts category and tag names to lowercase', () => {
    const tags = parseTagsFromTribe(
      [{ name: 'Art Exhibition' }],
      [{ name: 'Contemporary' }],
      []
    )
    assert.ok(tags.includes('art exhibition'))
    assert.ok(tags.includes('contemporary'))
  })

  it('handles empty extra tags', () => {
    const tags = parseTagsFromTribe(
      [{ name: 'Exhibition' }],
      [],
      []
    )
    assert.ok(Array.isArray(tags))
    assert.ok(tags.includes('exhibition'))
  })

  it('deduplicates tags', () => {
    const tags = parseTagsFromTribe(
      [{ name: 'Art' }],
      [{ name: 'Art' }],
      []
    )
    const artCount = tags.filter(t => t === 'art').length
    assert.equal(artCount, 1)
  })
})

// ════════════════════════════════════════════════════════════════════════════
// TESTS: Cost Parsing
// ════════════════════════════════════════════════════════════════════════════

describe('Summit Artspace: Cost Parsing', () => {
  it('parses single price', () => {
    const { price_min, price_max } = parseCostFromTribe('$15', {})
    assert.equal(price_min, 15)
    assert.equal(price_max, null)
  })

  it('parses price range', () => {
    const { price_min, price_max } = parseCostFromTribe('$35 - $45', {})
    assert.equal(price_min, 35)
    assert.equal(price_max, 45)
  })

  it('parses cost_details.values', () => {
    const { price_min, price_max } = parseCostFromTribe(
      'ignored',
      { values: ['150'] }
    )
    assert.equal(price_min, 150)
    assert.equal(price_max, null)
  })

  it('parses Free cost', () => {
    const { price_min, price_max } = parseCostFromTribe('Free', {})
    assert.equal(price_min, 0)
    assert.equal(price_max, null)
  })
})

// ════════════════════════════════════════════════════════════════════════════
// TESTS: Full Event Normalization Pipeline
// ════════════════════════════════════════════════════════════════════════════

describe('Summit Artspace: Event Normalization', () => {
  it('normalizes a complete event correctly', () => {
    const row = normalizeEvent(COMPLETE_EVENT)
    assert.ok(row)
    assert.equal(row.title, 'Contemporary Art Exhibition Opening')
    assert.equal(row.source, 'summit_artspace')
    assert.equal(row.source_id, '5001')
    assert.equal(row.category, 'art')
    assert.equal(row.price_min, 0)
    assert.ok(row.tags.includes('art'))
    assert.ok(row.image_url.includes('art-exhibition.jpg'))
  })

  it('maps music events correctly', () => {
    const row = normalizeEvent(MUSIC_EVENT)
    assert.ok(row)
    assert.equal(row.category, 'music')
    assert.equal(row.price_min, 15)
    assert.equal(row.price_max, 25)
  })

  it('maps food market events to food', () => {
    const row = normalizeEvent(FOOD_MARKET_EVENT)
    assert.ok(row)
    assert.equal(row.category, 'food')
    assert.equal(row.price_min, 0)
    assert.ok(row.tags.includes('market'))
  })

  it('maps fitness events to sports', () => {
    const row = normalizeEvent(FITNESS_EVENT)
    assert.ok(row)
    assert.equal(row.category, 'sports')
    assert.equal(row.price_min, 12)
  })

  it('maps workshop events to education', () => {
    const row = normalizeEvent(WORKSHOP_EVENT)
    assert.ok(row)
    assert.equal(row.category, 'education')
    assert.equal(row.price_min, 35)
    assert.equal(row.price_max, 45)
  })

  it('maps fundraiser events to nonprofit', () => {
    const row = normalizeEvent(FUNDRAISER_EVENT)
    assert.ok(row)
    assert.equal(row.category, 'nonprofit')
    assert.equal(row.price_min, 150)
    assert.equal(row.featured, false)
  })

  it('maps family events to community', () => {
    const row = normalizeEvent(FAMILY_EVENT)
    assert.ok(row)
    assert.equal(row.category, 'community')
  })

  it('skips event with missing start date', () => {
    const row = normalizeEvent(MISSING_START_DATE)
    assert.equal(row, null)
  })

  it('handles event with no description', () => {
    const row = normalizeEvent(NO_DESCRIPTION_EVENT)
    assert.ok(row)
    assert.equal(row.description, null)
    assert.equal(row.category, 'art')
  })

  it('defaults to art for unknown categories', () => {
    const row = normalizeEvent(DEFAULT_ART_EVENT)
    assert.ok(row)
    assert.equal(row.category, 'art')
  })

  it('source featured flag never sets featured (human-only)', () => {
    const row = normalizeEvent(FEATURED_EVENT)
    assert.ok(row)
    assert.equal(row.featured, false)
  })

  it('extracts image from description as fallback', () => {
    const row = normalizeEvent(IMAGE_IN_DESCRIPTION)
    assert.ok(row)
    assert.equal(row.image_url, 'https://example.com/artist-talk.jpg')
  })

  it('strips HTML from description', () => {
    const row = normalizeEvent(COMPLETE_EVENT)
    assert.ok(row)
    assert.ok(!row.description.includes('<p>'))
    assert.ok(!row.description.includes('<strong>'))
  })
})

// ════════════════════════════════════════════════════════════════════════════
// TESTS: Batch Processing Invariants
// ════════════════════════════════════════════════════════════════════════════

describe('Summit Artspace: Batch Processing', () => {
  it('every fixture produces a consistent source field', () => {
    for (const fixture of ALL_FIXTURES) {
      const row = normalizeEvent(fixture)
      if (row) {
        assert.equal(row.source, 'summit_artspace', `source wrong for fixture id=${fixture.id}`)
      }
    }
  })

  it('every non-null row has required fields', () => {
    const REQUIRED = ['title', 'start_at', 'category', 'source', 'source_id', 'status']
    for (const fixture of ALL_FIXTURES) {
      const row = normalizeEvent(fixture)
      if (!row) continue
      for (const field of REQUIRED) {
        assert.ok(row[field] != null, `fixture id=${fixture.id} missing required field '${field}'`)
      }
    }
  })

  it('every non-null row has price_min as a number', () => {
    for (const fixture of ALL_FIXTURES) {
      const row = normalizeEvent(fixture)
      if (!row) continue
      assert.equal(typeof row.price_min, 'number', `fixture id=${fixture.id} price_min not a number`)
    }
  })

  it('tags array is always an array', () => {
    for (const fixture of ALL_FIXTURES) {
      const row = normalizeEvent(fixture)
      if (!row) continue
      assert.ok(Array.isArray(row.tags), `fixture id=${fixture.id} tags not an array`)
    }
  })

  it('no row has HTML in title or description', () => {
    for (const fixture of ALL_FIXTURES) {
      const row = normalizeEvent(fixture)
      if (!row) continue
      assert.ok(!/<[a-zA-Z]/.test(row.title), `fixture id=${fixture.id} has HTML in title`)
      if (row.description) {
        assert.ok(!/<[a-zA-Z]/.test(row.description), `fixture id=${fixture.id} has HTML in description`)
      }
    }
  })

  it('exactly one fixture should be skipped (missing start date)', () => {
    const skipped = ALL_FIXTURES.filter(f => normalizeEvent(f) === null)
    assert.equal(skipped.length, 1)
    assert.equal(skipped[0].id, MISSING_START_DATE.id)
  })

  it('all start_at values are valid ISO 8601 strings', () => {
    for (const fixture of ALL_FIXTURES) {
      const row = normalizeEvent(fixture)
      if (!row) continue
      const parsed = new Date(row.start_at)
      assert.ok(!isNaN(parsed.getTime()), `fixture id=${fixture.id} has invalid start_at: ${row.start_at}`)
      assert.ok(row.start_at.endsWith('Z'), `fixture id=${fixture.id} start_at should end with Z`)
    }
  })

  it('source_id is always a string', () => {
    for (const fixture of ALL_FIXTURES) {
      const row = normalizeEvent(fixture)
      if (!row) continue
      assert.equal(typeof row.source_id, 'string', `fixture id=${fixture.id} source_id not a string`)
    }
  })

  it('category is always one of the allowed values', () => {
    const ALLOWED = ['music', 'art', 'community', 'education', 'sports', 'food', 'nonprofit', 'other']
    for (const fixture of ALL_FIXTURES) {
      const row = normalizeEvent(fixture)
      if (!row) continue
      assert.ok(ALLOWED.includes(row.category), `fixture id=${fixture.id} has invalid category: ${row.category}`)
    }
  })

  it('status is always published', () => {
    for (const fixture of ALL_FIXTURES) {
      const row = normalizeEvent(fixture)
      if (!row) continue
      assert.equal(row.status, 'published', `fixture id=${fixture.id} status is not published`)
    }
  })

  it('age_restriction is always not_specified', () => {
    for (const fixture of ALL_FIXTURES) {
      const row = normalizeEvent(fixture)
      if (!row) continue
      assert.equal(row.age_restriction, 'not_specified', `fixture id=${fixture.id} age_restriction mismatch`)
    }
  })
})

// ════════════════════════════════════════════════════════════════════════════
// assessOccurrences — exercised against the REAL scraper module
// ════════════════════════════════════════════════════════════════════════════

describe('assessOccurrences', () => {
  // Dynamic import AFTER the dummy env vars above are set; the module's entry
  // guard keeps main() from running and supabase-admin stays lazy.
  const load = async () => (await import('../scrape-summit-artspace.js')).assessOccurrences

  const one = async (ev) => (await load())([ev])[0]

  it('skips every occurrence of a self-overlapping ghost series (57-day spans, Fri/Sat)', async () => {
    const plan = (await load())(GHOST_SPRING_SERIES)
    assert.equal(plan.length, 4)
    for (const r of plan) assert.deepEqual(r, { action: 'skip', reason: 'recurring-exhibition' })
  })

  it('skips a same-year (Dec 2026) ghost group', async () => {
    const plan = (await load())(GHOST_HOLIDAY_SERIES)
    for (const r of plan) assert.equal(r.action, 'skip')
  })

  it('does not skip a long exhibition plus a same-title 2h reception the next day (flags both)', async () => {
    const plan = (await load())(EXHIBITION_PLUS_RECEPTION)
    for (const r of plan) assert.deepEqual(r, { action: 'flag', reason: 'overlapping-occurrences' })
  })

  it('does not skip a Fri–Sun festival listed once per day with a shared end (flags all)', async () => {
    const plan = (await load())(FESTIVAL_PER_DAY)
    for (const r of plan) assert.deepEqual(r, { action: 'flag', reason: 'overlapping-occurrences' })
    // Two-day variant: 48h + 24h spans are exactly 1 day apart, still not a ghost.
    const twoDay = [
      { ...FESTIVAL_PER_DAY[1], utc_start_date: '2026-08-15 22:00:00', utc_end_date: '2026-08-17 22:00:00' },
      { ...FESTIVAL_PER_DAY[2], utc_start_date: '2026-08-16 22:00:00', utc_end_date: '2026-08-17 22:00:00' },
    ]
    for (const r of (await load())(twoDay)) assert.equal(r.action, 'flag')
  })

  it('still skips a ghost series when one member has no end date', async () => {
    const input = GHOST_SPRING_SERIES.map((ev, i) => (i === 2 ? { ...ev, utc_end_date: undefined } : ev))
    const plan = (await load())(input)
    for (const r of plan) assert.deepEqual(r, { action: 'skip', reason: 'recurring-exhibition' })
  })

  it('does not call a pair of equal long spans a ghost when they never overlap', async () => {
    const far = { ...GHOST_SPRING_SERIES[0], utc_start_date: '2026-09-04 16:00:00', utc_end_date: '2026-10-31 16:00:00' }
    const plan = (await load())([GHOST_SPRING_SERIES[0], far])
    assert.deepEqual(plan.map(r => r.reason), ['long-span', 'long-span'])
  })

  it('flags every member of an overlap chain via the running max end (10–15, 11–12, 12–13)', async () => {
    const plan = (await load())(OVERLAP_CHAIN)
    for (const r of plan) assert.deepEqual(r, { action: 'flag', reason: 'overlapping-occurrences' })
  })

  it('skips the ghost group regardless of input order and keeps unrelated events', async () => {
    const input = [GHOST_SPRING_SERIES[3], NO_YEAR_TITLE, GHOST_SPRING_SERIES[0], GHOST_SPRING_SERIES[2], GHOST_SPRING_SERIES[1]]
    const plan = (await load())(input)
    assert.deepEqual(plan.map(r => r.action), ['skip', 'keep', 'skip', 'skip', 'skip'])
  })

  it('keeps a genuine weekly same-title 2-hour class', async () => {
    const plan = (await load())(WEEKLY_CLASS_SERIES)
    for (const r of plan) assert.deepEqual(r, { action: 'keep', reason: null })
  })

  it('keeps a true duplicate plus a real occurrence a week later (no ghost)', async () => {
    const plan = (await load())(DUPLICATE_PLUS_WEEKLY)
    for (const r of plan) assert.deepEqual(r, { action: 'keep', reason: null })
  })

  it('flags (not skips) same-day overlapping sessions shorter than 24h', async () => {
    const plan = (await load())(SAME_DAY_OVERLAP)
    for (const r of plan) assert.deepEqual(r, { action: 'flag', reason: 'overlapping-occurrences' })
  })

  it('never groups untitled events', async () => {
    const untitled = GHOST_SPRING_SERIES.map((ev, i) => ({ ...ev, title: i ? null : '  ' }))
    const plan = (await load())(untitled)
    for (const r of plan) assert.deepEqual(r, { action: 'flag', reason: 'long-span' }) // span rule only, no skip
  })

  it('flags a single 6-week unique exhibition as long-span', async () => {
    assert.deepEqual(await one(SIX_WEEK_EXHIBITION), { action: 'flag', reason: 'long-span' })
  })

  it('flags only the long member of a non-overlapping same-title group', async () => {
    const plan = (await load())([SIX_WEEK_EXHIBITION, { ...SIX_WEEK_EXHIBITION, id: 7399,
      start_date: '2026-07-01 11:00:00', utc_start_date: '2026-07-01 15:00:00', utc_end_date: '2026-07-01 21:00:00' }])
    assert.deepEqual(plan.map(r => r.reason), ['long-span', null])
  })

  it('honours a custom maxSpanDays', async () => {
    const assess = await load()
    assert.equal(assess([SIX_WEEK_EXHIBITION], { maxSpanDays: 60 })[0].action, 'keep')
  })

  it('flags a past year in the title ("2025 Juried Show" in 2026)', async () => {
    assert.deepEqual(await one(PAST_YEAR_TITLE), { action: 'flag', reason: 'past-year-in-title' })
  })

  it('ignores season ranges ("2026-27", "2026–2027", "2026/27") in a 2027 occurrence', async () => {
    assert.equal((await one(SEASON_RANGE_TITLE)).action, 'keep')
    assert.equal((await one({ ...SEASON_RANGE_TITLE, title: '2026–2027 Season Opener' })).action, 'keep')
    assert.equal((await one({ ...SEASON_RANGE_TITLE, title: '2026/27 Season Opener' })).action, 'keep')
  })

  it('ignores spaced season ranges and founding years in a 2026 occurrence', async () => {
    for (const title of ['2025 - 26 Season Finale', '2025 – 2026 Members Show', '2025 — 2026 Members Show', 'Gallery Since 1998', 'Est. 1985 Anniversary']) {
      assert.equal((await one({ ...CURRENT_YEAR_TITLE, title })).action, 'keep', title)
    }
    assert.equal((await one({ ...CURRENT_YEAR_TITLE, title: '2025 Show - Encore' })).reason, 'past-year-in-title')
  })

  it('keeps a title whose year matches the start year ("Art 2026" in 2026)', async () => {
    assert.equal((await one(CURRENT_YEAR_TITLE)).action, 'keep')
  })

  it('keeps a title with no year', async () => {
    assert.deepEqual(await one(NO_YEAR_TITLE), { action: 'keep', reason: null })
  })

  it('uses the Eastern start year, not UTC, at the year boundary', async () => {
    assert.equal((await one(EASTERN_YEAR_BOUNDARY)).action, 'keep')
  })

  it('treats a missing utc_end_date as span 0 (keep)', async () => {
    assert.equal((await one(MISSING_END_DATE)).action, 'keep')
  })

  it('returns an empty plan for an empty array', async () => {
    assert.deepEqual((await load())([]), [])
  })
})

// ════════════════════════════════════════════════════════════════════════════
// processEvents wiring — fake supabase client, no network
// ════════════════════════════════════════════════════════════════════════════

describe('processEvents: occurrence plan wiring', () => {
  /** Minimal chainable fake: records writes; events upsert returns an id. */
  function makeFakeClient() {
    const writes = []
    const from = (table) => {
      const st = { table, op: 'select', cols: null, payload: null }
      const finish = async () => {
        if (st.op !== 'select') writes.push({ ...st })
        if (table === 'events' && st.op === 'upsert') return { data: { id: `ev-${st.payload.source_id}` }, error: null }
        if (table === 'events' && st.cols === 'image_width') return { data: null, error: { message: 'fake: no image columns' } }
        return { data: null, error: null }
      }
      const chain = {
        select(cols) { st.cols = cols; return chain },
        insert(p) { st.op = 'insert'; st.payload = p; return chain },
        upsert(p) { st.op = 'upsert'; st.payload = p; return chain },
        update(p) { st.op = 'update'; st.payload = p; return chain },
        delete() { st.op = 'delete'; return chain },
        maybeSingle: finish,
        single: finish,
        then(onFulfilled, onRejected) { return finish().then(onFulfilled, onRejected) },
      }
      for (const f of ['eq', 'neq', 'in', 'is', 'ilike', 'gt', 'gte', 'lt', 'lte', 'not', 'or', 'order', 'limit', 'range']) {
        chain[f] = () => chain
      }
      return chain
    }
    return { client: { from, rpc: async () => ({ data: null, error: null }) }, writes }
  }

  // Dates relative to now: upsertEventSafe rejects implausibly old start_at.
  const day = (n) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10)
  const ev = (id, title, d0, h0, d1, h1) => ({
    id, title, start_date: `${day(d0)} 12:00:00`,
    utc_start_date: `${day(d0)} ${h0}`, utc_end_date: `${day(d1)} ${h1}`,
    url: `https://www.summitartspace.org/event/e-${id}/`, categories: [], tags: [], description: '<p>Event</p>',
  })

  it('skips ghost rows before any write and sets needs_review only on flagged rows', async (t) => {
    const { processEvents } = await import('../scrape-summit-artspace.js')
    const { __setClientForTests } = await import('../lib/supabase-admin.js')
    t.mock.method(globalThis, 'fetch', async () => { throw new Error('unit test attempted network access') })
    for (const level of ['log', 'warn', 'error']) t.mock.method(console, level, () => {})

    const fake = makeFakeClient()
    __setClientForTests(fake.client)
    try {
      const raw = [
        ev(1, 'Ghost Show', 5, '16:00:00', 62, '16:00:00'),
        ev(2, 'Ghost Show', 6, '16:00:00', 63, '16:00:00'),
        ev(3, 'Kids Camp', 10, '14:00:00', 10, '19:00:00'),
        ev(4, 'Kids Camp', 10, '17:00:00', 10, '20:00:00'),
        ev(5, 'Gallery Talk', 12, '22:00:00', 12, '23:00:00'),
      ]
      const result = await processEvents(raw, 'venue-1', 'org-1')
      assert.deepEqual(result, { inserted: 3, skipped: 2 })

      const upserts = fake.writes.filter(w => w.table === 'events' && w.op === 'upsert')
      assert.deepEqual(upserts.map(w => w.payload.source_id), ['3', '4', '5'])
      assert.deepEqual(upserts.map(w => w.payload.needs_review === true), [true, true, false])
      for (const w of upserts) assert.equal(w.payload.featured, false)
    } finally {
      __setClientForTests(null)
    }
  })
})
