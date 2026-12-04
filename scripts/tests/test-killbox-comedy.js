/**
 * test-killbox-comedy.js
 *
 * Tests for the KillBox Comedy Club scraper's zero-event reporting guard.
 *
 * Run:
 *   node --test scripts/tests/test-killbox-comedy.js
 */

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

process.env.VITE_SUPABASE_URL = process.env.VITE_SUPABASE_URL || 'https://dummy.supabase.co'
process.env.SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || 'dummy-key'

// main() is guarded, so importing the real module is safe.
const {
  emptyListingOutcome,
  parseEventsListResponse,
  apiShowToShowtime,
  buildSourceId,
  fetchListingViaApi,
} = await import('../scrape-killbox-comedy.js')

// ════════════════════════════════════════════════════════════════════════════
// Zero-event reporting guard
// ════════════════════════════════════════════════════════════════════════════
//
// The hydrate wait swallowed its timeout and logUpsertResult defaults to
// status='success', so a night where Seat Engine never hydrated looked like a
// healthy night. KillBox lists ~35 shows nightly; zero is a broken scrape.
describe('KillBox: emptyListingOutcome', () => {
  it('reports a hydrate timeout distinctly', () => {
    const out = emptyListingOutcome({ slugsFound: 0, detailFailures: 0, hydrateTimedOut: true })
    assert.equal(out.status, 'error')
    assert.equal(
      out.errorMessage,
      'Listing hydrated no /events/<slug> links (hydrate wait timed out after 30s)'
    )
    assert.match(out.errorMessage, /timed out/)
  })

  it('reports a loaded page with no slug anchors', () => {
    const out = emptyListingOutcome({ slugsFound: 0, detailFailures: 0, hydrateTimedOut: false })
    assert.equal(out.status, 'error')
    assert.equal(
      out.errorMessage,
      'Listing hydrated no /events/<slug> links (page loaded, 0 slug anchors)'
    )
    assert.doesNotMatch(out.errorMessage, /timed out/)
  })

  it('reports slugs found but every detail page failing', () => {
    const out = emptyListingOutcome({ slugsFound: 36, detailFailures: 36, hydrateTimedOut: false })
    assert.equal(out.status, 'error')
    assert.equal(out.errorMessage, '36 slugs found but all 36 detail pages failed to fetch')
  })

  it('produces three distinct messages for the three failure stages', () => {
    const msgs = new Set([
      emptyListingOutcome({ slugsFound: 0, hydrateTimedOut: true }).errorMessage,
      emptyListingOutcome({ slugsFound: 0, hydrateTimedOut: false }).errorMessage,
      emptyListingOutcome({ slugsFound: 5, detailFailures: 5 }).errorMessage,
    ])
    assert.equal(msgs.size, 3)
  })

  it('treats an empty listing as a clean zero-event run when allowEmptyFeed is set', () => {
    const out = emptyListingOutcome({ allowEmptyFeed: true, slugsFound: 0 })
    assert.equal(out.status, 'success')
    assert.equal(out.errorMessage, null)
    assert.match(out.reason, /expected for this source/)
  })

  it('only opts in on an explicit true — never on a truthy accident', () => {
    for (const v of [undefined, null, false, 0, '', 'yes', 1]) {
      assert.equal(
        emptyListingOutcome({ allowEmptyFeed: v }).status, 'error',
        `value: ${JSON.stringify(v)}`
      )
    }
  })

  it('is safe with no argument or NaN counts — no NaN/undefined leaks', () => {
    const cases = [
      undefined,
      {},
      { slugsFound: NaN, detailFailures: NaN },
      { slugsFound: 3, detailFailures: NaN },
      { slugsFound: 3 },
    ]
    for (const cfg of cases) {
      const out = emptyListingOutcome(cfg)
      assert.equal(out.status, 'error')
      assert.doesNotMatch(out.errorMessage, /NaN|undefined/, JSON.stringify(cfg))
      assert.ok(out.reason.length > 0)
    }
  })
})

// ════════════════════════════════════════════════════════════════════════════
// Seat Engine API listing (2026-12-04: DOM hydrate timed out → 0 events)
// ════════════════════════════════════════════════════════════════════════════

const FIXTURE = {
  data: {
    eventsList: {
      events: [
        { uuid: 'a', name: 'Justin Whitehead', page: { path: '/events/justin-whitehead' },
          shows: [
            { start_date_time: '2026-12-06T01:00:00', cancelled_at: null, status: 'UPCOMING', sold_out: false },
            { start_date_time: '2026-12-06T03:30:00', cancelled_at: '2026-12-01T12:00:00', status: 'UPCOMING', sold_out: false },
          ] },
        { uuid: 'b', name: 'Open Mic', page: { path: '/events/open-mic-night-w/angelo' },
          shows: [{ start_date_time: '2026-12-10T00:30:00', cancelled_at: null, status: 'UPCOMING', sold_out: false }] },
        { uuid: 'c', name: 'Old Show', page: { path: '/events/old-show' },
          shows: [{ start_date_time: '2026-11-12T00:30:00', cancelled_at: null, status: 'PAST', sold_out: false }] },
        { uuid: 'd', name: 'Mike Conley', page: { path: '/events/mike-conley' },
          shows: [
            { start_date_time: '2026-12-13T00:00:00', cancelled_at: null, status: 'UPCOMING', sold_out: true },
            { start_date_time: null, cancelled_at: null, status: 'UPCOMING', sold_out: false },
          ] },
      ],
    },
  },
}

describe('KillBox: parseEventsListResponse', () => {
  it('keeps single-segment slugs with upcoming shows only', () => {
    const { slugs, showtimesBySlug, droppedShows } = parseEventsListResponse(FIXTURE)
    assert.deepEqual(slugs, ['justin-whitehead', 'mike-conley'])
    assert.equal(showtimesBySlug['justin-whitehead'].length, 1, 'cancelled show dropped')
    assert.equal(showtimesBySlug['mike-conley'].length, 1, 'untimed show dropped, sold-out kept')
    assert.equal(showtimesBySlug['old-show'], undefined, 'PAST show dropped')
    assert.equal(showtimesBySlug['open-mic-night-w'], undefined, 'nested path dropped')
    assert.equal(droppedShows, 3)
  })

  it('handles empty, malformed and errors-only payloads', () => {
    for (const json of [null, {}, { data: null }, { data: { eventsList: { events: [] } } },
      { errors: [{ message: 'boom' }] }]) {
      const out = parseEventsListResponse(json)
      assert.deepEqual(out.slugs, [])
      assert.deepEqual(out.showtimesBySlug, {})
    }
  })
})

describe('KillBox: API UTC → Eastern showtime / source_id', () => {
  it('converts naive UTC to the Eastern wall clock and the legacy key shape', () => {
    const st = apiShowToShowtime('2026-12-06T01:00:00')
    assert.deepEqual(st, { year: 2026, month: 'Dec', day: 5, hour: 8, minute: 0, meridiem: 'PM' })
    // 12-hour HH is the existing key format (detail page "8:00 PM" → -0800).
    assert.equal(buildSourceId('justin-whitehead', st, '2026-12-06T01:00:00.000Z'),
      'justin-whitehead-20261205-0800')
  })

  it('uses the right offset across the DST boundary', () => {
    // 2027-03-14 02:00 ET is spring-forward. EST before, EDT after.
    assert.deepEqual(apiShowToShowtime('2027-03-14T06:30:00'),
      { year: 2027, month: 'Mar', day: 14, hour: 1, minute: 30, meridiem: 'AM' })
    assert.deepEqual(apiShowToShowtime('2027-03-15T00:00:00'),
      { year: 2027, month: 'Mar', day: 14, hour: 8, minute: 0, meridiem: 'PM' })
    // Midnight/noon map to 12, not 0.
    assert.equal(apiShowToShowtime('2026-12-06T05:00:00').hour, 12)
    assert.equal(apiShowToShowtime('2026-12-06T05:00:00').meridiem, 'AM')
  })

  it('never invents a time', () => {
    for (const v of [null, undefined, '', 'not a date', '2026-12-06']) {
      assert.equal(apiShowToShowtime(v), null, `value: ${JSON.stringify(v)}`)
    }
  })
})

describe('KillBox: emptyListingOutcome with API context', () => {
  it('includes the API error and listing source in the message', () => {
    const out = emptyListingOutcome({
      slugsFound: 0, hydrateTimedOut: true, apiError: 'Seat Engine API HTTP 503', listingSource: 'dom',
    })
    assert.equal(out.status, 'error')
    assert.match(out.errorMessage, /timed out/)
    assert.match(out.errorMessage, /\[listing: dom\]/)
    assert.match(out.errorMessage, /\[api: Seat Engine API HTTP 503\]/)
  })
})

describe('KillBox: fetchListingViaApi', () => {
  const noSleep = async () => {}
  const fakeRes = (status, body) => ({
    ok: status >= 200 && status < 300, status,
    json: async () => body, text: async () => JSON.stringify(body), clone() { return this },
  })

  it('POSTs the EventsList query without storefront token or cart id', async () => {
    let seen
    const json = await fetchListingViaApi({
      sleep: noSleep,
      fetchImpl: async (url, init) => { seen = { url, init }; return fakeRes(200, FIXTURE) },
    })
    assert.equal(json, FIXTURE)
    assert.equal(seen.url, 'https://services.seatengine.com/api/v3/public')
    assert.equal(seen.init.method, 'POST')
    const body = JSON.parse(seen.init.body)
    assert.match(body.query, /eventsList/)
    assert.equal(body.variables.venueUuid, '177514d4-26b2-4714-8312-ad2b55e329e1')
    assert.match(body.variables.startDate, /^\d{4}-\d{2}-\d{2}$/)
    assert.doesNotMatch(seen.init.body, /storefront_token|cart_id/)
  })

  it('throws on a non-ok response', async () => {
    await assert.rejects(
      fetchListingViaApi({ sleep: noSleep, fetchImpl: async () => fakeRes(403, {}) }),
      /HTTP 403/,
    )
  })

  it('throws on GraphQL errors in a 200 response', async () => {
    await assert.rejects(
      fetchListingViaApi({ sleep: noSleep, fetchImpl: async () => fakeRes(200, { errors: [{ message: 'bad field' }] }) }),
      /GraphQL error: bad field/,
    )
  })
})
