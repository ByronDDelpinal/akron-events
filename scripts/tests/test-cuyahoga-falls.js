/**
 * test-cuyahoga-falls.js
 *
 * Unit tests for the City of Cuyahoga Falls scraper's pure parsers:
 *   • parseYearDays / filterDaysToWindow / parseDayView — the date authority.
 *     The year view (/calendar-field_cal_date/year/YYYY) indexes which days have
 *     events; the day view (/calendar-field_cal_date/day/YYYYMMDD) supplies the
 *     events for one date. The month grid they replaced is retired: it rendered
 *     EVERY event one day early, self-consistently, so nothing inside it could
 *     detect the error. There is deliberately no parseGrid test here because
 *     there is deliberately no parseGrid.
 *   • horizonWindow / yearsForWindow — the eastern-anchored ingestion window and
 *     the year-boundary case (a ~90-day horizon crosses Dec 31 each autumn).
 *   • planRetirement — which published rows a run may retire, and the five ways
 *     a run disqualifies itself from retiring anything.
 *   • parseTimeFromText — extracts the START time from prose, taking the start
 *     of a range (not the end) and inheriting the meridiem, while refusing to
 *     read a clock time out of a date ("August 4-25, 2026 - 9:00 AM").
 *
 * The HTML fixtures are verbatim captures of the live pages (2026-08-16):
 * city-of-cf-year-2026.html plus five day views, one of which has no events.
 * No test performs any network I/O.
 *
 * Run:
 *   node --test scripts/tests/test-cuyahoga-falls.js
 */

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

process.env.VITE_SUPABASE_URL         = process.env.VITE_SUPABASE_URL         || 'https://dummy.supabase.co'
process.env.SUPABASE_SERVICE_ROLE_KEY  = process.env.SUPABASE_SERVICE_ROLE_KEY  || 'dummy-key'

import * as cfModule from '../scrape-city-of-cuyahoga-falls.js'
import {
  parseTimeFromText,
  parseTimeFromTextDetailed,
  buildDescription,
  undisclosedDefaultTime,
  TIME_NOTE,
  parseYearDays,
  filterDaysToWindow,
  parseDayView,
  occurrencesForDay,
  horizonWindow,
  yearsForWindow,
  planRetirement,
  planReinstatement,
  runHealthNote,
  isRetryableFetchError,
  RETIREMENT_STAMP_BY,
  hasStatusOverride,
  fullRetirementAllowed,
  dayViewUrl,
  yearViewUrl,
  extractBodyText,
  detailFromHtml,
  HORIZON_DAYS,
  RETIREMENT_MIN_RESOLVED,
  RETIREMENT_MAX_FRACTION,
  RETIREMENT_OVERRIDE_ENV,
  RETIREMENT_QUERY_LIMIT,
} from '../scrape-city-of-cuyahoga-falls.js'
// The real strip helper, so the double-strip regression below runs against the
// shipped implementation rather than a stand-in.
import { stripHtml } from '../lib/normalize.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const fixture = (name) => readFileSync(join(__dirname, 'fixtures', name), 'utf8')

const YEAR_2026 = fixture('city-of-cf-year-2026.html')
const DAY_0817  = fixture('city-of-cf-day-20260817.html')        // Monday  — Riverfront Cruise In
const DAY_0818  = fixture('city-of-cf-day-20260818.html')        // Tuesday — Ward 6 Meeting
const DAY_0831  = fixture('city-of-cf-day-20260831.html')        // Monday  — Riverfront Cruise In
const DAY_1008  = fixture('city-of-cf-day-20261008.html')        // three events, one entity-encoded
const DAY_EMPTY = fixture('city-of-cf-day-20260816-empty.html')  // the date the grid claimed

// Weekday of a "YYYY-MM-DD", computed at noon UTC so no timezone can shift it.
const weekdayOf = (d) =>
  ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][new Date(`${d}T12:00:00Z`).getUTCDay()]

describe('date authority — the month grid is gone', () => {
  it('exports no grid parser, month URL builder, or MONTHS_AHEAD', () => {
    // The grid was uniformly one day early and self-consistent about it, so no
    // amount of parsing could have salvaged it. If any of these come back, the
    // wrong-by-one-day source is back with them.
    assert.equal(cfModule.parseGrid,   undefined)
    assert.equal(cfModule.monthUrls,   undefined)
    assert.equal(cfModule.MONTHS_AHEAD, undefined)
  })

  it('day view and year view agree that nothing happens on the date the grid claimed', () => {
    // The incident in one assertion: the grid put Riverfront Cruise In on Sun
    // 2026-08-16. The year view does not list 08-16 at all, and the 08-16 day
    // view is empty; 08-17 (Monday) is where the event actually is.
    const days = parseYearDays(YEAR_2026)
    assert.ok(!days.includes('2026-08-16'), 'year view must not list the grid’s date')
    assert.deepEqual(parseDayView(DAY_EMPTY), [])
    assert.ok(parseDayView(DAY_0817).some(e => e.slug === 'riverfront-cruise'))
  })
})

describe('parseYearDays (year view → the set of days that have events)', () => {
  const days = parseYearDays(YEAR_2026)

  it('returns sorted, unique "YYYY-MM-DD" days', () => {
    assert.ok(days.length > 100, `expected a full year of event days, got ${days.length}`)
    assert.deepEqual(days, [...new Set(days)].sort())
    for (const d of days) assert.match(d, /^\d{4}-\d{2}-\d{2}$/)
  })

  it('dedupes the adjacent mini-month spillover cells', () => {
    // 2026-08-31 is rendered in both the August and the September mini-grid.
    assert.equal((YEAR_2026.match(/calendar-field_cal_date\/day\/20260831/g) || []).length, 2)
    assert.equal(days.filter(d => d === '2026-08-31').length, 1)
  })

  it('only lists days the city marked has-events', () => {
    // 2026-08-19 is a has-no-events cell: a bare day number, no link.
    assert.ok(!days.includes('2026-08-19'))
    assert.ok(days.includes('2026-08-17'))
  })

  it('returns [] for empty/garbage input instead of throwing', () => {
    assert.deepEqual(parseYearDays(''), [])
    assert.deepEqual(parseYearDays(null), [])
    assert.deepEqual(parseYearDays('<html><body>no calendar here</body></html>'), [])
  })
})

describe('filterDaysToWindow (horizon boundary)', () => {
  const days = parseYearDays(YEAR_2026)

  it('keeps exactly the event days inside the run window', () => {
    const inWindow = filterDaysToWindow(days, { start: '2026-08-16', end: '2026-10-31' })
    assert.equal(inWindow.length, 31)
    assert.equal(inWindow[0], '2026-08-17')
    assert.equal(inWindow.at(-1), '2026-10-28')
  })

  it('is inclusive at both ends', () => {
    const single = filterDaysToWindow(days, { start: '2026-08-17', end: '2026-08-17' })
    assert.deepEqual(single, ['2026-08-17'])
    // One day tighter on either side and the boundary day drops out.
    assert.ok(!filterDaysToWindow(days, { start: '2026-08-18', end: '2026-10-31' }).includes('2026-08-17'))
    assert.ok(!filterDaysToWindow(days, { start: '2026-08-16', end: '2026-10-27' }).includes('2026-10-28'))
  })

  it('drops days before the window even though the year view lists them', () => {
    const inWindow = filterDaysToWindow(days, { start: '2026-08-16', end: '2026-10-31' })
    assert.ok(days.includes('2026-06-01'), 'fixture sanity: the year view has past days')
    assert.ok(!inWindow.some(d => d < '2026-08-16'))
    assert.ok(!inWindow.some(d => d > '2026-10-31'))
  })

  it('sorts and dedupes whatever it is handed', () => {
    assert.deepEqual(
      filterDaysToWindow(['2026-08-20', '2026-08-18', '2026-08-20'], { start: '2026-08-01', end: '2026-08-31' }),
      ['2026-08-18', '2026-08-20'],
    )
  })
})

describe('parseDayView (day view → the events on ONE date)', () => {
  it('resolves Riverfront Cruise In to Mondays', () => {
    const aug17 = occurrencesForDay('2026-08-17', DAY_0817)
    const aug31 = occurrencesForDay('2026-08-31', DAY_0831)
    const cruise17 = aug17.find(e => e.slug === 'riverfront-cruise')
    const cruise31 = aug31.find(e => e.slug === 'riverfront-cruise')
    assert.ok(cruise17 && cruise31, 'riverfront-cruise missing from a Monday day view')
    assert.equal(cruise17.title, 'Riverfront Cruise In')
    assert.equal(cruise17.dateStr, '2026-08-17')
    assert.equal(cruise31.dateStr, '2026-08-31')
    assert.equal(weekdayOf(cruise17.dateStr), 'Mon')
    assert.equal(weekdayOf(cruise31.dateStr), 'Mon')
    // The third Monday in the series, 2026-08-24, is in the year-view index and
    // is also a Monday — the series never lands on a Sunday the way the grid had it.
    const days = parseYearDays(YEAR_2026)
    assert.ok(days.includes('2026-08-24'))
    assert.equal(weekdayOf('2026-08-24'), 'Mon')
    assert.ok(!days.includes('2026-08-23'), 'the Sunday before must not be an event day')
  })

  it('resolves Ward 6 Meeting to Tuesdays', () => {
    const aug18 = occurrencesForDay('2026-08-18', DAY_0818)
    const ward6 = aug18.find(e => e.slug === 'ward-6-meeting')
    assert.ok(ward6, 'ward-6-meeting missing')
    assert.equal(ward6.title, 'Ward 6 Meeting')
    assert.equal(ward6.dateStr, '2026-08-18')
    assert.equal(weekdayOf('2026-08-18'), 'Tue')
    const days = parseYearDays(YEAR_2026)
    assert.ok(days.includes('2026-08-25'), 'the next Tuesday must be an event day')
    assert.equal(weekdayOf('2026-08-25'), 'Tue')
    assert.ok(!days.includes('2026-08-16'), 'the Sunday the grid used must not be an event day')
  })

  it('returns every event on a multi-event day, with entities decoded', () => {
    const oct8 = occurrencesForDay('2026-10-08', DAY_1008)
    assert.deepEqual(oct8.map(e => e.slug).sort(),
      ['design-historic-review-board-3', 'energy-expo-0', 'parks-and-recreation-board-4'])
    const board = oct8.find(e => e.slug === 'design-historic-review-board-3')
    assert.equal(board.title, 'Design & Historic Review Board')   // &amp; decoded once
    assert.ok(oct8.every(e => e.dateStr === '2026-10-08'))
  })

  it('yields zero occurrences for a day with no events, without throwing', () => {
    assert.deepEqual(parseDayView(DAY_EMPTY), [])
    assert.deepEqual(occurrencesForDay('2026-08-16', DAY_EMPTY), [])
    assert.deepEqual(parseDayView(''), [])
    assert.deepEqual(parseDayView(null), [])
  })

  it('dedupes a slug rendered twice on the same page', () => {
    const doubled = DAY_0817 + DAY_0817
    assert.equal(parseDayView(doubled).filter(e => e.slug === 'riverfront-cruise').length, 1)
  })

  it('builds the day and year URLs the city actually serves', () => {
    assert.equal(dayViewUrl('2026-08-17'), 'https://www.cityofcf.com/calendar-field_cal_date/day/20260817')
    assert.equal(yearViewUrl(2026),        'https://www.cityofcf.com/calendar-field_cal_date/year/2026')
  })
})

describe('horizonWindow / yearsForWindow', () => {
  it('anchors both ends in Eastern time, not UTC', () => {
    // 11:30pm ET on 2026-08-16 is already 2026-08-17 in UTC. The retired
    // monthUrls() used local/UTC date parts and skipped a whole month on the
    // last night of a month for exactly this reason.
    const lateEvening = new Date('2026-08-16T23:30:00-04:00')
    const win = horizonWindow(lateEvening)
    assert.equal(win.start, '2026-08-16')
    assert.equal(lateEvening.toISOString().slice(0, 10), '2026-08-17')  // the trap
  })

  it('spans HORIZON_DAYS days', () => {
    assert.equal(HORIZON_DAYS, 90)
    const win = horizonWindow(new Date('2026-08-16T12:00:00-04:00'))
    const spanDays = (Date.parse(`${win.end}T00:00:00Z`) - Date.parse(`${win.start}T00:00:00Z`)) / 86400000
    assert.equal(spanDays, HORIZON_DAYS)
  })

  it('names one year when the window stays inside it', () => {
    assert.deepEqual(yearsForWindow(horizonWindow(new Date('2026-08-16T12:00:00-04:00'))), [2026])
  })

  it('names both years once the horizon crosses Dec 31', () => {
    // The trap that first fires ~2026-10-03: the year view covers ONE calendar
    // year, so a single fetch silently truncates the horizon at Dec 31.
    const win = horizonWindow(new Date('2026-10-03T12:00:00-04:00'))
    assert.equal(win.end.slice(0, 4), '2027')
    assert.deepEqual(yearsForWindow(win), [2026, 2027])
    // And the day before, it does not.
    assert.deepEqual(yearsForWindow(horizonWindow(new Date('2026-10-02T12:00:00-04:00'))), [2026])
  })
})

describe('planRetirement — the guards (a partial run retires NOTHING)', () => {
  // A healthy run: 20 in-window rows, 18 of them resolved this run.
  const healthyRows = (extra = []) => [
    ...Array.from({ length: 18 }, (_, i) => ({
      id: `id-${i}`, source_id: `slug-${i}-2026-08-20`, status: 'published', manual_overrides: null,
    })),
    { id: 'stale-1', source_id: 'old-slug-2026-08-16', status: 'published', manual_overrides: null },
    { id: 'stale-2', source_id: 'other-slug-2026-08-19', status: 'published', manual_overrides: null },
    ...extra,
  ]
  const resolved = new Set(Array.from({ length: 18 }, (_, i) => `slug-${i}-2026-08-20`))
  const healthy = { yearViewOk: true, dayViewFailures: 0, truncated: false }

  it('retires exactly the published in-window rows this run did not resolve', () => {
    const plan = planRetirement({ rows: healthyRows(), resolvedSourceIds: resolved, ...healthy })
    assert.equal(plan.skipped, null)
    assert.deepEqual(plan.retire.map(r => r.id).sort(), ['stale-1', 'stale-2'])
  })

  it('SKIPS everything when the year view failed', () => {
    const plan = planRetirement({ rows: healthyRows(), resolvedSourceIds: resolved, ...healthy, yearViewOk: false })
    assert.equal(plan.skipped, 'year-view-unavailable')
    assert.deepEqual(plan.retire, [])
  })

  it('SKIPS everything when even ONE day view failed', () => {
    const plan = planRetirement({ rows: healthyRows(), resolvedSourceIds: resolved, ...healthy, dayViewFailures: 1 })
    assert.equal(plan.skipped, 'day-view-failures')
    assert.deepEqual(plan.retire, [])
    assert.match(plan.reason, /1 day view/)
  })

  it('SKIPS everything when the day-view fetch cap truncated the run', () => {
    const plan = planRetirement({ rows: healthyRows(), resolvedSourceIds: resolved, ...healthy, truncated: true })
    assert.equal(plan.skipped, 'day-fetch-cap')
    assert.deepEqual(plan.retire, [])
  })

  it('SKIPS everything when the resolved count is below the floor', () => {
    const few = new Set(Array.from({ length: RETIREMENT_MIN_RESOLVED - 1 }, (_, i) => `slug-${i}-2026-08-20`))
    const plan = planRetirement({ rows: healthyRows(), resolvedSourceIds: few, ...healthy })
    assert.equal(plan.skipped, 'below-floor')
    assert.deepEqual(plan.retire, [])
  })

  // 10 in-window rows, 5 of them unresolved → 50%, over the 25% ceiling.
  const overCeilingRows = [
    ...Array.from({ length: 5 }, (_, i) => ({
      id: `keep-${i}`, source_id: `slug-${i}-2026-08-20`, status: 'published', manual_overrides: null,
    })),
    ...Array.from({ length: 5 }, (_, i) => ({
      id: `drop-${i}`, source_id: `gone-${i}-2026-08-20`, status: 'published', manual_overrides: null,
    })),
  ]

  it('SKIPS everything when the retirement set is over the ceiling and the flag is absent', () => {
    const plan = planRetirement({ rows: overCeilingRows, resolvedSourceIds: resolved, ...healthy })
    assert.equal(plan.skipped, 'above-ceiling')
    assert.deepEqual(plan.retire, [])
    assert.ok(plan.fraction > RETIREMENT_MAX_FRACTION)
    // The first run after the date fix legitimately retires ~100%; the abort has
    // to say so, or the maintainer reads it as a bug and reverts the fix.
    assert.match(plan.reason, /first run after a date-authority change/i)
    // …and it must name the remedy, so the operator does not have to read source.
    assert.match(plan.reason, new RegExp(`${RETIREMENT_OVERRIDE_ENV}=1`))
    assert.match(plan.reason, /relaxes this ceiling and nothing else/i)
  })

  it('the operator flag relaxes the ceiling, letting the first run proceed', () => {
    const plan = planRetirement({
      rows: overCeilingRows, resolvedSourceIds: resolved, ...healthy, allowFullRetirement: true,
    })
    assert.equal(plan.skipped, null)
    assert.deepEqual(plan.retire.map(r => r.id).sort(), ['drop-0', 'drop-1', 'drop-2', 'drop-3', 'drop-4'])
    // The bypass must be reported, not silent: the caller logs it loudly.
    assert.equal(plan.ceilingBypassed, true)
    assert.ok(plan.fraction > RETIREMENT_MAX_FRACTION)
  })

  it('does not flag a bypass on an ordinary under-ceiling run', () => {
    const plan = planRetirement({
      rows: healthyRows(), resolvedSourceIds: resolved, ...healthy, allowFullRetirement: true,
    })
    assert.equal(plan.skipped, null)
    assert.equal(plan.ceilingBypassed, false, 'nothing was bypassed — the run was under the ceiling anyway')
  })

  it('the operator flag does NOT relax the day-view-failure guard', () => {
    // The point of the flag is "retiring ~100% is correct tonight", not "ignore
    // safety". A run that did not see the whole calendar can never retire,
    // whatever the operator asked for.
    const plan = planRetirement({
      rows: overCeilingRows, resolvedSourceIds: resolved, ...healthy,
      dayViewFailures: 1, allowFullRetirement: true,
    })
    assert.equal(plan.skipped, 'day-view-failures')
    assert.deepEqual(plan.retire, [])
  })

  it('the operator flag does NOT relax the year-view, fetch-cap or floor guards', () => {
    const withFlag = (over) => planRetirement({
      rows: overCeilingRows, resolvedSourceIds: resolved, ...healthy, allowFullRetirement: true, ...over,
    })
    assert.equal(withFlag({ yearViewOk: false }).skipped, 'year-view-unavailable')
    assert.equal(withFlag({ truncated: true }).skipped, 'day-fetch-cap')
    assert.equal(withFlag({ resolvedSourceIds: new Set(['just-one']) }).skipped, 'below-floor')
    for (const over of [{ yearViewOk: false }, { truncated: true }, { resolvedSourceIds: new Set(['just-one']) }]) {
      assert.deepEqual(withFlag(over).retire, [])
    }
  })

  it('fullRetirementAllowed reads the env var, opt-in only', () => {
    assert.equal(RETIREMENT_OVERRIDE_ENV, 'CF_ALLOW_FULL_RETIREMENT')
    assert.equal(fullRetirementAllowed({ [RETIREMENT_OVERRIDE_ENV]: '1' }), true)
    assert.equal(fullRetirementAllowed({ [RETIREMENT_OVERRIDE_ENV]: 'true' }), true)
    assert.equal(fullRetirementAllowed({ [RETIREMENT_OVERRIDE_ENV]: 'TRUE' }), true)
    assert.equal(fullRetirementAllowed({ [RETIREMENT_OVERRIDE_ENV]: '0' }), false)
    assert.equal(fullRetirementAllowed({ [RETIREMENT_OVERRIDE_ENV]: 'no' }), false)
    assert.equal(fullRetirementAllowed({ [RETIREMENT_OVERRIDE_ENV]: '' }), false)
    assert.equal(fullRetirementAllowed({}), false)
    assert.equal(fullRetirementAllowed(), false, 'the real environment must not have it set during tests')
  })

  it('defaults to enforcing the ceiling when allowFullRetirement is not passed', () => {
    // Fail closed: an omitted flag is a present-and-false flag.
    assert.equal(planRetirement({ rows: overCeilingRows, resolvedSourceIds: resolved, ...healthy }).skipped,
      'above-ceiling')
  })

  it('the ceiling is not diluted by cancelled rows sitting in the window', () => {
    // The regression: tonight's pass leaves ~33 cancelled rows inside the 90-day
    // window for up to 90 days. Measured against ALL in-window rows those halve
    // the fraction and wave through a parse regression that unresolves half the
    // LIVE source — in exactly the months the new pipeline is least proven. The
    // denominator must be the retire-eligible subset, so the verdict on the same
    // live rows cannot depend on how much cancelled sediment sits beside them.
    const live = [
      ...Array.from({ length: 17 }, (_, i) => ({
        id: `live-keep-${i}`, source_id: `slug-${i}-2026-08-20`, status: 'published', manual_overrides: null,
      })),
      ...Array.from({ length: 16 }, (_, i) => ({
        id: `live-drop-${i}`, source_id: `vanished-${i}-2026-08-20`, status: 'published', manual_overrides: null,
      })),
    ]
    const sediment = Array.from({ length: 33 }, (_, i) => ({
      id: `retired-${i}`, source_id: `old-${i}-2026-08-16`, status: 'cancelled',
      manual_overrides: { status: { at: '2026-08-16T23:10:00Z', by: 'scrape-city-of-cuyahoga-falls:retirement' } },
    }))

    const clean   = planRetirement({ rows: live,                  resolvedSourceIds: resolved, ...healthy })
    const diluted = planRetirement({ rows: [...live, ...sediment], resolvedSourceIds: resolved, ...healthy })

    // 16 of 33 retire-eligible rows = 48%, over the ceiling — both times.
    assert.equal(clean.skipped, 'above-ceiling')
    assert.equal(diluted.skipped, 'above-ceiling', 'cancelled rows diluted the ceiling')
    assert.equal(clean.fraction, diluted.fraction, 'the fraction moved on rows that can never be retired')
    assert.ok(diluted.fraction > RETIREMENT_MAX_FRACTION)
    assert.deepEqual(clean.retire, [])
    assert.deepEqual(diluted.retire, [])
  })

  it('measures the fraction against retire-eligible rows, not every in-window row', () => {
    // The same property from the other side: status-pinned rows are equally
    // unretirable, so they must not pad the denominator either.
    const rows = [
      ...Array.from({ length: 3 }, (_, i) => ({
        id: `keep-${i}`, source_id: `slug-${i}-2026-08-20`, status: 'published', manual_overrides: null,
      })),
      { id: 'drop', source_id: 'vanished-2026-08-20', status: 'published', manual_overrides: null },
      ...Array.from({ length: 20 }, (_, i) => ({
        id: `pinned-${i}`, source_id: `hand-${i}-2026-08-20`, status: 'published',
        manual_overrides: { status: { by: 'byron' } },
      })),
    ]
    const plan = planRetirement({ rows, resolvedSourceIds: resolved, ...healthy })
    // 1 of 4 eligible = 25%, exactly AT the ceiling (not over) → proceeds.
    // Against all 24 in-window rows it would read as 4%, which is not what is
    // happening to the retirable source.
    assert.equal(plan.eligible, 4)
    assert.equal(plan.fraction, 0.25)
    assert.deepEqual(plan.retire.map(r => r.id), ['drop'])
  })

  it('a run with zero occurrences resolved retires nothing', () => {
    const plan = planRetirement({ rows: healthyRows(), resolvedSourceIds: new Set(), ...healthy })
    assert.equal(plan.skipped, 'below-floor')
    assert.deepEqual(plan.retire, [])
  })

  it('defaults to skipping when called with nothing at all', () => {
    // yearViewOk defaults to false: an unhealthy-by-default plan can only ever
    // fail closed.
    const plan = planRetirement()
    assert.equal(plan.skipped, 'year-view-unavailable')
    assert.deepEqual(plan.retire, [])
  })
})

describe('planRetirement — what it must never touch', () => {
  const healthy = { yearViewOk: true, dayViewFailures: 0, truncated: false }
  const resolved = new Set(Array.from({ length: 18 }, (_, i) => `slug-${i}-2026-08-20`))
  const filler = Array.from({ length: 18 }, (_, i) => ({
    id: `id-${i}`, source_id: `slug-${i}-2026-08-20`, status: 'published', manual_overrides: null,
  }))

  it('never retires a row whose manual_overrides pins status', () => {
    // _stripOverriddenFields protects the UPSERT path only. This is a separate
    // UPDATE with no protection, so missing this overwrites a row a human
    // deliberately published — exactly the incident-response work we must keep.
    const pinned = {
      id: 'human', source_id: 'hand-published-2026-08-18', status: 'published',
      manual_overrides: { status: { at: '2026-08-16T02:00:00Z', by: 'byron' } },
    }
    const plan = planRetirement({ rows: [...filler, pinned], resolvedSourceIds: resolved, ...healthy })
    assert.equal(plan.skipped, null)
    assert.ok(!plan.retire.some(r => r.id === 'human'), 'a human status pin was overwritten')
    assert.equal(plan.protectedCount, 1)
  })

  it('never re-retires a row that is already cancelled', () => {
    const already = { id: 'gone', source_id: 'cancelled-2026-08-18', status: 'cancelled', manual_overrides: null }
    const plan = planRetirement({ rows: [...filler, already], resolvedSourceIds: resolved, ...healthy })
    assert.ok(!plan.retire.some(r => r.id === 'gone'), 'cancelled rows must not inflate the count')
  })

  it('counts as protected only rows that were retirement candidates to begin with', () => {
    // Log accuracy on the line an operator reads at 11pm: a pinned row that is
    // ALREADY cancelled was never eligible, so reporting it as "skipped because
    // a human pinned it" overstates what the run actually protected.
    const pinnedLive = {
      id: 'human', source_id: 'hand-published-2026-08-18', status: 'published',
      manual_overrides: { status: { by: 'byron' } },
    }
    const pinnedDead = {
      id: 'old-retirement', source_id: 'retired-2026-08-16', status: 'cancelled',
      manual_overrides: { status: { by: 'scrape-city-of-cuyahoga-falls:retirement' } },
    }
    const plan = planRetirement({
      rows: [...filler, pinnedLive, pinnedDead], resolvedSourceIds: resolved, ...healthy,
    })
    assert.equal(plan.skipped, null)
    assert.equal(plan.protectedCount, 1, 'the already-cancelled pin is not something this run protected')
    assert.ok(!plan.retire.some(r => r.id === 'human' || r.id === 'old-retirement'))
  })

  it('never retires a row this run resolved', () => {
    const plan = planRetirement({ rows: filler, resolvedSourceIds: resolved, ...healthy })
    assert.deepEqual(plan.retire, [])
    assert.equal(plan.skipped, null)
  })

  it('still protects pinned and already-cancelled rows when the ceiling is bypassed', () => {
    // The first run WILL be an over-ceiling run with the operator flag set. The
    // 9 hand-cancelled rows from the incident, and anything Byron hand-published,
    // must survive it untouched — the flag relaxes the ceiling, nothing else.
    const rows = [
      ...Array.from({ length: 6 }, (_, i) => ({
        id: `drop-${i}`, source_id: `gone-${i}-2026-08-16`, status: 'published', manual_overrides: null,
      })),
      { id: 'human', source_id: 'hand-published-2026-08-18', status: 'published',
        manual_overrides: { status: { at: '2026-08-16T02:00:00Z', by: 'byron' } } },
      { id: 'already', source_id: 'cancelled-2026-08-18', status: 'cancelled', manual_overrides: null },
      ...filler.slice(0, 8),   // 6 of 16 in-window rows → 38%, over the ceiling
    ]
    const plan = planRetirement({ rows, resolvedSourceIds: resolved, ...healthy, allowFullRetirement: true })
    assert.equal(plan.skipped, null)
    assert.equal(plan.ceilingBypassed, true)
    assert.deepEqual(plan.retire.map(r => r.id).sort(),
      ['drop-0', 'drop-1', 'drop-2', 'drop-3', 'drop-4', 'drop-5'])
    assert.equal(plan.protectedCount, 1)
  })

  it('bounds the retirement query above CF’s real volume, never at the PostgREST default', () => {
    // An implicit 1000-row page would understate the ceiling's denominator and
    // make an over-ceiling sweep look safe.
    assert.ok(RETIREMENT_QUERY_LIMIT > 1000, `limit ${RETIREMENT_QUERY_LIMIT} is at or under the implicit default`)
  })

  it('hasStatusOverride recognises a pin regardless of its value', () => {
    assert.equal(hasStatusOverride({ manual_overrides: { status: { by: 'byron' } } }), true)
    assert.equal(hasStatusOverride({ manual_overrides: { status: null } }), true)  // the KEY is the pin
    assert.equal(hasStatusOverride({ manual_overrides: { tags: { by: 'byron' } } }), false)
    assert.equal(hasStatusOverride({ manual_overrides: {} }), false)
    assert.equal(hasStatusOverride({ manual_overrides: null }), false)
    assert.equal(hasStatusOverride({}), false)
    assert.equal(hasStatusOverride(null), false)
  })
})

describe('parseTimeFromText', () => {
  const cases = [
    ['7 - 8 p.m.',                   '19:00:00'], // range: take the start, inherit p.m.
    ['from 4 – 7 p.m.',              '16:00:00'], // en-dash range
    ['11:30 a.m. – 1 p.m.',          '11:30:00'], // start states its own meridiem
    ['take place from 6 to 10 p.m.', '18:00:00'], // "to" range
    ['9 a.m. - 3 p.m.',              '09:00:00'], // a.m. start
    ['beginning at 7 p.m.',          '19:00:00'], // single time
    ['10:30am',                      '10:30:00'], // single, compact
    ['12 - 2 p.m.',                  '12:00:00'], // noon start, not midnight
    ['11 - 1 p.m.',                  '11:00:00'], // crosses noon → start is a.m.
    ['',                             '12:00:00'], // empty → noon default
    ['Free admission, all welcome.', '12:00:00'], // no clock time → noon default
  ]
  for (const [input, expected] of cases) {
    it(`"${input}" → ${expected}`, () => {
      assert.equal(parseTimeFromText(input), expected)
    })
  }

  it('still returns a bare HH:MM:SS string (signature unchanged)', () => {
    // parseTimeFromText is now a wrapper over parseTimeFromTextDetailed; its
    // one-arg signature and string return must not have changed.
    assert.equal(parseTimeFromText.length, 1)
    assert.equal(typeof parseTimeFromText('beginning at 7 p.m.'), 'string')
  })
})

describe('parseTimeFromTextDetailed (2026-07-28 decision)', () => {
  it('flags only the two fallback paths as inferred', () => {
    assert.deepEqual(parseTimeFromTextDetailed(''),                            { time: '12:00:00', inferred: true })
    assert.deepEqual(parseTimeFromTextDetailed('Free admission, all welcome.'),{ time: '12:00:00', inferred: true })
  })

  it('does NOT flag a genuine noon event, even though the time matches the default', () => {
    // The false positive that motivated `inferred`: a real 12:00 PM event
    // returns the same string as the fallback, so the string cannot be the test.
    assert.deepEqual(parseTimeFromTextDetailed('12 - 2 p.m.'),  { time: '12:00:00', inferred: false })
    assert.deepEqual(parseTimeFromTextDetailed('at 12 p.m.'),   { time: '12:00:00', inferred: false })
  })

  it('agrees with parseTimeFromText on every case above', () => {
    for (const [input] of [['7 - 8 p.m.'], ['11 - 1 p.m.'], ['10:30am'], [''], ['no time here']]) {
      assert.equal(parseTimeFromTextDetailed(input).time, parseTimeFromText(input))
    }
  })
})

describe('parseTimeFromTextDetailed — no clock time may be read out of a date', () => {
  // The 2026-08 incident. The range scanner reached into the four-digit year and
  // matched "26 - 9:00 AM" out of the first string; timeStr's unguarded
  // `hr % 12` turned 26 into 2, so a 9 a.m. event was stored at 02:00 with
  // inferred:false — which suppressed TIME_NOTE, so nothing disclosed it.
  //
  // Constraining the hour alternation alone does NOT fix this: the engine
  // backtracks into a shorter slice of the year, "2026" yields 6, and you get a
  // plausible 06:00 that would slip past the noon/midnight heuristics that
  // caught this. Digit boundaries + an hour-validity check + a rescan from
  // match.index + 1 are all three required, together.
  const incidents = [
    ['Wednesday, August 4-25, 2026 - 9:00 AM - 11:00 AM', '09:00:00'],  // year swallowed by the range
    ['Saturday, August 29 - 9:00 AM',                     '09:00:00'],  // standalone day number + dash
    ['Thursday, October 8, 2026 - 12:30 PM - 1:30 PM',    '12:30:00'],  // real 12:30, not a default
    ['Recurring every Tuesday, June 2-30, 2026 - 6:00 PM', '18:00:00'], // date range then a single time
  ]
  for (const [input, expected] of incidents) {
    it(`"${input}" → ${expected}`, () => {
      assert.deepEqual(parseTimeFromTextDetailed(input), { time: expected, inferred: false })
    })
  }

  it('falls back to the sanctioned noon default (inferred) when a date carries no time', () => {
    // Failing visibly is the required behaviour: inferred:true is what makes
    // buildDescription append TIME_NOTE. A year with no clock time must not
    // become 20:26, 02:00, or 06:00.
    for (const text of [
      'Saturday, August 29, 2026',
      'Runs August 4-25, 2026',
      'Every Monday, June 1 through August 31',
      'Doors at dusk',
    ]) {
      assert.deepEqual(parseTimeFromTextDetailed(text), { time: '12:00:00', inferred: true }, text)
      assert.ok(buildDescription({ description: text, timeInferred: true }).endsWith(TIME_NOTE))
    }
  })

  it('never returns an hour outside 00-23, for any input', () => {
    const inputs = [
      '', 'no numbers at all', 'August 4-25, 2026 - 9:00 AM - 11:00 AM', '2026', '20260817',
      '99 - 99 p.m.', '0 - 0 a.m.', '13 - 15 p.m.', '25:99 p.m.', '24 p.m.', '00:00 a.m.',
      '1234567890 p.m.', 'from 4 – 7 p.m.', '11 - 1 p.m.', '12 - 2 p.m.', 'Suite 2400 - 5 p.m.',
      'Route 8 to 10 p.m.', 'call 330-971-8200 - 7 p.m.', '2026-08-17 - 9:00 AM',
      ...Array.from({ length: 60 }, (_, i) => `Event ${i} - ${i}:${String(i).padStart(2, '0')} p.m.`),
    ]
    for (const input of inputs) {
      const { time } = parseTimeFromTextDetailed(input)
      assert.match(time, /^([01]\d|2[0-3]):[0-5]\d:00$/, `bad clock time ${time} from ${JSON.stringify(input)}`)
    }
  })

  it('still reads a real time that sits next to a rejected one', () => {
    // The rescan requirement: rejecting "29 - 9:00 AM" must resume from
    // match.index + 1 and still find the 9:00 AM, not skip past the whole match
    // and fall through to noon.
    assert.equal(parseTimeFromTextDetailed('Saturday, August 29 - 9:00 AM').inferred, false)
    assert.equal(parseTimeFromTextDetailed('August 29 - 9:00 AM - 11:00 AM').time, '09:00:00')
    assert.equal(parseTimeFromTextDetailed('Booth 25 - open 4 – 7 p.m.').time, '16:00:00')
  })

  it('reads the real detail-page prose for the event the incident was about', () => {
    // The Riverfront Cruise In meta description, verbatim.
    const meta = 'The Riverfront Car Cruise In is held every Monday from June 1 through ' +
      'August 31, 4 – 7 p.m., at 2310 2nd St., Cuyahoga Falls, OH 44221.'
    assert.deepEqual(parseTimeFromTextDetailed(meta), { time: '16:00:00', inferred: false })
  })
})

describe('default-time disclosure (2026-07-28 decision)', () => {
  // Detail objects built exactly the way fetchDetail builds them, from the real
  // parser, so these cover the shipped path rather than a copy of it.
  const detailFor = (desc) => {
    const parsed = parseTimeFromTextDetailed(desc || '')
    return { description: desc, timeStr: parsed.time, timeInferred: parsed.inferred }
  }

  it('does NOT append the note for a real, parsed 12:00 PM event', () => {
    const detail = detailFor('Doors open 12 - 2 p.m. at Riverfront Plaza.')
    assert.equal(detail.timeStr, '12:00:00')
    assert.equal(buildDescription(detail), detail.description)
    assert.ok(!buildDescription(detail).includes(TIME_NOTE))
  })

  it('appends the note when the time was inferred', () => {
    const detail = detailFor('Family fun on the riverfront. Free admission, all welcome.')
    assert.equal(detail.timeInferred, true)
    const description = buildDescription(detail)
    assert.ok(description.startsWith('Family fun on the riverfront.'))
    assert.ok(description.endsWith(TIME_NOTE), 'note must be the final clause')
  })

  it('does not double the note when the description already contains it', () => {
    const detail = { description: `Some blurb. ${TIME_NOTE}`, timeInferred: true }
    assert.equal(buildDescription(detail), detail.description)
    assert.equal(buildDescription(detail).split(TIME_NOTE).length - 1, 1)
  })

  it('leaves a null description null: the note is a suffix, never a description', () => {
    // A note-only description would be 100+ chars of boilerplate that reads as
    // a complete listing to anything measuring description length, including
    // the digest's `described` weight. Null in, null out.
    assert.equal(buildDescription({ description: null, timeInferred: true }), null)
    assert.equal(buildDescription({ description: null, timeInferred: false }), null)
    assert.equal(buildDescription({ description: '', timeInferred: true }), null)
    assert.equal(buildDescription({ description: '   ', timeInferred: true }), '   ')
  })

  it('adds nothing on the detail-fetch failure path (description stays null)', () => {
    // fetchDetail's initializer, which the catch branch keeps. timeInferred is
    // true there, but with no prose there is nothing to append the note to, so
    // a failed fetch must never come out looking like a described event.
    const fallback = { title: null, description: null, imageUrl: null, timeStr: '12:00:00', timeInferred: true }
    assert.equal(buildDescription(fallback), null)
  })

  it('never exceeds the 5000-char description cap', () => {
    // fetchDetail slices the base to 5000; appending a ~130-char note used to
    // push the stored value to 5122.
    const base = 'a'.repeat(5000)
    const out = buildDescription({ description: base, timeInferred: true })
    assert.ok(out.length <= 5000, `description was ${out.length} chars`)
    assert.ok(out.endsWith(TIME_NOTE), 'the note must survive the cap intact')
  })

  it('truncates on a character boundary, not mid-surrogate-pair', () => {
    // room = 5000 - TIME_NOTE.length - 1. Put an emoji (one code point, TWO
    // UTF-16 units) so it straddles the cut: a bare slice(0, room) ends on a
    // lone high surrogate, which is not well-formed UTF-16 and round-trips
    // through Postgres as U+FFFD. Same defect class as commit 960c219.
    const room = 5000 - TIME_NOTE.length - 1
    const base = `${'a'.repeat(room - 1)}🎪${'b'.repeat(200)}`
    const out = buildDescription({ description: base, timeInferred: true })
    assert.ok(out.isWellFormed(), 'truncation produced a lone surrogate')
    assert.ok(out.length <= 5000, `description was ${out.length} chars`)
    assert.ok(out.endsWith(TIME_NOTE), 'the note must survive the cap intact')
    // The emoji did not fit whole, so it is dropped entirely rather than halved.
    assert.ok(!out.includes('🎪'))
  })

  it('keeps a multi-byte character that fits entirely within the cap', () => {
    const room = 5000 - TIME_NOTE.length - 1
    const base = `${'a'.repeat(room - 2)}🎪${'b'.repeat(200)}`
    const out = buildDescription({ description: base, timeInferred: true })
    assert.ok(out.isWellFormed())
    assert.ok(out.includes('🎪'), 'a character that fits must not be dropped')
  })
})

describe('undisclosed default time (needs_review)', () => {
  // The noon default is sanctioned; shipping it with nothing telling the reader
  // is not. buildDescription discloses it by appending TIME_NOTE, but only when
  // there is prose to append to — so an occurrence with no description at all
  // gets the invented time and no disclosure. That pair is what gets flagged.
  //
  // The predicate is keyed on the OUTCOME, never on the sentinel: NO_DETAIL is
  // one route to it, a body-less/meta-less 200 is another, and the row looks
  // identical either way.

  const detailFor = (desc) => {
    const parsed = parseTimeFromTextDetailed(desc || '')
    return { description: desc, timeStr: parsed.time, timeInferred: parsed.inferred }
  }

  // The row fragment exactly as the ingest loop builds it, so the spread-or-omit
  // shape is asserted and not just the boolean behind it.
  const rowFor = (detail) => {
    const description = buildDescription(detail)
    const undisclosed = undisclosedDefaultTime(detail, description)
    return {
      title:       detail.title || 'Some Event',
      description,
      featured:    false,
      ...(undisclosed ? { needs_review: true } : {}),
    }
  }

  it('flags the failed-fetch fallback shape (no prose, invented time)', () => {
    const fallback = { title: null, description: null, imageUrl: null, timeStr: '12:00:00', timeInferred: true }
    assert.equal(buildDescription(fallback), null, 'no prose means no disclosure')
    assert.equal(undisclosedDefaultTime(fallback, buildDescription(fallback)), true)
    assert.equal(rowFor(fallback).needs_review, true)
  })

  it('flags a 200 response with no body div and no meta description', () => {
    // The case a sentinel-shaped guard misses entirely: the fetch SUCCEEDED, so
    // NO_DETAIL never comes into it, yet detailFromHtml lands on the same
    // description:null / timeInferred:true pair and the noon default ships.
    const detail = detailFromHtml('<html><body><p>no body div, no meta</p></body></html>')
    assert.equal(detail.description, null)
    assert.equal(detail.timeInferred, true)
    assert.equal(detail.timeStr, '12:00:00')
    assert.equal(undisclosedDefaultTime(detail, buildDescription(detail)), true)
    assert.equal(rowFor(detail).needs_review, true)
  })

  it('flags a whitespace-only description (buildDescription returns it unchanged)', () => {
    // '   ' is truthy but never gets the note appended, so the default is just
    // as silent as a null description.
    const detail = { description: '   ', timeStr: '12:00:00', timeInferred: true }
    assert.equal(buildDescription(detail), '   ')
    assert.equal(undisclosedDefaultTime(detail, buildDescription(detail)), true)
    assert.equal(rowFor(detail).needs_review, true)
  })

  it('does NOT flag inferred time that the description discloses', () => {
    const detail = detailFor('Family fun on the riverfront. Free admission, all welcome.')
    const description = buildDescription(detail)
    assert.equal(detail.timeInferred, true)
    assert.ok(description.endsWith(TIME_NOTE), 'precondition: the note was appended')
    assert.equal(undisclosedDefaultTime(detail, description), false)
  })

  it('does NOT flag prose that already carries the note verbatim', () => {
    // buildDescription de-duplicates with includes(); the predicate uses the
    // same check, so a page quoting the sentence counts as disclosed.
    const detail = { description: `Some blurb. ${TIME_NOTE}`, timeStr: '12:00:00', timeInferred: true }
    assert.equal(undisclosedDefaultTime(detail, buildDescription(detail)), false)
  })

  it('does NOT flag a real parsed time, including a genuine noon event', () => {
    // '12 - 2 p.m.' parses to 12:00:00 with inferred:false. Comparing timeStr to
    // '12:00:00' instead of reading `inferred` would flag this real event.
    const noon = detailFor('Doors open 12 - 2 p.m. at Riverfront Plaza.')
    assert.equal(noon.timeStr, '12:00:00')
    assert.equal(noon.timeInferred, false)
    assert.equal(undisclosedDefaultTime(noon, buildDescription(noon)), false)

    const evening = detailFor('Live music starts at 7:30 p.m. on the Front Street stage.')
    assert.equal(evening.timeInferred, false)
    assert.equal(undisclosedDefaultTime(evening, buildDescription(evening)), false)
  })

  it('omits the key entirely when not flagged — never needs_review: false', () => {
    // The suppression regression: normalize.js auto-flags low-confidence
    // categorizations only when `needs_review === undefined`. An explicit false
    // on the happy path would silently disable that heuristic for this source,
    // which is a far worse defect than the one being fixed here.
    const row = rowFor(detailFor('Live music starts at 7:30 p.m. on the Front Street stage.'))
    assert.equal('needs_review' in row, false)
    assert.equal(Object.hasOwn(row, 'needs_review'), false)
  })

  it('the shipped ingest loop uses spread-or-omit, not a boolean literal', () => {
    // rowFor above mirrors the loop; the loop itself is inside main() and not
    // exported, so this pins the real file against the same regression.
    const src = readFileSync(join(__dirname, '..', 'scrape-city-of-cuyahoga-falls.js'), 'utf8')
    // Comment lines are dropped first: the guard is about what the loop DOES,
    // and the comment above it names the forbidden literal on purpose.
    const code = src.split('\n').filter(line => !line.trim().startsWith('//')).join('\n')
    assert.ok(!/needs_review:\s*false/.test(code), 'an explicit false would suppress the category auto-flag')
    assert.ok(/\.\.\.\(undisclosed \? \{ needs_review: true \} : \{\}\)/.test(code))
  })
})

describe('description is not double-stripped (2026-07-28 regression)', () => {
  // stripHtml strips tags and THEN decodes entities, so running it twice over
  // the same text un-escapes one level of encoding. fetchDetail already strips
  // the meta content once; buildDescription must not strip it again, or a
  // double-encoded source becomes literal markup in the stored description.
  const RAW_META = 'Family fun at the park. &amp;lt;script&amp;gt;alert(1)&amp;lt;/script&amp;gt; Bring a chair.'

  // Exactly what fetchDetail stores, using the real stripHtml.
  const baseFor = () => stripHtml(RAW_META).slice(0, 5000)

  it('keeps double-encoded markup escaped on the inferred path', () => {
    const base = baseFor()
    assert.match(base, /&lt;script&gt;/, 'fixture must still be escaped after one strip')

    const out = buildDescription({ description: base, timeInferred: true })
    assert.ok(!out.includes('<script>'),  'markup was un-escaped by a second strip')
    assert.ok(!out.includes('</script>'), 'markup was un-escaped by a second strip')
    assert.ok(!/<[a-z/]/i.test(out),      'no tag-like sequence may appear')
    assert.match(out, /&lt;script&gt;/)
  })

  it('both branches agree on the prose, differing only by the appended note', () => {
    const base = baseFor()
    const inferred = buildDescription({ description: base, timeInferred: true })
    const parsed   = buildDescription({ description: base, timeInferred: false })
    assert.equal(parsed, base, 'the parsed branch must pass the base through unchanged')
    assert.equal(inferred, `${base} ${TIME_NOTE}`)
    assert.equal(inferred.slice(0, base.length), parsed)
  })
})

describe('extractBodyText (2026-09-06 truncated-meta incident)', () => {
  // The drug-take-back-day-1 shape: og:description/meta truncate before the
  // "Time:" line, but the full text is in the Drupal body wrapper. class
  // order matches the real markup (clearfix first, field--name-body third).
  const bodyHtml = (inner) =>
    `<html><head>
      <meta property="og:description" content="Date: Saturday, April 25, 2026">
    </head><body>
      <article class="node"><div class="node__content">
      <div class="clearfix text-formatted field field--name-body field--type-text-with-summary field--label-hidden field__item">${inner}</div>
      </div></article>
    </body></html>`

  const FULL_BODY_INNER =
    '<h2>Drug Take Back Day</h2>' +
    '<p>Bring your unused medications.</p>' +
    '<ul><li><p>Date: Saturday, April 25, 2026</p></li>' +
    '<li><p>Time: 9:00 AM – 12:00 PM</p></li>' +
    '<li><p>Location: <div>Fire Station 1</div></p></li>' +
    '</ul>'

  it('returns the full body text, including the Time line the truncated meta cut off', () => {
    const html = bodyHtml(FULL_BODY_INNER)
    const body = extractBodyText(html)
    assert.ok(body, 'expected a non-null body')
    assert.match(body, /Time: 9:00 AM . 12:00 PM/)
  })

  it('finds the matching outer close even with a nested inner <div>', () => {
    // FULL_BODY_INNER has a <div>Fire Station 1</div> nested inside the <li>.
    // A lazy `</div>` match would stop there and drop everything after it —
    // in the real markup, that includes the Time line.
    const html = bodyHtml(FULL_BODY_INNER)
    const body = extractBodyText(html)
    assert.match(body, /Fire Station 1/)
    assert.match(body, /Time: 9:00 AM/, 'text after the nested inner </div> must survive')
  })

  it('is attribute-order agnostic for the field--name-body class token', () => {
    const html =
      '<article class="node"><div class="node__content">' +
      '<div data-x="1" class="field--name-body clearfix text-formatted">' +
      '<p>Time: 3:00 PM</p></div>' +
      '</div></article>'
    assert.match(extractBodyText(html), /Time: 3:00 PM/)
  })

  it('parses a real start time from the extracted body via parseTimeFromTextDetailed', () => {
    const body = extractBodyText(bodyHtml(FULL_BODY_INNER))
    assert.deepEqual(parseTimeFromTextDetailed(body), { time: '09:00:00', inferred: false })
  })

  it('returns null when the body div is absent', () => {
    assert.equal(extractBodyText('<html><body><p>No body wrapper here.</p></body></html>'), null)
  })

  it('returns null when the body div is present but empty of text', () => {
    assert.equal(
      extractBodyText('<article class="node"><div class="node__content"><div class="field field--name-body">   </div></div></article>'),
      null,
    )
  })
})

describe('detailFromHtml (2026-09-06 truncated-meta incident)', () => {
  const TRUNCATED_META =
    'Date: Saturday, April 25, 2026' // Drupal's ~380-char cut, one line short of "Time:"

  const pageWith = ({ meta = null, body = null, h1 = 'Drug Take Back Day' } = {}) => {
    const metaTag = meta
      ? `<meta property="og:description" content="${meta}">`
      : ''
    const bodyDiv = body
      ? '<article class="node"><div class="node__content">' +
        `<div class="clearfix text-formatted field field--name-body field--type-text-with-summary field--label-hidden field__item">${body}</div>` +
        '</div></article>'
      : ''
    return `<html><head>${metaTag}</head><body><h1>${h1}</h1>${bodyDiv}</body></html>`
  }

  const FULL_BODY =
    '<ul><li><p>Date: Saturday, April 25, 2026</p></li>' +
    '<li><p>Time: 9:00 AM – 12:00 PM</p></li></ul>'

  it('body + truncated meta: uses the body for both the parsed time and the stored description', () => {
    const html = pageWith({ meta: TRUNCATED_META, body: FULL_BODY })
    const detail = detailFromHtml(html)
    assert.equal(detail.timeStr, '09:00:00')
    assert.equal(detail.timeInferred, false)
    assert.match(detail.description, /Time: 9:00 AM/)
    assert.equal(detail.title, 'Drug Take Back Day')
  })

  it('meta only (no body div), entity-encoded dash: meta is HTML-decoded before parsing, so "4 &ndash; 7 p.m." now resolves to 16:00 -- a strict improvement over the old raw-meta parse, not byte-identical', () => {
    const rawMeta = 'The Riverfront Car Cruise In is held every Monday, 4 &ndash; 7 p.m.'
    const html = pageWith({ meta: rawMeta, body: null })
    const detail = detailFromHtml(html)
    assert.equal(detail.timeStr, '16:00:00')
    assert.equal(detail.timeInferred, false)
    assert.equal(detail.description, 'The Riverfront Car Cruise In is held every Monday, 4 \u2013 7 p.m.')
  })

  it('meta only (no body div), plain text dash: falls back to the meta description unchanged', () => {
    const meta = 'The Riverfront Car Cruise In is held every Monday, 4 - 7 p.m.'
    const html = pageWith({ meta, body: null })
    const detail = detailFromHtml(html)
    assert.equal(detail.timeStr, '16:00:00')
    assert.equal(detail.timeInferred, false)
    assert.equal(detail.description, meta)
  })

  it('neither body nor meta: still the sanctioned noon default with inferred true and a null description', () => {
    const html = pageWith({ meta: null, body: null })
    const detail = detailFromHtml(html)
    assert.equal(detail.timeStr, '12:00:00')
    assert.equal(detail.timeInferred, true)
    assert.equal(detail.description, null)
  })

  it('body present but time-inferred: falls back to the meta text for TIME specifically', () => {
    // Body has no parseable time, but the meta does — the composition rule
    // (`if (parsed.inferred && meta) parsed = parseTimeFromTextDetailed(meta)`)
    // must still find it, even though the stored description prefers the body.
    const noTimeBody = '<p>Family fun on the riverfront. Free admission, all welcome.</p>'
    const meta = 'Doors open 6 p.m. at the riverfront.'
    const html = pageWith({ meta, body: noTimeBody })
    const detail = detailFromHtml(html)
    assert.equal(detail.timeStr, '18:00:00')
    assert.equal(detail.timeInferred, false)
    // The stored description still prefers the body text, not the meta.
    assert.match(detail.description, /Family fun on the riverfront/)
  })
})

describe('extractBodyText / detailFromHtml — body scoped to the event node (2026-09-23 nav-text incident)', () => {
  // Real cityofcf.com order: top-nav body div, then the event node's body div,
  // then sidebar and footer body divs. The first page-wide match is the nav.
  const NAV_FIRST = fixture('city-of-cf-detail-nav-first.html')
  const NAV_RE = /\bNews\b|\bPayments\b|Report an Issue|City Services|Emergency Info|Contact Us/

  it('returns the event body, not the nav/sidebar/footer body divs', () => {
    const body = extractBodyText(NAV_FIRST)
    assert.ok(body, 'expected a non-null body')
    assert.match(body, /^Join the Mayor for a lunchtime concert/)
    assert.match(body, /Bring a chair\./, 'nested <div> inside the body survives')
    assert.match(body, /Time: 12 Noon - 1 pm/, 'text after the nested </div> survives')
    assert.doesNotMatch(body, NAV_RE)
  })

  it('detailFromHtml parses "12 Noon - 1 pm" from the event body as a real noon', () => {
    const detail = detailFromHtml(NAV_FIRST)
    assert.equal(detail.timeStr, '12:00:00')
    assert.equal(detail.timeInferred, false)
    assert.ok(!detail.description.startsWith('News'), detail.description)
    assert.doesNotMatch(detail.description, NAV_RE)
    assert.equal(detail.title, 'Lunchtime Concert')
  })

  it('falls back to div.node__content-less <article class="node">', () => {
    const html =
      '<div class="top-nav"><div class="field--name-body">News Calendar</div></div>' +
      '<article class="node node--type-event"><div class="field field--name-body"><p>Event text 7 p.m.</p></div></article>'
    assert.equal(extractBodyText(html), 'Event text 7 p.m.')
  })

  it('page whose only body divs are nav/footer: null body, meta used, never the nav text', () => {
    const html =
      '<html><head><meta property="og:description" content="Family fun on the riverfront."></head><body>' +
      '<div id="block-topnavitems" class="top-nav"><div class="clearfix field field--name-body"><a href="/news">News</a> <a href="/online-services">Payments</a></div></div>' +
      '<main><p>Event page with no node wrapper.</p></main>' +
      '<footer><div id="block-footer" class="footer"><div class="field field--name-body"><a href="/contact">Contact Us</a> 9 a.m.</div></div></footer>' +
      '</body></html>'
    assert.equal(extractBodyText(html), null)
    const detail = detailFromHtml(html)
    assert.equal(detail.description, 'Family fun on the riverfront.')
    assert.equal(detail.timeStr, '12:00:00')
    assert.equal(detail.timeInferred, true, 'the footer "9 a.m." must not be read as the event time')
  })
  it('a teaser div.node__content ABOVE the event article does not win', () => {
    const html =
      '<div class="teaser"><div class="node__content"><div class="field field--name-body">Related: Fall Fest 9 a.m.</div></div></div>' +
      '<article class="node node--type-event"><div class="node__content">' +
      '<div class="field field--name-body"><p>Event text 7 p.m.</p></div></div></article>'
    assert.equal(extractBodyText(html), 'Event text 7 p.m.')
  })

  it('a page-level div.node__content with no event article is not used', () => {
    const html = '<div class="node__content"><div class="field field--name-body">Related: Fall Fest 9 a.m.</div></div>'
    assert.equal(extractBodyText(html), null)
  })

  it('data-class="node__content" is not a class attribute', () => {
    const html =
      '<article class="node node--type-event">' +
      '<div data-class="node__content" class="promo"><div class="field field--name-body">Promo 9 a.m.</div></div>' +
      '<div class="node__content"><div class="field field--name-body"><p>Event text 7 p.m.</p></div></div></article>'
    assert.equal(extractBodyText(html), 'Event text 7 p.m.')
    assert.equal(
      extractBodyText('<article data-class="node"><div class="field field--name-body">Nav 9 a.m.</div></article>'),
      null,
    )
  })
})

describe('parseTimeFromTextDetailed — "noon" is a clock time (2026-09-23)', () => {
  for (const text of ['Time: 12 Noon - 1 pm', '12 noon to 1 p.m.', 'Noon \u2013 1 p.m.', 'Noon - 1 pm', 'Lunch at noon']) {
    it(`"${text}" → 12:00, not inferred`, () => {
      assert.deepEqual(parseTimeFromTextDetailed(text), { time: '12:00:00', inferred: false })
    })
  }

  it('"afternoon tea" is not noon: still the inferred default', () => {
    assert.deepEqual(parseTimeFromTextDetailed('Join us for afternoon tea'), { time: '12:00:00', inferred: true })
  })

  for (const text of ['12:00 noon - 1:00 pm', 'Noon to 3']) {
    it(`"${text}" → 12:00, not inferred`, () => {
      assert.deepEqual(parseTimeFromTextDetailed(text), { time: '12:00:00', inferred: false })
    })
  }

  it('"noontime" is not rewritten: still the inferred default', () => {
    assert.deepEqual(parseTimeFromTextDetailed('A noontime stroll'), { time: '12:00:00', inferred: true })
  })

  it('"High Noon" is a proper noun, not a clock time', () => {
    assert.deepEqual(parseTimeFromTextDetailed('High Noon Saloon tribute, doors 7 p.m.'), { time: '19:00:00', inferred: false })
  })

  it('"Doors 7 p.m." is unchanged', () => {
    assert.deepEqual(parseTimeFromTextDetailed('Doors 7 p.m.'), { time: '19:00:00', inferred: false })
  })
})

describe('planReinstatement — undo only our own retirement of a re-listed event', () => {
  const stamp = (by, extra = {}) => ({ ...extra, status: { at: '2026-11-01T00:00:00Z', by, reason: 'x' } })
  const row = (over = {}) => ({
    id: 1, source_id: 'cruise-in-2026-11-30', status: 'cancelled',
    manual_overrides: stamp(RETIREMENT_STAMP_BY), ...over,
  })
  const resolved = new Set(['cruise-in-2026-11-30'])
  const plan = (rows) => planReinstatement({ rows, resolvedSourceIds: resolved })

  it('reinstates a re-listed row carrying our own stamp (positive case)', () => {
    const out = plan([row()])
    assert.equal(out.examined, 1)
    assert.deepEqual(out.reinstate, [{ id: 1, source_id: 'cruise-in-2026-11-30', manual_overrides: null }])
  })

  it('leaves a human pin untouched', () => {
    assert.deepEqual(plan([row({ manual_overrides: stamp('jane@example.org') })]).reinstate, [])
  })

  it('leaves a nightly-data-pipeline-* pin untouched', () => {
    assert.deepEqual(plan([row({ manual_overrides: stamp('nightly-data-pipeline-2026-11-06') })]).reinstate, [])
  })

  it("leaves another scraper's retirement stamp untouched", () => {
    assert.deepEqual(plan([row({ manual_overrides: stamp('scrape-jillys:retirement') })]).reinstate, [])
  })

  it('keeps a stamped row cancelled when the source did not re-list it', () => {
    assert.deepEqual(plan([row({ source_id: 'cruise-in-2026-12-07' })]).reinstate, [])
  })

  it('ignores stamped rows whose status is not cancelled', () => {
    assert.deepEqual(plan([row({ status: 'published' }), row({ status: 'pending_review' })]).reinstate, [])
  })

  it('removes only status and keeps other override keys', () => {
    const out = plan([row({ manual_overrides: stamp(RETIREMENT_STAMP_BY, { title: 'Pinned', venue_id: 7 }) })])
    assert.deepEqual(out.reinstate[0].manual_overrides, { title: 'Pinned', venue_id: 7 })
  })

  it('does not mutate the input row', () => {
    const r = row({ manual_overrides: stamp(RETIREMENT_STAMP_BY, { title: 'Pinned' }) })
    plan([r])
    assert.equal(r.manual_overrides.status.by, RETIREMENT_STAMP_BY)
  })

  it('treats null / non-object manual_overrides as not qualified, without throwing', () => {
    for (const mo of [null, undefined, 'status', 42, [], { status: null }, { status: 'cancelled' }]) {
      assert.deepEqual(plan([row({ manual_overrides: mo })]).reinstate, [], `manual_overrides=${JSON.stringify(mo)}`)
    }
  })

  it('returns null manual_overrides when the bag is empty after removal', () => {
    assert.equal(plan([row()]).reinstate[0].manual_overrides, null)
  })

  it('tolerates missing/garbage input', () => {
    assert.deepEqual(planReinstatement({}), { reinstate: [], examined: 0 })
    assert.deepEqual(planReinstatement({ rows: [null], resolvedSourceIds: resolved }).reinstate, [])
  })
})

describe('runHealthNote — a degraded run says so in scraper_runs (2026-12-08)', () => {
  const healthy = { yearViewOk: true, dayViewFailures: 0, truncated: false }

  it('returns null for a fully healthy run', () => {
    assert.equal(runHealthNote(healthy), null)
  })

  it('names the failed year(s) when a year view failed', () => {
    const note = runHealthNote({ yearViewOk: false, failedYears: [2026], dayViewFailures: 0, truncated: false })
    assert.match(note, /^degraded: /)
    assert.match(note, /2026/)
    assert.match(note, /year view\(s\) failed: 2026/)
  })

  it('reports day-view failures', () => {
    const note = runHealthNote({ ...healthy, dayViewFailures: 3 })
    assert.match(note, /^degraded: /)
    assert.match(note, /3 day view\(s\) failed/)
  })

  it('reports fetch-cap truncation', () => {
    const note = runHealthNote({ ...healthy, truncated: true })
    assert.match(note, /^degraded: /)
    assert.match(note, /day-fetch cap truncated/)
  })

  it('joins every applicable part with "; "', () => {
    const note = runHealthNote({ yearViewOk: false, failedYears: [2026, 2027], dayViewFailures: 2, truncated: true })
    assert.equal(note, 'degraded: year view(s) failed: 2026, 2027; 2 day view(s) failed; day-fetch cap truncated')
  })

  it('says "unknown" when the year view failed but no years were recorded', () => {
    assert.match(runHealthNote({ yearViewOk: false, failedYears: [] }), /year view\(s\) failed: unknown/)
    assert.match(runHealthNote({ yearViewOk: false }), /year view\(s\) failed: unknown/)
  })
})

describe('isRetryableFetchError — year-view retry only for transient failures', () => {
  it('retries network errors and timeouts (no HTTP status)', () => {
    assert.equal(isRetryableFetchError(new TypeError('fetch failed')), true)
    assert.equal(isRetryableFetchError(Object.assign(new Error('timeout'), { name: 'TimeoutError' })), true)
  })

  it('retries HTTP 5xx and 429', () => {
    for (const status of [500, 502, 503, 504, 429]) {
      assert.equal(isRetryableFetchError(Object.assign(new Error('x'), { status })), true, String(status))
    }
  })

  it('does not retry other 4xx', () => {
    for (const status of [400, 401, 403, 404, 410]) {
      assert.equal(isRetryableFetchError(Object.assign(new Error('x'), { status })), false, String(status))
    }
  })
})
