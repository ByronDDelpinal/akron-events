/**test-ticketmaster.js*/
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

process.env.VITE_SUPABASE_URL = 'https://dummy.supabase.co'
process.env.SUPABASE_SERVICE_ROLE_KEY = 'dummy-key'

import { F1, F2, F3, F4 } from './fixtures/ticketmaster-events.js'

function parsePrice(priceRanges = []) {
  if (!priceRanges.length) return { min: null, max: null }
  const prices = priceRanges.map(p => p.min).filter(p => p != null)
  const min = prices.length ? Math.min(...prices) : null
  const maxes = priceRanges.map(p => p.max).filter(p => p != null)
  const max = maxes.length ? Math.max(...maxes) : null
  return { min, max }
}

function parseCategory(classifications = []) {
  const segments = classifications.map(c => (c.segment?.name ?? '').toLowerCase())
  if (segments.some(s => s.includes('music'))) return 'music'
  if (segments.some(s => s.includes('sport'))) return 'sports'
  if (segments.some(s => s.includes('art'))) return 'art'
  return 'other'
}

describe('Ticketmaster: Price Parsing', () => {
  it('extracts price range', () => {
    const p = parsePrice(F1.prices)
    assert.equal(p.min, F1.expMin)
    assert.equal(p.max, F1.expMax)
  })

  it('handles empty prices', () => {
    const p = parsePrice(F2.prices)
    assert.equal(p.min, F2.expMin)
    assert.equal(p.max, F2.expMax)
  })
})

describe('Ticketmaster: Category Parsing', () => {
  it('maps music classifications', () => {
    assert.equal(parseCategory(F3.classifications), F3.expCat)
  })

  it('maps sports classifications', () => {
    assert.equal(parseCategory(F4.classifications), F4.expCat)
  })
})

// ── Summit County locality gate (The Isaacs fix 2026-07-08) ────────────────
// The 25-mile radius search reaches Hartville (Stark), Canton (Stark), and
// Rootstown (Portage); 28 of 140 upcoming rows were out-of-county. These
// tests import the REAL module (env dummied) and use REAL venue coords from
// the audit.

describe('isSummitVenue locality gate', async () => {
  process.env.TICKETMASTER_API_KEY = process.env.TICKETMASTER_API_KEY || 'dummy-key'
  const { isSummitVenue, classifySummitVenue } = await import('../fetch-ticketmaster.js')
  const { preloadSummitCountyBoundary } = await import('../lib/summit-county.js')
  await preloadSummitCountyBoundary()

  it('rejects Hartville Kitchen (Stark County) despite being inside the radius', () => {
    assert.equal(isSummitVenue({ city: { name: 'Hartville' }, location: { latitude: '40.972228', longitude: '-81.360164' } }), false)
  })
  it('accepts Akron Civic Theatre coords', () => {
    assert.equal(isSummitVenue({ city: { name: 'Akron' }, location: { latitude: '41.0805', longitude: '-81.5214' } }), true)
  })
  it('coordinates beat the city label (coords win even when city text is odd)', () => {
    // MGM Northfield Park sits in Summit even if TM labels the city oddly
    assert.equal(isSummitVenue({ city: { name: 'Northfield' }, location: { latitude: '41.3084', longitude: '-81.5266' } }), true)
  })
  it('coord-less venues fall back to the city allowlist', () => {
    assert.equal(isSummitVenue({ city: { name: 'Canton' } }), false)
    assert.equal(isSummitVenue({ city: { name: 'Cuyahoga Falls' } }), true)
  })
  it("classifies venues with neither coords nor city as 'unknown' → review queue (strict mandate 2026-07-14)", () => {
    // Replaces the old default-in behavior: unknown geo never publishes
    // directly; processEvents ingests it as pending_review instead.
    assert.equal(classifySummitVenue({}), 'unknown')
    assert.equal(isSummitVenue({}), false)
  })
  it('known non-Summit cities classify out; blocklisted Youngstown metro included', () => {
    assert.equal(classifySummitVenue({ city: { name: 'Niles' } }), 'out')
    assert.equal(classifySummitVenue({ city: { name: 'Canton' } }), 'out')
  })
})

// ── TBA-time handling (resolveTmTimes, 2026-11-22) ─────────────────────────
// TM sends a filler dateTime even when timeTBA / noSpecificTime is set or
// localTime is absent; those rows must land at noon ET, flagged inferred.

describe('resolveTmTimes', async () => {
  const { resolveTmTimes } = await import('../fetch-ticketmaster.js')
  const NOON_JAN = '2027-01-30T17:00:00.000Z'
  const filler = { localDate: '2027-01-30', dateTime: '2027-01-30T05:00:00Z' }

  it('passes a real dateTime + localTime through untouched', () => {
    const r = resolveTmTimes({ start: { localDate: '2027-01-30', localTime: '19:30:00', dateTime: '2027-01-31T00:30:00Z' } })
    assert.deepEqual(r, { start_at: '2027-01-31T00:30:00Z', end_at: null, time_inferred: false })
  })
  it('timeTBA ignores the filler dateTime → noon ET, inferred', () => {
    const r = resolveTmTimes({ start: { ...filler, localTime: '00:00:00', timeTBA: true } })
    assert.equal(new Date(r.start_at).toISOString(), NOON_JAN)
    assert.equal(r.time_inferred, true)
  })
  it('noSpecificTime → noon ET, inferred', () => {
    const r = resolveTmTimes({ start: { ...filler, localTime: '00:00:00', noSpecificTime: true } })
    assert.equal(new Date(r.start_at).toISOString(), NOON_JAN)
    assert.equal(r.time_inferred, true)
  })
  it('missing localTime → noon ET, inferred', () => {
    const r = resolveTmTimes({ start: { ...filler } })
    assert.equal(new Date(r.start_at).toISOString(), NOON_JAN)
    assert.equal(r.time_inferred, true)
  })
  it('noon ET in July is 16:00Z (EDT)', () => {
    const r = resolveTmTimes({ start: { localDate: '2027-07-15', timeTBA: true } })
    assert.equal(new Date(r.start_at).toISOString(), '2027-07-15T16:00:00.000Z')
  })
  it('localTime without dateTime is converted from Eastern', () => {
    const r = resolveTmTimes({ start: { localDate: '2027-07-15', localTime: '19:00:00' } })
    assert.equal(new Date(r.start_at).toISOString(), '2027-07-15T23:00:00.000Z')
    assert.equal(r.time_inferred, false)
  })
  it('dateTBA → null start (row skipped)', () => {
    assert.equal(resolveTmTimes({ start: { ...filler, dateTBA: true } }).start_at, null)
  })
  it('missing dates → null start', () => {
    assert.equal(resolveTmTimes(undefined).start_at, null)
    assert.equal(resolveTmTimes({}).start_at, null)
    assert.equal(resolveTmTimes({ start: {} }).start_at, null)
  })
  it('end_at is always null', () => {
    for (const d of [undefined, { start: filler }, { start: { ...filler, localTime: '19:00:00' } }]) {
      assert.equal(resolveTmTimes(d).end_at, null)
    }
  })
})
