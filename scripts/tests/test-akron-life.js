/**
 * test-akron-life.js
 *
 * Unit tests for the Akron Life scraper (Evvnt Discovery API) — covering:
 *   • isInAkronArea  — Akron-area geo gate
 *   • isBackfilledFromDirectScraper — cross-source dedupe guard
 *   • mapCategory    — EVVNT_CATEGORY_MAP lookup + inferCategory fallback
 *   • buildTags      — tag list construction
 *   • parseEvvntPrices — ticket price extraction
 *
 * Run:
 *   node --test scripts/tests/test-akron-life.js
 */

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

process.env.VITE_SUPABASE_URL         = process.env.VITE_SUPABASE_URL         || 'https://dummy.supabase.co'
process.env.SUPABASE_SERVICE_ROLE_KEY  = process.env.SUPABASE_SERVICE_ROLE_KEY  || 'dummy-key'

// ── Re-implement scraper logic for testability ────────────────────────────

// Real import — since the 2026-07-14 strict Summit mandate the geo gate is
// the scraper's exported classifyAkronArea (shared classifySummitLocation):
// 'in' publishes, 'out' drops, 'unknown' routes to the review queue.
import { preloadSummitCountyBoundary } from '../lib/summit-county.js'
const { classifyAkronArea } = await import('../scrape-akron-life.js')

// Boolean shim so the polygon/blocklist assertions below read naturally:
// only a confident 'in' passes. 'unknown' is asserted separately.
const isInAkronArea = (venue) => classifyAkronArea(venue) === 'in'

// Tests reference the polygon — make sure it's loaded before the suite runs.
await preloadSummitCountyBoundary()

const SOURCES_WE_SCRAPE_DIRECTLY = new Set(['ticketmaster', 'eventbrite'])

function isBackfilledFromDirectScraper(rawEventSources) {
  if (!Array.isArray(rawEventSources)) return false
  for (const s of rawEventSources) {
    if (SOURCES_WE_SCRAPE_DIRECTLY.has(String(s).toLowerCase())) return true
  }
  return false
}

const EVVNT_CATEGORY_MAP = {
  'music':               'music',
  'performing arts':     'art',
  'visual arts':         'art',
  'film':                'art',
  'food / drink':        'food',
  'food and drink':      'food',
  'food':                'food',
  'sports':              'fitness',
  'sports / fitness':    'fitness',
  'health':              'fitness',
  'health / wellbeing':  'fitness',
  'education':           'education',
  'classes':             'education',
  'classes / workshops': 'education',
  'lifestyle':           'community',
  'community':           'community',
  'festivals':           'community',
  'charity':             'community',
  'family':              'community',
  'exhibitions':         'art',
  'pets / animals':      'nature',
  'nature':              'nature',
  'outdoor':             'nature',
}

// Minimal stub of inferCategory — covers the text-based patterns used by
// mapCategory's fallback path. Not exhaustive; only tests routes exercised
// by the scraper's community-fallback and basic keyword matching.
function inferCategory(title = '', description = '') {
  const text = `${title} ${description}`.toLowerCase()
  if (/\b(concert|symphony|orchestra|recital|live music|live band|open mic|karaoke)\b/.test(text)) return 'music'
  if (/\b(gallery|exhibit|theatre|theater|drama|poetry|film|movie)\b/.test(text)) return 'art'
  if (/\b(food|drink|dining|restaurant|tasting|brunch|dinner)\b/.test(text)) return 'food'
  if (/\b(run|race|5k|marathon|yoga|fitness|workout|gym|trail)\b/.test(text)) return 'fitness'
  if (/\b(class|workshop|seminar|lecture|course|training)\b/.test(text)) return 'education'
  if (/\b(nature|hike|park|trail|garden|bird|wildlife)\b/.test(text)) return 'nature'
  return 'other'
}

function mapCategory(evvntCategoryName, title, description) {
  const mapped = EVVNT_CATEGORY_MAP[(evvntCategoryName || '').toLowerCase().trim()]
  if (mapped) return mapped
  const inferred = inferCategory(title, description)
  return inferred === 'other' ? 'community' : inferred
}

function buildTags(category, evvntCategoryName) {
  const tags = ['akron-life', 'akron']
  if (category !== 'community') tags.push(category)
  if (evvntCategoryName) {
    const slug = evvntCategoryName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
    if (slug && !tags.includes(slug)) tags.push(slug)
  }
  return tags
}

function parseEvvntPrices(prices) {
  if (!prices || typeof prices !== 'object') return { price_min: 0, price_max: null }
  const nums = Object.values(prices)
    .map(v => {
      if (typeof v === 'number') return v
      if (typeof v === 'string') return parseFloat(v)
      if (v && typeof v === 'object') return parseFloat(v.amount ?? v.value ?? v.price)
      return NaN
    })
    .filter(n => !isNaN(n) && n >= 0)
  if (nums.length === 0) return { price_min: 0, price_max: null }
  const min = Math.min(...nums)
  const max = Math.max(...nums)
  return { price_min: min, price_max: max > min ? max : null }
}

// ── isInAkronArea (polygon-primary, town-fallback) ────────────────────────

describe('Akron Life — isInAkronArea (polygon path)', () => {
  it('returns true for downtown Akron coords', () => {
    assert.equal(isInAkronArea({ latitude: 41.0814, longitude: -81.5190 }), true)
  })

  it('returns true for Cuyahoga Falls coords (Summit County)', () => {
    assert.equal(isInAkronArea({ latitude: 41.1334, longitude: -81.4846 }), true)
  })

  it('returns true for Hale Farm (Bath Township, Summit County)', () => {
    assert.equal(isInAkronArea({ latitude: 41.2017, longitude: -81.6486 }), true)
  })

  it('returns true for Blossom Music Center (Cuyahoga Falls)', () => {
    assert.equal(isInAkronArea({ latitude: 41.1858, longitude: -81.5544 }), true)
  })

  it('returns false for Strongsville coords (the original leak)', () => {
    assert.equal(isInAkronArea({ latitude: 41.3141, longitude: -81.8194 }), false)
  })

  it('returns false for Cleveland downtown coords', () => {
    assert.equal(isInAkronArea({ latitude: 41.4993, longitude: -81.6944 }), false)
  })

  it('returns false for Kent (Portage County) coords', () => {
    assert.equal(isInAkronArea({ latitude: 41.1537, longitude: -81.3576 }), false)
  })

  it('returns false for Brecksville (Cuyahoga County) coords', () => {
    assert.equal(isInAkronArea({ latitude: 41.3187, longitude: -81.6263 }), false)
  })

  it('accepts numeric-string coordinates (Evvnt sometimes stringifies)', () => {
    assert.equal(isInAkronArea({ latitude: '41.0814', longitude: '-81.5190' }), true)
  })
})

describe('Akron Life — isInAkronArea (town fallback when no coords)', () => {
  it('returns true for an Akron venue with no coords', () => {
    assert.equal(isInAkronArea({ town: 'Akron' }), true)
  })

  it('returns false for Strongsville without coords (town blocklist)', () => {
    assert.equal(isInAkronArea({ town: 'Strongsville' }), false)
  })

  it('returns false for other blocklist towns without coords', () => {
    for (const town of ['Cleveland', 'Kent', 'Aurora', 'Wadsworth', 'Canton', 'Brecksville', 'Solon', 'Massillon']) {
      assert.equal(isInAkronArea({ town }), false, `Expected ${town} to be blocked`)
    }
  })

  it('returns false for Youngstown-metro towns (2026-07 Scrappers leak)', () => {
    for (const town of ['Niles', 'Warren', 'Youngstown', 'Boardman']) {
      assert.equal(isInAkronArea({ town }), false, `Expected ${town} to be blocked`)
    }
  })

  it('is case-insensitive on the town field', () => {
    assert.equal(isInAkronArea({ town: 'STRONGSVILLE' }), false)
    assert.equal(isInAkronArea({ town: '  strongsville  ' }), false)
  })

  it("classifies missing/unrecognized geo as 'unknown' — review queue, not published (strict mandate)", () => {
    // Replaces the old permissive default that published unknowns — the
    // path the Mahoning Valley Scrappers games leaked through.
    assert.equal(classifyAkronArea({ town: '' }), 'unknown')
    assert.equal(classifyAkronArea({ town: null }), 'unknown')
    assert.equal(classifyAkronArea({}), 'unknown')
    assert.equal(classifyAkronArea({ town: 'Some Hamlet Nobody Heard Of' }), 'unknown')
    assert.equal(isInAkronArea({ town: '' }), false)   // never publishes as-is
  })

  it("classifies Summit townships with a 'Township' suffix as in-county", () => {
    assert.equal(classifyAkronArea({ town: 'Coventry Township' }), 'in')
    assert.equal(classifyAkronArea({ town: 'Bath Township' }), 'in')
  })

  it("returns 'out' when venue is null or undefined (nothing to anchor)", () => {
    assert.equal(classifyAkronArea(null), 'out')
    assert.equal(classifyAkronArea(undefined), 'out')
    assert.equal(isInAkronArea(null), false)
  })
})

// ── findCoveringScraper (real import — venue/host/organiser suppression) ──

describe('Akron Life — findCoveringScraper', async () => {
  const { findCoveringScraper } = await import('../scrape-akron-life.js')

  it('suppresses a Bandsintown-linked event by its Civic VENUE (the Afi Scruggs case)', () => {
    // No akroncivic.com link, no "akron civic" organiser — only the venue gives it away.
    const ev = {
      title: 'Afi Scruggs',
      organiser_name: '',
      original_links: { ticket: 'https://www.bandsintown.com/t/1038984074' },
      venue: { name: 'Akron Civic Theatre' },
    }
    assert.equal(findCoveringScraper(ev), 'akron_civic')
  })

  it('suppresses a PNC Plaza event by venue', () => {
    assert.equal(findCoveringScraper({ title: 'X', venue: { name: 'PNC Plaza at The Civic' }, original_links: {} }), 'akron_civic')
  })

  it('suppresses a Bandsintown-linked Cascade Locks event by its venue (Mustill Store / Cascade Locks Park)', () => {
    // Free Lunch Friday reaches Evvnt via Bandsintown — no cascadelocks.org link,
    // performer as organiser — so only the venue name gives it away.
    assert.equal(findCoveringScraper({
      title: 'Josee McGee: Free Lunch Friday | Cascade Locks Park Association',
      organiser_name: 'Josee McGee',
      original_links: { ticket: 'https://www.bandsintown.com/t/108703458' },
      venue: { name: 'Mustill Store Museum & Trailhead' },
    }), 'cascade_locks')
    assert.equal(findCoveringScraper({ title: 'Mr. Jeff', venue: { name: 'Cascade Locks Park Association' }, original_links: {} }), 'cascade_locks')
  })

  it('still matches by link host', () => {
    assert.equal(findCoveringScraper({ title: 'X', original_links: { w: 'https://akronlibrary.org/e/1' }, venue: { name: 'Somewhere' } }), 'akron_library')
  })

  it('returns null for an event we do not scrape directly', () => {
    assert.equal(findCoveringScraper({ title: 'X', original_links: { w: 'https://example.com' }, venue: { name: 'Some Bar' } }), null)
  })
})

// ── Title-level drop guards (real import) ─────────────────────────────────

describe('Akron Life — isNonEventTitle (parking-pass inventory)', async () => {
  const { isNonEventTitle } = await import('../scrape-akron-life.js')

  it('drops trailing "Parking" titles (the Tim McGraw Parking leak)', () => {
    assert.equal(isNonEventTitle('Tim McGraw Parking'), true)
  })

  it('drops "Parking Pass" / "Parking Passes" variants', () => {
    assert.equal(isNonEventTitle('Blossom Music Center Parking Pass'), true)
    assert.equal(isNonEventTitle('Premier Parking Passes'), true)
  })

  it('keeps events that merely mention parking mid-title', () => {
    assert.equal(isNonEventTitle('Parking Lot Party at the Stadium'), false)
    assert.equal(isNonEventTitle('Free Parking: A One-Act Play'), false)
  })

  it('handles null/empty titles without throwing', () => {
    assert.equal(isNonEventTitle(null), false)
    assert.equal(isNonEventTitle(''), false)
  })
})

describe('Akron Life — isOutOfAreaTitle (7 17 Credit Union name collision)', async () => {
  const { isOutOfAreaTitle } = await import('../scrape-akron-life.js')

  it('drops Scrappers home games regardless of venue-name collision', () => {
    // Both ballparks carry "7 17 Credit Union" naming since 2026, so the
    // venue name can't distinguish Canal Park (Akron) from Eastwood (Niles).
    assert.equal(isOutOfAreaTitle('Aberdeen IronBirds at Mahoning Valley Scrappers'), true)
    assert.equal(isOutOfAreaTitle('State College Spikes at Mahoning Valley Scrappers'), true)
  })

  it('keeps RubberDucks and unrelated events', () => {
    assert.equal(isOutOfAreaTitle('RubberDucks vs. Altoona Curve'), false)
    assert.equal(isOutOfAreaTitle(null), false)
  })
})

describe('Akron Life — isAkronZipsHomeGameTitle (dedicated Zips scraper owns home games)', async () => {
  const { isAkronZipsHomeGameTitle } = await import('../scrape-akron-life.js')

  it('drops both Evvnt/AXS home-game shapes (away-first "at Akron Zips <Sport>", home-first "Akron Zips <Sport> vs.")', () => {
    assert.equal(isAkronZipsHomeGameTitle('Bowling Green Falcons at Akron Zips Mens Basketball'), true)
    assert.equal(isAkronZipsHomeGameTitle('Duquesne Dukes at Akron Zips Womens Basketball'), true)
    assert.equal(isAkronZipsHomeGameTitle('Michigan Wolverines at Akron Zips Mens Soccer'), true)
    assert.equal(isAkronZipsHomeGameTitle('Akron Zips Womens Basketball vs. Cleveland State Vikings Womens Basketball'), true)
    assert.equal(isAkronZipsHomeGameTitle("Akron Zips Men's Basketball vs Bowling Green - Future Zips Day"), true)
    assert.equal(isAkronZipsHomeGameTitle('Akron Zips Womens Basketball vs. Duquesne Dukes Womens Basketball'), true)
  })

  it('keeps non-game Zips events, away games and unrelated titles', () => {
    assert.equal(isAkronZipsHomeGameTitle('Tailgate at Akron Zips Stadium'), false)
    assert.equal(isAkronZipsHomeGameTitle('Watch Party at Akron Zips Club'), false)
    assert.equal(isAkronZipsHomeGameTitle('Lunch at Akron Zips Club'), false)
    assert.equal(isAkronZipsHomeGameTitle('Akron Zips Alumni Tailgate'), false)
    assert.equal(isAkronZipsHomeGameTitle('Akron Zips at Kent State Basketball'), false)
    assert.equal(isAkronZipsHomeGameTitle('NCAA Mens Soccer Tournament Second Round (TBD at Akron)'), false)
    assert.equal(isAkronZipsHomeGameTitle('Zips Night at the RubberDucks'), false)
    assert.equal(isAkronZipsHomeGameTitle('Concert at Akron Civic'), false)
    assert.equal(isAkronZipsHomeGameTitle(null), false)
  })

  it('keeps watch parties, tailgates, 5Ks, neutral-site games and other whole-title mismatches', () => {
    assert.equal(isAkronZipsHomeGameTitle('Akron Zips Football vs. Toledo Watch Party at Lock 3'), false)
    assert.equal(isAkronZipsHomeGameTitle('Akron Zips Basketball vs. Kent State (Watch Party)'), false)
    assert.equal(isAkronZipsHomeGameTitle('Akron Zips Mens Basketball vs. Kent State Viewing Party'), false)
    assert.equal(isAkronZipsHomeGameTitle('Watch Party at Akron Zips Football Game'), false)
    assert.equal(isAkronZipsHomeGameTitle('Tailgate at Akron Zips Football'), false)
    assert.equal(isAkronZipsHomeGameTitle('Pregame Tailgate at Akron Zips Football vs. Toledo'), false)
    assert.equal(isAkronZipsHomeGameTitle('Celebrate at Akron Zips Basketball Hall of Fame'), false)
    assert.equal(isAkronZipsHomeGameTitle('Akron Zips Football vs. Cancer 5K'), false)
    assert.equal(isAkronZipsHomeGameTitle('Akron Zips Football vs. Kent State at Cleveland Browns Stadium'), false)
    // The guard runs on the full title, so a promo suffix cannot smuggle one in.
    assert.equal(isAkronZipsHomeGameTitle('Akron Zips Football vs. Toledo - Watch Party'), false)
  })
})

// ── isBackfilledFromDirectScraper ─────────────────────────────────────────

describe('Akron Life — isBackfilledFromDirectScraper', () => {
  it('returns true when sources contains "ticketmaster"', () => {
    assert.equal(isBackfilledFromDirectScraper(['ticketmaster']), true)
  })

  it('returns true when sources contains "eventbrite"', () => {
    assert.equal(isBackfilledFromDirectScraper(['eventbrite']), true)
  })

  it('returns true for mixed case source names', () => {
    assert.equal(isBackfilledFromDirectScraper(['Ticketmaster']), true)
    assert.equal(isBackfilledFromDirectScraper(['EVENTBRITE']), true)
  })

  it('returns true when one of multiple sources is a direct scraper', () => {
    assert.equal(isBackfilledFromDirectScraper(['evvnt', 'ticketmaster', 'facebook']), true)
  })

  it('returns false when sources only contains non-direct-scraper platforms', () => {
    assert.equal(isBackfilledFromDirectScraper(['evvnt']), false)
    assert.equal(isBackfilledFromDirectScraper(['bandsintown', 'facebook']), false)
  })

  it('returns false for an empty array', () => {
    assert.equal(isBackfilledFromDirectScraper([]), false)
  })

  it('returns false when sources is null', () => {
    assert.equal(isBackfilledFromDirectScraper(null), false)
  })

  it('returns false when sources is undefined', () => {
    assert.equal(isBackfilledFromDirectScraper(undefined), false)
  })

  it('returns false when sources is not an array (e.g. a string)', () => {
    assert.equal(isBackfilledFromDirectScraper('ticketmaster'), false)
  })

  it('returns false when sources is an empty object', () => {
    assert.equal(isBackfilledFromDirectScraper({}), false)
  })
})

// ── mapCategory — EVVNT_CATEGORY_MAP ─────────────────────────────────────

describe('Akron Life — mapCategory (EVVNT_CATEGORY_MAP lookups)', () => {
  it('maps "Music" to music', () => {
    assert.equal(mapCategory('Music', '', ''), 'music')
  })

  it('maps "Performing Arts" to art', () => {
    assert.equal(mapCategory('Performing Arts', '', ''), 'art')
  })

  it('maps "Visual Arts" to art', () => {
    assert.equal(mapCategory('Visual Arts', '', ''), 'art')
  })

  it('maps "Film" to art', () => {
    assert.equal(mapCategory('Film', '', ''), 'art')
  })

  it('maps "Exhibitions" to art', () => {
    assert.equal(mapCategory('Exhibitions', '', ''), 'art')
  })

  it('maps "Food / Drink" to food', () => {
    assert.equal(mapCategory('Food / Drink', '', ''), 'food')
  })

  it('maps "Food and Drink" to food', () => {
    assert.equal(mapCategory('Food and Drink', '', ''), 'food')
  })

  it('maps "Food" to food', () => {
    assert.equal(mapCategory('Food', '', ''), 'food')
  })

  it('maps "Sports" to fitness', () => {
    assert.equal(mapCategory('Sports', '', ''), 'fitness')
  })

  it('maps "Sports / Fitness" to fitness', () => {
    assert.equal(mapCategory('Sports / Fitness', '', ''), 'fitness')
  })

  it('maps "Health" to fitness', () => {
    assert.equal(mapCategory('Health', '', ''), 'fitness')
  })

  it('maps "Health / Wellbeing" to fitness', () => {
    assert.equal(mapCategory('Health / Wellbeing', '', ''), 'fitness')
  })

  it('maps "Education" to education', () => {
    assert.equal(mapCategory('Education', '', ''), 'education')
  })

  it('maps "Classes" to education', () => {
    assert.equal(mapCategory('Classes', '', ''), 'education')
  })

  it('maps "Classes / Workshops" to education', () => {
    assert.equal(mapCategory('Classes / Workshops', '', ''), 'education')
  })

  it('maps "Lifestyle" to community', () => {
    assert.equal(mapCategory('Lifestyle', '', ''), 'community')
  })

  it('maps "Community" to community', () => {
    assert.equal(mapCategory('Community', '', ''), 'community')
  })

  it('maps "Festivals" to community', () => {
    assert.equal(mapCategory('Festivals', '', ''), 'community')
  })

  it('maps "Charity" to community', () => {
    assert.equal(mapCategory('Charity', '', ''), 'community')
  })

  it('maps "Family" to community', () => {
    assert.equal(mapCategory('Family', '', ''), 'community')
  })

  it('maps "Pets / Animals" to nature', () => {
    assert.equal(mapCategory('Pets / Animals', '', ''), 'nature')
  })

  it('maps "Nature" to nature', () => {
    assert.equal(mapCategory('Nature', '', ''), 'nature')
  })

  it('maps "Outdoor" to nature', () => {
    assert.equal(mapCategory('Outdoor', '', ''), 'nature')
  })

  it('is case-insensitive for the Evvnt category name', () => {
    assert.equal(mapCategory('MUSIC', '', ''), 'music')
    assert.equal(mapCategory('performing arts', '', ''), 'art')
    assert.equal(mapCategory('FOOD / DRINK', '', ''), 'food')
  })

  it('trims whitespace from the Evvnt category name', () => {
    assert.equal(mapCategory('  Music  ', '', ''), 'music')
  })
})

// ── mapCategory — inferCategory fallback ──────────────────────────────────

describe('Akron Life — mapCategory (inferCategory fallback)', () => {
  it('falls back to music via title keywords when category is unknown', () => {
    assert.equal(mapCategory('Unknown Genre', 'Live Music Night at The Rialto', ''), 'music')
  })

  it('falls back to art via title keywords when category is unknown', () => {
    assert.equal(mapCategory('', 'Community Theater Showcase', ''), 'art')
  })

  it('falls back to food via title keywords when category is unknown', () => {
    assert.equal(mapCategory('', 'Wine Tasting Dinner', ''), 'food')
  })

  it('falls back to fitness via title keywords when category is unknown', () => {
    assert.equal(mapCategory('', 'Annual 5K Race', ''), 'fitness')
  })

  it('falls back to education via title keywords when category is unknown', () => {
    assert.equal(mapCategory('', 'Homeownership Workshop', ''), 'education')
  })

  it('returns community when both category and text inference yield nothing', () => {
    // "other" from inferCategory should become "community"
    assert.equal(mapCategory('', 'Planning Session for Next Quarter', ''), 'community')
  })

  it('returns community for null/empty category name with unclassifiable title', () => {
    assert.equal(mapCategory(null, 'TBD', ''), 'community')
    assert.equal(mapCategory('', '', ''), 'community')
  })

  it('prefers EVVNT_CATEGORY_MAP over inferCategory', () => {
    // "Music" maps via the lookup; even if title had no keywords, result is 'music'
    assert.equal(mapCategory('Music', 'Neighborhood Planning Session', ''), 'music')
  })

  it('uses description as fallback for inferCategory when title is generic', () => {
    assert.equal(mapCategory('', 'Friday Night Event', 'Join us for an open mic concert.'), 'music')
  })
})

// ── buildTags ─────────────────────────────────────────────────────────────

describe('Akron Life — buildTags', () => {
  it('always includes akron-life and akron base tags', () => {
    const tags = buildTags('community', null)
    assert.ok(tags.includes('akron-life'))
    assert.ok(tags.includes('akron'))
  })

  it('does not add community category as a tag (community is implicit)', () => {
    const tags = buildTags('community', 'Festivals')
    assert.ok(!tags.includes('community'))
  })

  it('adds non-community category as a tag', () => {
    assert.ok(buildTags('music', null).includes('music'))
    assert.ok(buildTags('art', null).includes('art'))
    assert.ok(buildTags('food', null).includes('food'))
    assert.ok(buildTags('fitness', null).includes('fitness'))
    assert.ok(buildTags('education', null).includes('education'))
    assert.ok(buildTags('nature', null).includes('nature'))
  })

  it('slugifies the Evvnt category name and appends it', () => {
    const tags = buildTags('food', 'Food / Drink')
    assert.ok(tags.includes('food-drink'))
  })

  it('slugifies "Sports / Fitness" correctly', () => {
    const tags = buildTags('fitness', 'Sports / Fitness')
    assert.ok(tags.includes('sports-fitness'))
  })

  it('slugifies "Classes / Workshops" correctly', () => {
    const tags = buildTags('education', 'Classes / Workshops')
    assert.ok(tags.includes('classes-workshops'))
  })

  it('does not duplicate a tag already present from category', () => {
    // category='music' and evvntCategoryName='Music' → slug='music' already present
    const tags = buildTags('music', 'Music')
    const count = tags.filter(t => t === 'music').length
    assert.equal(count, 1)
  })

  it('handles null evvntCategoryName gracefully', () => {
    assert.doesNotThrow(() => buildTags('music', null))
  })

  it('handles empty evvntCategoryName gracefully', () => {
    const tags = buildTags('music', '')
    assert.ok(tags.includes('music'))
    assert.equal(tags.length, 3) // akron-life, akron, music
  })

  it('produces exactly 2 tags for community with no Evvnt category', () => {
    const tags = buildTags('community', null)
    assert.equal(tags.length, 2)
  })

  it('produces no duplicate tags in any scenario', () => {
    const scenarios = [
      ['community', 'Festivals'],
      ['music', 'Music'],
      ['art', 'Performing Arts'],
      ['fitness', 'Sports / Fitness'],
      ['education', 'Classes / Workshops'],
      ['nature', 'Outdoor'],
      ['community', null],
    ]
    for (const [cat, evvnt] of scenarios) {
      const tags = buildTags(cat, evvnt)
      assert.equal(tags.length, new Set(tags).size, `Duplicates for (${cat}, ${evvnt})`)
    }
  })
})

// ── parseEvvntPrices ──────────────────────────────────────────────────────

describe('Akron Life — parseEvvntPrices (null/empty)', () => {
  it('returns { price_min: 0, price_max: null } for null input', () => {
    assert.deepEqual(parseEvvntPrices(null), { price_min: 0, price_max: null })
  })

  it('returns { price_min: 0, price_max: null } for undefined', () => {
    assert.deepEqual(parseEvvntPrices(undefined), { price_min: 0, price_max: null })
  })

  it('returns { price_min: 0, price_max: null } for an empty object', () => {
    assert.deepEqual(parseEvvntPrices({}), { price_min: 0, price_max: null })
  })

  it('returns { price_min: 0, price_max: null } for a non-object primitive', () => {
    assert.deepEqual(parseEvvntPrices(42), { price_min: 0, price_max: null })
    assert.deepEqual(parseEvvntPrices('free'), { price_min: 0, price_max: null })
  })
})

describe('Akron Life — parseEvvntPrices (object values)', () => {
  it('parses { amount, currency_code } objects', () => {
    const result = parseEvvntPrices({
      General: { amount: '12.50', currency_code: 'USD' },
      VIP:     { amount: '25.00', currency_code: 'USD' },
    })
    assert.equal(result.price_min, 12.5)
    assert.equal(result.price_max, 25)
  })

  it('parses bare numeric values', () => {
    const result = parseEvvntPrices({ General: 10, Premium: 20 })
    assert.equal(result.price_min, 10)
    assert.equal(result.price_max, 20)
  })

  it('parses bare string numeric values', () => {
    const result = parseEvvntPrices({ A: '5', B: '15' })
    assert.equal(result.price_min, 5)
    assert.equal(result.price_max, 15)
  })

  it('returns price_max: null when all tiers have the same price', () => {
    const result = parseEvvntPrices({
      Early: { amount: '10.00', currency_code: 'USD' },
      Late:  { amount: '10.00', currency_code: 'USD' },
    })
    assert.equal(result.price_min, 10)
    assert.equal(result.price_max, null)
  })

  it('returns price_max: null for a single-tier event', () => {
    const result = parseEvvntPrices({ General: { amount: '15.00', currency_code: 'USD' } })
    assert.equal(result.price_min, 15)
    assert.equal(result.price_max, null)
  })

  it('handles free events (amount: "0.00")', () => {
    const result = parseEvvntPrices({ Free: { amount: '0.00', currency_code: 'USD' } })
    assert.equal(result.price_min, 0)
    assert.equal(result.price_max, null)
  })

  it('handles a mix of free and paid tiers', () => {
    const result = parseEvvntPrices({ Free: 0, Paid: 20 })
    assert.equal(result.price_min, 0)
    assert.equal(result.price_max, 20)
  })

  it('ignores NaN values (unparseable entries)', () => {
    const result = parseEvvntPrices({ A: 'TBD', B: { amount: '18.00', currency_code: 'USD' } })
    assert.equal(result.price_min, 18)
    assert.equal(result.price_max, null)
  })

  it('returns { price_min: 0, price_max: null } when all values are unparseable', () => {
    assert.deepEqual(parseEvvntPrices({ A: 'TBD', B: null, C: {} }), { price_min: 0, price_max: null })
  })

  it('ignores negative values', () => {
    const result = parseEvvntPrices({ A: -5, B: 10 })
    assert.equal(result.price_min, 10)
    assert.equal(result.price_max, null)
  })

  it('handles the value.value fallback field', () => {
    const result = parseEvvntPrices({ Tier: { value: '8.00' } })
    assert.equal(result.price_min, 8)
  })

  it('handles the value.price fallback field', () => {
    const result = parseEvvntPrices({ Tier: { price: '22.00' } })
    assert.equal(result.price_min, 22)
  })
})

describe('Akron Life — collapseDuplicateListings (one show, two Evvnt ids)', async () => {
  const { collapseDuplicateListings } = await import('../scrape-akron-life.js')
  const civic = { name: 'Akron Civic Theatre', town: 'Akron' }
  const goodyear = { name: 'Goodyear Theater', town: 'Akron' }
  const IMG = [{ original: { url: 'https://img.example/lewis.jpg', width: 1200, height: 800 } }]
  const mk = (id, extra = {}) => ({
    source_id: id, objectID: id,
    title: 'Lewis Black: Goodbye Yeller Brick Road',
    start_time: '2026-10-03T20:00:00-04:00',
    venue: civic,
    original_links: { Ticketmaster: 'https://www.ticketmaster.com/x' },
    ...extra,
  })

  it('(a) two ids, same title/start/venue → 1 row, lowest id kept, image backfilled from loser', () => {
    const hi = mk(42888594, { images: IMG, description: 'Lewis is back.' })
    const lo = mk(1220023,  { images: [], description: '' })
    const { rows, dropped, droppedIds } = collapseDuplicateListings([hi, lo])
    assert.equal(rows.length, 1)
    assert.equal(dropped, 1)
    assert.deepEqual(droppedIds, ['42888594'])
    assert.equal(rows[0].source_id, 1220023)
    assert.equal(rows[0].images, IMG)
    assert.equal(rows[0].description, 'Lewis is back.')
    // Inputs are never mutated
    assert.deepEqual(lo.images, [])
    assert.equal(lo.description, '')
  })

  it('(a2) winner keeps its own image/description when it has them', () => {
    const lo = mk(1, { images: IMG, description: 'keep me' })
    const hi = mk(2, { images: [{ original: { url: 'https://img.example/other.jpg' } }], description: 'not me' })
    const { rows } = collapseDuplicateListings([hi, lo])
    assert.equal(rows[0].images, IMG)
    assert.equal(rows[0].description, 'keep me')
  })

  it('(b) 7:30 vs 9:30 sibling sessions with the same title → 2 rows', () => {
    const early = mk(10, { start_time: '2026-10-03T19:30:00-04:00' })
    const late  = mk(11, { start_time: '2026-10-03T21:30:00-04:00' })
    const { rows, dropped } = collapseDuplicateListings([early, late])
    assert.equal(rows.length, 2)
    assert.equal(dropped, 0)
  })

  it('(c) same title/start at a different venue → 2 rows', () => {
    const a = mk(10, { venue: civic })
    const b = mk(11, { venue: goodyear })
    const { rows, dropped } = collapseDuplicateListings([a, b])
    assert.equal(rows.length, 2)
    assert.equal(dropped, 0)
  })

  it('(d) case/punctuation title variants collapse', () => {
    const a = mk(300, { title: 'O.A.R. - Live!' })
    const b = mk(200, { title: 'OAR Live' })
    const c = mk(100, { title: '  oar,  live ' })
    const { rows, dropped } = collapseDuplicateListings([a, b, c])
    assert.equal(rows.length, 1)
    assert.equal(dropped, 2)
    assert.equal(rows[0].source_id, 100)
  })

  it('leaves singletons untouched and preserves order', () => {
    const a = mk(5, { title: 'Alpha' }), b = mk(6, { title: 'Beta' })
    const { rows, dropped } = collapseDuplicateListings([a, b])
    assert.equal(dropped, 0)
    assert.equal(rows[0], a)
    assert.equal(rows[1], b)
  })

  it('(e) geo-unknown winner takes the venue of a geo-resolved loser and clears the flag', () => {
    const resolved = { ...civic, latitude: 41.08, longitude: -81.52 }
    const lo = mk(1, { venue: civic, _geoUnknown: true })
    const hi = mk(2, { venue: resolved })
    const { rows, dropped } = collapseDuplicateListings([hi, lo])
    assert.equal(dropped, 1)
    assert.equal(rows[0].source_id, 1)
    assert.equal(rows[0].venue, resolved)
    assert.equal('_geoUnknown' in rows[0], false)
    // Input winner is not mutated
    assert.equal(lo._geoUnknown, true)
    assert.equal(lo.venue, civic)
  })

  it('(f) rows with an unparseable start_time bypass grouping and are never collapsed', () => {
    const a = mk(1, { start_time: 'not a date' })
    const b = mk(2, { start_time: 'not a date' })
    const c = mk(3)
    const { rows, dropped } = collapseDuplicateListings([a, c, b])
    assert.equal(dropped, 0)
    assert.deepEqual(rows, [a, c, b])
  })

  // ── Related-title grouping (same start + venue, no time tolerance) ──────
  const stBernard  = { name: 'St Bernard Catholic Church', town: 'Akron' }
  const northfield = { name: 'Northfield Park Racino - Center Stage', town: 'Northfield' }
  const at = (hhmm) => `2026-12-12T${hhmm}:00-05:00`

  const positives = [
    {
      name: 'P1 shared show name (CATHEDRALS) → lowest id wins',
      rows: [
        mk(108909782, { title: 'Matt Maher: CATHEDRALS: Adventide Edition', venue: stBernard, start_time: at('19:00') }),
        mk(108906328, { title: 'Sarah Kroger: CATHEDRALS: Adventide Edition', venue: stBernard, start_time: at('19:00') }),
      ],
      winner: 108906328, droppedIds: ['108909782'],
    },
    {
      name: 'P2 delimited prefix ("Lady A" vs "Lady A: This Winter\'s Night Tour")',
      rows: [
        mk(108502894, { title: "Lady A: This Winter's Night Tour", venue: northfield, start_time: at('19:00') }),
        mk(108495620, { title: 'Lady A', venue: northfield, start_time: at('19:00') }),
      ],
      winner: 108495620, droppedIds: ['108502894'],
    },
    {
      name: 'P3 "w/" support billing; winner absorbs loser description',
      rows: [
        mk(42681646,  { title: 'The Shootouts', description: '', summary: '' }),
        mk(108241425, { title: 'The Shootouts w/ Rye Valley', description: 'Honky-tonk night.' }),
      ],
      winner: 42681646, droppedIds: ['108241425'],
      check: (row) => assert.equal(row.description, 'Honky-tonk night.'),
    },
    {
      name: 'P4 transitive grouping ("X", "X: Tour", "x") → one row',
      rows: [
        mk(30, { title: 'Xavier Rudd: Tour' }),
        mk(20, { title: 'Xavier Rudd' }),
        mk(10, { title: 'xavier rudd' }),
      ],
      winner: 10, droppedIds: ['20', '30'],
    },
  ]
  for (const t of positives) {
    it(t.name, () => {
      const { rows, dropped, droppedIds } = collapseDuplicateListings(t.rows)
      assert.equal(rows.length, 1)
      assert.equal(dropped, t.droppedIds.length)
      assert.deepEqual([...droppedIds].sort(), [...t.droppedIds].sort())
      assert.equal(rows[0].source_id, t.winner)
      if (t.check) t.check(rows[0])
    })
  }

  const negatives = [
    { name: 'N1 same title, 19:00 vs 21:30', rows: [
      mk(1, { start_time: at('19:00') }), mk(2, { start_time: at('21:30') })] },
    { name: 'N2 "Lady A" 19:00 vs "Lady A: ..." 19:30 (no time tolerance)', rows: [
      mk(1, { title: 'Lady A', venue: northfield, start_time: at('19:00') }),
      mk(2, { title: "Lady A: This Winter's Night Tour", venue: northfield, start_time: at('19:30') })] },
    { name: 'N3a R1 pair at different venues', rows: [
      mk(1, { title: 'Lady A', venue: civic }),
      mk(2, { title: "Lady A: This Winter's Night Tour", venue: goodyear })] },
    { name: 'N3b R2 pair at different venues', rows: [
      mk(1, { title: 'Sarah Kroger: CATHEDRALS: Adventide Edition', venue: civic }),
      mk(2, { title: 'Matt Maher: CATHEDRALS: Adventide Edition', venue: stBernard })] },
    { name: 'N4 "Holiday Matinee" 13:00 vs 13:30', rows: [
      mk(1, { title: 'Holiday Matinee', start_time: at('13:00') }),
      mk(2, { title: 'Holiday Matinee', start_time: at('13:30') })] },
    { name: 'N5a unrelated classes in the same slot', rows: [
      mk(1, { title: 'Audition Technique I' }), mk(2, { title: 'Broadway Babes' })] },
    { name: 'N5b "Audition Technique I" vs "II" (no delimiter)', rows: [
      mk(1, { title: 'Audition Technique I' }), mk(2, { title: 'Audition Technique II' })] },
    { name: 'N6 different titles with identical descriptions', rows: [
      mk(1, { title: 'Full Day Friday', description: 'Camp day.' }),
      mk(2, { title: 'Half Day Morning Friday', description: 'Camp day.' })] },
    { name: 'N7a equal heads, different tails (em dash)', rows: [
      mk(1, { title: 'Job Readiness — Ace Your Interview' }),
      mk(2, { title: 'Job Readiness — Find Unadvertised Jobs' })] },
    { name: 'N7b equal heads, different tails (colon)', rows: [
      mk(1, { title: 'Intro to Acting: Improv' }),
      mk(2, { title: 'Intro to Acting: Once Upon a Time' })] },
    { name: 'N8 shared tail too short for R2 ("Animal Kingdom")', rows: [
      mk(1, { title: 'Kids Take The Stage: Animal Kingdom' }),
      mk(2, { title: 'Teens Take The Stage: Animal Kingdom' })] },
    { name: 'N9 unrelated bands, one empty description', rows: [
      mk(1, { title: 'Needle//Fear', description: '' }),
      mk(2, { title: 'PISS ANT', description: 'Punk night.' })] },
    { name: 'N10 short head under 4 chars ("Sap" vs "Sap: Erasure Tour")', rows: [
      mk(1, { title: 'Sap' }), mk(2, { title: 'Sap: Erasure Tour' })] },
    ...[
      ['Ages 5-7: Super Ninja Warrior Class', 'Ages 8-12: Super Ninja Warrior Class'],
      ['Session 1 - Super Ninja Warrior Training', 'Session 2 - Super Ninja Warrior Training'],
      ['Room A: Preschool Story Time Fun', 'Room B: Preschool Story Time Fun'],
      ['Kids: Holiday Craft Workshop Morning', 'Teens: Holiday Craft Workshop Morning'],
      ['Live Music - Open Mic Night', 'Trivia - Open Mic Night'],
      ['Breakfast with Santa', 'Breakfast'],
      ['Yoga with Goats', 'Yoga'],
      ['Beginners: Pottery Wheel Throwing Basics', 'Experienced: Pottery Wheel Throwing Basics'],
      ['Morning Yoga: Gentle Flow Stretch Hour', 'Evening Yoga: Gentle Flow Stretch Hour'],
      ['Saturday Sessions: Watercolor Landscape Painting', 'Sunday Sessions: Watercolor Landscape Painting'],
      ['Weekend Classes: Watercolor Landscape Painting', 'Weekday Classes: Watercolor Landscape Painting'],
    ].map(([x, y]) => ({ name: `N11 "${x}" vs "${y}"`, rows: [mk(1, { title: x }), mk(2, { title: y })] })),
  ]
  for (const t of negatives) {
    it(t.name, () => {
      const { rows, dropped, droppedIds } = collapseDuplicateListings(t.rows)
      assert.equal(rows.length, 2)
      assert.equal(dropped, 0)
      assert.deepEqual(droppedIds, [])
      assert.equal(rows[0], t.rows[0])
      assert.equal(rows[1], t.rows[1])
    })
  }

  // Ambiguous umbrella: a bare title related to two mutually unrelated
  // siblings merges with neither, whatever its id or the feed order.
  const umbrellas = [
    ['Job Readiness', 'Job Readiness — Ace Your Interview', 'Job Readiness — Find Unadvertised Jobs'],
    ['Intro to Acting', 'Intro to Acting: Improv', 'Intro to Acting: Once Upon a Time'],
  ]
  const permutations = (xs) => xs.length <= 1 ? [xs]
    : xs.flatMap((x, i) => permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [x, ...p]))
  for (const [u, s1, s2] of umbrellas) {
    for (const [label, ids] of [['lowest', [1, 5, 7]], ['middle', [6, 5, 7]], ['highest', [9, 5, 7]]]) {
      it(`N12 umbrella "${u}" with the ${label} id → all 3 survive in every feed order`, () => {
        const base = [mk(ids[0], { title: u }), mk(ids[1], { title: s1 }), mk(ids[2], { title: s2 })]
        for (const input of permutations(base)) {
          const { rows, dropped } = collapseDuplicateListings(input)
          assert.equal(dropped, 0)
          assert.deepEqual(rows, input)
        }
      })
    }
  }

  it('N13 mixed chain: "Lady A" stays apart; the two "… with Special Guest" titles merge', () => {
    const input = [
      mk(5, { title: 'Lady A' }),
      mk(7, { title: 'Lady A with Special Guest: Tour Name Here Now' }),
      mk(9, { title: 'Opener with Special Guest: Tour Name Here Now' }),
    ]
    for (const perm of permutations(input)) {
      const { rows, droppedIds } = collapseDuplicateListings(perm)
      assert.deepEqual(rows.map((r) => r.source_id).sort(), [5, 7])
      assert.deepEqual(droppedIds, ['9'])
    }
  })

  it('P5 collapse result is feed-order independent ("X", "X: Tour", "x")', () => {
    const input = [mk(30, { title: 'Xavier Rudd: Tour' }), mk(20, { title: 'Xavier Rudd' }), mk(10, { title: 'xavier rudd' })]
    for (const perm of permutations(input)) {
      const { rows, droppedIds } = collapseDuplicateListings(perm)
      assert.deepEqual(rows.map((r) => r.source_id), [10])
      assert.deepEqual([...droppedIds].sort(), ['20', '30'])
    }
  })

  it('emits a group at its first-seen member position, passthroughs keep theirs', () => {
    const a = mk(9, { title: 'Lady A: Tour' })
    const b = mk(50, { title: 'Unrelated Show' })
    const c = mk(3, { start_time: 'not a date' })
    const d = mk(4, { title: 'Lady A' })
    const { rows } = collapseDuplicateListings([a, b, c, d])
    assert.deepEqual(rows.map((r) => r.source_id), [4, 50, 3])
  })
})

describe('Akron Life — listingTitlesRelated', async () => {
  const { listingTitlesRelated } = await import('../scrape-akron-life.js')
  const cases = [
    ['O.A.R. - Live!', 'oar live', true],
    ['Feeling 22', 'Feeling 22 - A Tribute to Taylor Swift', true],
    ['The Shootouts w/ Rye Valley', 'The Shootouts', true],
    ['Big Band with Jane Doe', 'Big Band', false],
    ['Breakfast with Santa', 'Breakfast', false],
    ['Headliner ft. Opener', 'Headliner', true],
    ['Headliner ft Opener', 'Headliner', false],
    ['Ages 5-7: Super Ninja Warrior Class', 'Ages 8-12: Super Ninja Warrior Class', false],
    ['Sarah Kroger: CATHEDRALS: Adventide Edition', 'Matt Maher: CATHEDRALS: Adventide Edition', true],
    ['Lewis Black', 'Lewis Black Live', false],
    ['Sap', 'Sap: Erasure Tour', false],
    ['Intro to Acting: Improv', 'Intro to Acting: Once Upon a Time', false],
    ['Kids Take The Stage: Animal Kingdom', 'Teens Take The Stage: Animal Kingdom', false],
    ['', '', false],
    [null, 'Lady A', false],
  ]
  for (const [a, b, want] of cases) {
    it(`${JSON.stringify(a)} ~ ${JSON.stringify(b)} → ${want}`, () => {
      assert.equal(listingTitlesRelated(a, b), want)
      assert.equal(listingTitlesRelated(b, a), want)
    })
  }
})
