/**test-downtown-akron.js*/
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

process.env.VITE_SUPABASE_URL = 'https://dummy.supabase.co'
process.env.SUPABASE_SERVICE_ROLE_KEY = 'dummy-key'

import { F1, F2, CALENDAR_HTML } from './fixtures/downtown-akron-events.js'
import { LATE_EDT, LATE_EST, LATE_EDT_TODAY, LATE_EST_TODAY } from './fixtures/late-night-clocks.js'
import {
  parseCalendarHtml,
  parseTime,
  parseTimeRange,
  computeEndAt,
  reconstructDate,
  resolveStart,
  resolveCardTime,
  filterFutureEvents,
  directlyScrapedVenue,
  directlyScrapedTitle,
  parseDetailPage,
  crawlOutcome,
  partialCrawlNote,
} from '../scrape-downtown-akron.js'
import { easternTodayIso } from '../lib/normalize.js'
// The real note text and the real appender — never a local copy. The digest
// subtracts this exact string before scoring description length.
import { withDateOnlyTimeNote, DATE_ONLY_TIME_NOTE } from '../lib/ics.js'

// The bug: at 11pm ET the UTC calendar date is already tomorrow, so both the
// year-rollover heuristic and the past-event filter treated today as past.
describe('Downtown Akron: late-evening ET runs keep today\'s events', () => {
  it('reconstructDate does not roll today into next year (EDT)', () => {
    assert.equal(reconstructDate('15', 'Jul', LATE_EDT), '2026-07-15')  // not 2027-07-15
  })

  it('reconstructDate does not roll today into next year (EST)', () => {
    assert.equal(reconstructDate('15', 'Jan', LATE_EST), '2026-01-15')  // not 2027-01-15
  })

  it('reconstructDate still rolls a genuinely past month/day forward', () => {
    assert.equal(reconstructDate('14', 'Jul', LATE_EDT), '2027-07-14')
  })

  it('filterFutureEvents keeps today and drops yesterday', () => {
    const rows = [
      { slug: 'yesterday', dateStr: '2026-07-14' },
      { slug: 'today',     dateStr: '2026-07-15' },
      { slug: 'tomorrow',  dateStr: '2026-07-16' },
    ]
    const today = easternTodayIso(LATE_EDT)
    assert.equal(today, LATE_EDT_TODAY)
    assert.deepEqual(filterFutureEvents(rows, today).map((r) => r.slug), ['today', 'tomorrow'])
  })

  it('filterFutureEvents keeps today in winter too', () => {
    const rows = [{ slug: 'today', dateStr: '2026-01-15' }, { slug: 'yesterday', dateStr: '2026-01-14' }]
    assert.equal(easternTodayIso(LATE_EST), LATE_EST_TODAY)
    assert.deepEqual(filterFutureEvents(rows, easternTodayIso(LATE_EST)).map((r) => r.slug), ['today'])
  })

  it('end-to-end: a card dated today survives the calendar parse', () => {
    // The shipped fixture plus one card for "today" in Eastern terms.
    const todayCard = `
      <a href="/event/opens-tonight" class="event-card">
        <div class="title">Opens Tonight</div>
        <div class="time">7pm</div>
        <div class="venue">Musica</div>
        <div class="dow">Wednesday</div><div class="day">15</div><div class="mon">Jul</div>
      </a>`
    const events = parseCalendarHtml(CALENDAR_HTML + todayCard, LATE_EDT)
    const tonight = events.find((e) => e.slug === 'opens-tonight')
    assert.ok(tonight, 'today\'s card must parse')
    assert.equal(tonight.dateStr, '2026-07-15')   // not 2027-07-15
    assert.equal(tonight.timeStr, '19:00:00')

    const future = filterFutureEvents(events, easternTodayIso(LATE_EDT))
    assert.ok(future.some((e) => e.slug === 'opens-tonight'), 'and must survive the past-filter')
  })
})

describe('Downtown Akron: detail-page parser (description + image)', () => {
  const DETAIL = `
    <div class="col-lg-6 padding-bottom">
      <h2>Location</h2>
      <p><a href="/go/akronym-biergarten">Akronym Biergarten</a><br>11 S Main St</p>
      <p><a href="https://facebook.com/x">visit website</a></p>
      <h2>Details</h2>
      <p>We&rsquo;re throwing a party on Main Street with a local-favorite band, GHOST SLIME!</p>
      <p>Stop by around 6:30 on the 4th for an awesome show and a cold beer.</p>
    </div>
    <div class="owl-item"><img src="https://ctycms.com/oh-akron/akron-logo-filter.svg"></div>
    <div class="owl-item"><img src="https://img.ctykit.com/cdn/oh-akron/images/tr:w-900/733095582-x.jpg" alt=""></div>
    <div class="footer">Downtown Akron Partnership<br>Greystone Hall<br>103 S. High St.</div>`

  const { description, imageUrl } = parseDetailPage(DETAIL)

  it('pulls the Details description, entity-decoded', () => {
    assert.match(description, /GHOST SLIME/)
    assert.match(description, /Stop by around 6:30/)
    assert.match(description, /We['’]re throwing/)      // &rsquo; decoded
  })
  it('excludes the Location section and boilerplate', () => {
    assert.ok(!/Akronym Biergarten/.test(description))  // Location sits above Details
    assert.ok(!/visit website/i.test(description))
    assert.ok(!/Greystone Hall/.test(description))      // footer cut
  })
  it('grabs the ctykit poster (not the logo svg)', () => {
    assert.equal(imageUrl, 'https://img.ctykit.com/cdn/oh-akron/images/tr:w-900/733095582-x.jpg')
  })
  it('returns nulls when there is no Details section', () => {
    assert.deepEqual(parseDetailPage('<div><h2>Location</h2><p>x</p></div>'),
      { description: null, imageUrl: null })
  })
})

describe('Downtown Akron: time parsing', () => {
  it('extracts the start time from am/pm strings', () => {
    assert.equal(parseTime(F1.time), F1.exp)
    assert.equal(parseTime(F2.time), F2.exp)
  })
  it('takes the start of a time range', () => {
    assert.equal(parseTime('12pm - 8pm'), '12:00:00')
  })
  it('returns null for missing input (no fabricated noon)', () => {
    assert.equal(parseTime(null), null)
  })
  it('returns null for unparseable input (no fabricated noon)', () => {
    assert.equal(parseTime('no clock here'), null)
  })
})

describe('Downtown Akron: time-range parsing (end times)', () => {
  it('splits "12pm - 3pm" into start and end', () => {
    assert.deepEqual(parseTimeRange('12pm - 3pm'), { startTime: '12:00:00', endTime: '15:00:00' })
  })
  it('handles dotted meridiems: "2 p.m. - 11 p.m."', () => {
    assert.deepEqual(parseTimeRange('2 p.m. - 11 p.m.'), { startTime: '14:00:00', endTime: '23:00:00' })
  })
  it('parses an overnight range as-is: "9 p.m. - 1 a.m."', () => {
    assert.deepEqual(parseTimeRange('9 p.m. - 1 a.m.'), { startTime: '21:00:00', endTime: '01:00:00' })
  })
  it('accepts "noon" as a start: "noon - 3 p.m."', () => {
    assert.deepEqual(parseTimeRange('noon - 3 p.m.'), { startTime: '12:00:00', endTime: '15:00:00' })
  })
  it('accepts en-dash and "to" separators', () => {
    assert.deepEqual(parseTimeRange('7 p.m. \u2013 9 p.m.'), { startTime: '19:00:00', endTime: '21:00:00' })
    assert.deepEqual(parseTimeRange('7 p.m. to 9 p.m.'),      { startTime: '19:00:00', endTime: '21:00:00' })
  })
  it('a lone time has no end', () => {
    assert.deepEqual(parseTimeRange('7:30 p.m.'), { startTime: '19:30:00', endTime: null })
  })
  it('never guesses an end whose meridiem is only implied ("12 - 3pm")', () => {
    assert.equal(parseTimeRange('12 - 3pm').endTime, null)
  })
  it('garbage yields both null', () => {
    assert.deepEqual(parseTimeRange('no clock here'), { startTime: null, endTime: null })
    assert.deepEqual(parseTimeRange(null),            { startTime: null, endTime: null })
  })
  it('parseTime is the start half of parseTimeRange', () => {
    assert.equal(parseTime('2 p.m. - 11 p.m.'), '14:00:00')
  })

  it('a ranged fixture card carries endTimeStr; a single-time card does not', () => {
    const events = parseCalendarHtml(CALENDAR_HTML, LATE_EDT)
    const cc = events.find(e => e.slug === 'casual-commander-days-1')
    assert.equal(cc.timeStr,    '12:00:00')
    assert.equal(cc.endTimeStr, '20:00:00')
    const s = events.find(e => e.slug === 'sketchbook-social')
    assert.equal(s.timeStr,    '18:00:00')
    assert.equal(s.endTimeStr, null)
  })

  it('computeEndAt: same-day range ends on the same date (Eastern)', () => {
    assert.equal(computeEndAt('2026-07-31', '12:00:00', '15:00:00'), '2026-07-31T19:00:00.000Z')
  })
  it('computeEndAt: an end before the start rolls to the next day', () => {
    assert.equal(computeEndAt('2026-07-31', '21:00:00', '01:00:00'), '2026-08-01T05:00:00.000Z')
    assert.equal(computeEndAt('2026-12-31', '21:00:00', '01:00:00'), '2027-01-01T06:00:00.000Z')  // EST, year boundary
  })
  it('computeEndAt: an end equal to the start is null, not a 24-hour event', () => {
    assert.deepEqual(parseTimeRange('8 p.m. - 8 p.m.'), { startTime: '20:00:00', endTime: '20:00:00' })
    assert.equal(computeEndAt('2026-07-31', '20:00:00', '20:00:00'), null)
  })
  it('computeEndAt: an overnight roll across DST spring-forward lands on the real ET wall clock', () => {
    // 2026-03-08 02:00 ET does not exist; easternToIso resolves it to 07:00Z (EDT).
    assert.equal(computeEndAt('2026-03-07', '23:00:00', '02:00:00'), '2026-03-08T07:00:00.000Z')
  })
  it('the processEvents end_at gate: a timeSynthesized card\'s row gets end_at === null', () => {
    // Mirrors the exact expression in processEvents (which needs Supabase, so
    // it is not called here): resolveStart -> timeSynthesized -> end_at.
    const events = parseCalendarHtml(CALENDAR_HTML, LATE_EDT)
    const t = events.find(e => e.slug === 'all-day-art-walk')
    const { startAt, timeSynthesized } = resolveStart(t.dateStr, t.timeStr)
    assert.ok(startAt)
    assert.equal(timeSynthesized, true)
    const endAt = timeSynthesized ? null : computeEndAt(t.dateStr, t.timeStr, t.endTimeStr)
    assert.equal(endAt, null)
    // And even if a stray endTimeStr leaked onto a timeless card, the gate still wins.
    const leaked = timeSynthesized ? null : computeEndAt(t.dateStr, t.timeStr, '15:00:00')
    assert.equal(leaked, null)
  })
  it('a clock time inside the title never becomes the card\'s time or end time', () => {
    const titled = `
      <a href="/event/noon-tunes-live" class="event-card">
        <div class="title">Noon Tunes \u2013 Live at 6 p.m.</div>
        <div class="time">12 p.m. - 2 p.m.</div>
        <div class="venue">Musica</div>
        <div class="dow">Wednesday</div><div class="day">15</div><div class="mon">Jul</div>
      </a>
      <a href="/event/noon-tunes-timeless" class="event-card">
        <div class="title">Noon Tunes \u2013 Live at 6 p.m.</div>
        <div class="venue">Musica</div>
        <div class="dow">Wednesday</div><div class="day">15</div><div class="mon">Jul</div>
      </a>`
    const events = parseCalendarHtml(titled, LATE_EDT)
    const timed = events.find(e => e.slug === 'noon-tunes-live')
    assert.ok(timed)
    assert.equal(timed.title,      'Noon Tunes \u2013 Live at 6 p.m.')
    assert.equal(timed.timeStr,    '12:00:00')   // from the time part, not "noon"/"6 p.m." in the title
    assert.equal(timed.endTimeStr, '14:00:00')
    assert.equal(timed.venueName,  'Musica')
    const timeless = events.find(e => e.slug === 'noon-tunes-timeless')
    assert.ok(timeless)
    assert.equal(timeless.timeStr,    null)      // title alone yields no clock
    assert.equal(timeless.endTimeStr, null)
    assert.equal(timeless.venueName,  'Musica')
  })
  it('computeEndAt: a timeless (noon-default) card keeps end_at null', () => {
    const events = parseCalendarHtml(CALENDAR_HTML, LATE_EDT)
    const t = events.find(e => e.slug === 'all-day-art-walk')
    assert.equal(t.endTimeStr, null)
    assert.equal(computeEndAt(t.dateStr, t.timeStr, t.endTimeStr), null)
    // Even a stray end time cannot anchor to a synthesized start.
    assert.equal(computeEndAt('2026-07-31', null, '15:00:00'), null)
    assert.equal(computeEndAt('2026-07-31', '12:00:00', null), null)
  })
})

describe('Downtown Akron: the noon default is disclosed, never silent', () => {
  // SANCTIONED-DEFAULT-TIME. parseTime still refuses to fabricate a clock time
  // (the two nulls above are unchanged); the noon substitution now happens one
  // layer down, in resolveStart, where it can be disclosed. Midnight was the
  // old behaviour and it dropped timeless rows out of every feed at 00:00:01
  // on their own morning.

  it('synthesized: a timeless card lands at noon ET and is marked as invented', () => {
    const { startAt, timeSynthesized } = resolveStart('2026-07-31', parseTime(null))
    assert.equal(timeSynthesized, true, 'timeSynthesized drives BOTH the note and needs_review')
    // Noon EDT = 16:00Z, NOT the 04:00Z midnight this used to store.
    assert.equal(startAt, '2026-07-31T16:00:00.000Z')
  })

  it('synthesized: notes the description exactly once, leaves a null one alone', () => {
    const { timeSynthesized } = resolveStart('2026-07-31', null)
    const base = 'A self-guided walk through the Northside galleries.'
    const stored = timeSynthesized ? withDateOnlyTimeNote(base) : base
    assert.ok(stored.endsWith(DATE_ONLY_TIME_NOTE), 'note must be the final clause')
    assert.equal(stored.split(DATE_ONLY_TIME_NOTE).length - 1, 1)
    // Re-scraping must not stack the sentence.
    assert.equal(withDateOnlyTimeNote(stored).split(DATE_ONLY_TIME_NOTE).length - 1, 1)
    // No prose = no note; needs_review is the whole audit trail for those rows.
    assert.equal(withDateOnlyTimeNote(null), null)
  })

  it('parsed: a literal "midnight" card keeps 00:00 and gets no disclosure', () => {
    // The regression this guards: gating on the resulting timestamp instead of
    // on the absent time would call a real midnight card "timeless" and both
    // note it and flag it. DAP genuinely lists New Year's-style midnight cards.
    const { startAt, timeSynthesized } = resolveStart('2026-07-31', parseTime('midnight'))
    assert.equal(timeSynthesized, false)
    assert.equal(startAt, '2026-07-31T04:00:00.000Z')  // midnight EDT
    const base = 'Ring it in at the lock.'
    assert.ok(!(timeSynthesized ? withDateOnlyTimeNote(base) : base).includes(DATE_ONLY_TIME_NOTE))
  })

  it('parsed: an ordinary timed card is untouched', () => {
    const { startAt, timeSynthesized } = resolveStart('2026-07-31', parseTime('7:30 p.m.'))
    assert.equal(timeSynthesized, false)
    assert.equal(startAt, '2026-07-31T23:30:00.000Z')
  })

  it('the real timeless fixture card routes through the noon default', () => {
    // End-to-end over the captured calendar HTML: parseCalendarHtml still
    // hands back timeStr === null (asserted below in venue parsing), and
    // resolveStart is what turns that into a disclosed noon.
    const events = parseCalendarHtml(CALENDAR_HTML, LATE_EDT)
    const timeless = events.find(e => e.slug === 'all-day-art-walk')
    assert.ok(timeless, 'timeless card parsed')
    const { startAt, timeSynthesized } = resolveStart(timeless.dateStr, timeless.timeStr)
    assert.equal(timeSynthesized, true)
    assert.ok(startAt.endsWith('T16:00:00.000Z'), `expected noon EDT, got ${startAt}`)
  })
})

describe('Downtown Akron: timeless cards read their time from detail-page prose', () => {
  // Lock 3 "College ID Thursdays": the card has no time div, the detail page
  // says "Every Thursday from 3-9 pm". It used to land at a disclosed noon.
  const timeless = { dateStr: '2026-12-10', timeStr: null, endTimeStr: null }
  const DETAIL_HTML = '<h2>Details</h2><p>Every Thursday from 3-9 pm, show your college ID ' +
    'for discounted skating at Lock 3.</p><p>Visit Website</p><footer>Greystone Hall</footer>'

  it('"Every Thursday from 3-9 pm" -> 15:00-21:00, detail, real (not synthesized)', () => {
    const { description } = parseDetailPage(DETAIL_HTML)
    const t = resolveCardTime(timeless, description)
    assert.deepEqual(t, { timeStr: '15:00:00', endTimeStr: '21:00:00', timeSource: 'detail' })
    const { startAt, timeSynthesized } = resolveStart(timeless.dateStr, t.timeStr)
    assert.equal(startAt, '2026-12-10T20:00:00.000Z')  // 3 pm EST
    assert.equal(timeSynthesized, false)
    assert.equal(computeEndAt(timeless.dateStr, t.timeStr, t.endTimeStr), '2026-12-11T02:00:00.000Z')
    // Same expression processEvents uses: a prose-derived time gets no note.
    const stored = timeSynthesized ? withDateOnlyTimeNote(description) : description
    assert.ok(!stored.includes(DATE_ONLY_TIME_NOTE))
  })

  const matches = [
    ['Open 11-2 pm', '11:00:00', '14:00:00'],
    ['Live music from 7:30 - 10 p.m. on the patio.', '19:30:00', '22:00:00'],
    ['Doors open at 6 p.m. The show starts at 8 p.m.', '20:00:00', null],
  ]
  for (const [text, start, end] of matches) {
    it(`matches: ${JSON.stringify(text)}`, () => {
      assert.deepEqual(resolveCardTime(timeless, text), { timeStr: start, endTimeStr: end, timeSource: 'detail' })
    })
  }

  const declines = [
    'For ages 3-9', 'Dec 12-14', '$5-10 at the door', 'Call 330-375-2835', 'Room 245',
    'doors 6pm, show 8pm', '6:30am registration, 8am race', null, '',
  ]
  for (const text of declines) {
    it(`declines: ${JSON.stringify(text)} -> noon default path`, () => {
      const t = resolveCardTime(timeless, text)
      assert.deepEqual(t, { timeStr: null, endTimeStr: null, timeSource: null })
      assert.equal(resolveStart(timeless.dateStr, t.timeStr).timeSynthesized, true)
    })
  }

  it('the card time wins; prose is never consulted', () => {
    const carded = { dateStr: '2026-12-10', timeStr: '19:00:00', endTimeStr: null }
    assert.deepEqual(resolveCardTime(carded, 'Every Thursday from 3-9 pm'),
      { timeStr: '19:00:00', endTimeStr: null, timeSource: 'card' })
  })

  it('regression: the card-time parser still refuses "3-9 pm" (no start meridiem)', () => {
    assert.equal(parseTimeRange('3-9 pm').startTime, null)
  })
})

describe('Downtown Akron: venue parsing', () => {
  const events = parseCalendarHtml(CALENDAR_HTML, LATE_EDT)

  it('parses all three event cards', () => {
    assert.equal(events.length, 3)
  })

  it('captures a venue that contains "am" (regression: "Full Grip Games")', () => {
    // The old detector excluded any part matching /(?:a.?m.?|p.?m.?)/i, so the
    // "am" inside "Games" dropped the venue and left it null.
    const cc = events.find(e => e.slug === 'casual-commander-days-1')
    assert.ok(cc, 'Casual Commander card parsed')
    assert.equal(cc.venueName, 'Full Grip Games')
    assert.equal(cc.timeStr, '12:00:00')
    assert.ok(cc.dateStr.endsWith('-06-30'), `expected Jun 30, got ${cc.dateStr}`)
  })

  it('captures a normal venue', () => {
    const s = events.find(e => e.slug === 'sketchbook-social')
    assert.equal(s.venueName, 'Akron Art Museum')
  })

  it('leaves timeStr null when the card has no time div (no fabricated noon)', () => {
    const t = events.find(e => e.slug === 'all-day-art-walk')
    assert.ok(t, 'timeless card parsed')
    assert.equal(t.timeStr, null)
    assert.equal(t.venueName, 'Akron Soul Train')
  })
})

describe('Downtown Akron: directly-scraped venue suppression', () => {
  it('flags venues with verified-complete direct coverage', () => {
    assert.equal(directlyScrapedVenue('Full Grip Games'), 'full_grip_games')
    assert.equal(directlyScrapedVenue('full grip games'), 'full_grip_games')
    assert.equal(directlyScrapedVenue('BLU Jazz+'), 'blu_jazz')
    assert.equal(directlyScrapedVenue("Akron Children's Museum"), 'akron_childrens_museum')
    assert.equal(directlyScrapedVenue('The Nightlight'), 'nightlight_cinema')
    assert.equal(directlyScrapedVenue('The Nightlight Cinema'), 'nightlight_cinema')
  })

  it('does not flag venues that carry unique DAP content', () => {
    // Art Museum lists exhibitions the direct scraper lacks; Soul Train, Musica,
    // and Jilly's all have DAP-only events — must stay.
    assert.equal(directlyScrapedVenue('Akron Art Museum'), null)
    assert.equal(directlyScrapedVenue('Akron Soul Train'), null)
    assert.equal(directlyScrapedVenue('Musica'), null)
    assert.equal(directlyScrapedVenue(null), null)
  })

  it('removes the Full Grip event when filtering a parsed batch', () => {
    const events  = parseCalendarHtml(CALENDAR_HTML, LATE_EDT)
    const visible = events.filter(e => !directlyScrapedVenue(e.venueName))
    assert.equal(visible.length, 2)
    assert.deepEqual(visible.map(e => e.slug).sort(), ['all-day-art-walk', 'sketchbook-social'])
  })
})

describe('Downtown Akron: directly-scraped title suppression', () => {
  it('flags RubberDucks home games (owned by the rubberducks feed, often venue-less on DAP)', () => {
    assert.equal(directlyScrapedTitle('Akron RubberDucks vs Erie SeaWolves'), 'rubberducks')
    assert.equal(directlyScrapedTitle('RubberDucks vs. Chesapeake Baysox'), 'rubberducks')
  })

  it('leaves DAP-only RubberDucks promos alone', () => {
    assert.equal(directlyScrapedTitle('Win RubberDucks Tickets at the Lockview'), null)
    assert.equal(directlyScrapedTitle(null), null)
  })
})

// 2026-07-27 incident: all three month-page fetches failed upstream, the
// per-URL try/catch swallowed every failure into console.warn, future.length
// landed on 0, and logUpsertResult defaulted to status 'success' — a silent
// zero-yield run that looked healthy in scraper_runs. crawlOutcome is the
// pure decision function that closes that gap; these tests cover all three
// branches without a live run.
describe('Downtown Akron: crawlOutcome (zero-yield guard)', () => {
  it('throws-worthy "unreachable" when every page fetch failed', () => {
    const outcome = crawlOutcome({ pagesAttempted: 3, pagesOk: 0, futureCount: 0 })
    assert.equal(outcome.kind, 'unreachable')
    assert.match(outcome.message, /unreachable/i)
    assert.match(outcome.message, /0 of 3/)
  })

  it('defaults missing params to 0 rather than treating undefined as healthy (exported API)', () => {
    // undefined === 0 is false, so without defaults this would fall through
    // to the 'ok' branch — silently swallowing a malformed call.
    const outcome = crawlOutcome({})
    assert.equal(outcome.kind, 'unreachable')
    assert.equal(crawlOutcome().kind, 'unreachable')
  })

  it('"zero-yield" when pages fetched but nothing future parsed (parser regression)', () => {
    const outcome = crawlOutcome({ pagesAttempted: 3, pagesOk: 2, futureCount: 0 })
    assert.equal(outcome.kind, 'zero-yield')
    assert.match(outcome.message, /2\/3 pages/)
    assert.match(outcome.message, /0 future events/)
    assert.match(outcome.message, /markup may have changed/i)
  })

  it('"ok" for a healthy run (pages fetched, future events found)', () => {
    const outcome = crawlOutcome({ pagesAttempted: 3, pagesOk: 3, futureCount: 76 })
    assert.equal(outcome.kind, 'ok')
    assert.equal(outcome.message, undefined)
  })

  it('"unreachable" wins even if futureCount is somehow nonzero (defensive)', () => {
    // pagesOk === 0 should never coexist with a nonzero futureCount in
    // practice, but the branch order must still prioritize "site unreachable"
    // since that's the more actionable diagnosis.
    const outcome = crawlOutcome({ pagesAttempted: 3, pagesOk: 0, futureCount: 5 })
    assert.equal(outcome.kind, 'unreachable')
  })

  // Code review MAJOR 1: pagesOk must count a page as "reached" once the fetch
  // succeeds, even if the parser then throws on every page (a markup-overhaul
  // break). Before the fix, pagesOk incremented AFTER parseCalendarHtml, so a
  // parser exception on every page left pagesOk === 0 and crawlOutcome
  // reported 'unreachable' ("the site blocked us") instead of 'zero-yield'
  // ("the parser broke") — the wrong diagnosis and the wrong remediation path.
  it('reports "zero-yield", not "unreachable", when every page fetched OK but the parser found nothing', () => {
    // pagesOk === pagesAttempted models "every fetch succeeded" — which is
    // exactly what main()'s loop now records even when parseCalendarHtml
    // throws on every page, because pagesOk++ runs before the parse call.
    const outcome = crawlOutcome({ pagesAttempted: 3, pagesOk: 3, futureCount: 0 })
    assert.equal(outcome.kind, 'zero-yield')
    assert.match(outcome.message, /3\/3 pages/)
    assert.match(outcome.message, /markup may have changed/i)
  })

  it('mirrors main()\'s per-URL loop: a parse exception on every page still leaves pagesOk at pagesAttempted', () => {
    // Reproduces the shape of main()'s try/catch (fetch succeeds → pagesOk++
    // → parse call, which may throw → caught and swallowed) using the real
    // parseCalendarHtml, so this exercises actual throwing behavior rather
    // than just asserting on hand-picked crawlOutcome inputs.
    const urls = ['a', 'b', 'c']
    let pagesOk = 0
    for (const _url of urls) {
      try {
        const html = undefined // stands in for markup the parser can't handle
        pagesOk++              // must happen before the parse call, per the fix
        parseCalendarHtml(html, LATE_EDT) // throws (html.matchAll on undefined)
      } catch { /* swallowed, same as main() */ }
    }
    assert.equal(pagesOk, 3)
    const outcome = crawlOutcome({ pagesAttempted: urls.length, pagesOk, futureCount: 0 })
    assert.equal(outcome.kind, 'zero-yield')
  })
})

// Code review MAJOR 2: a partial crawl failure (some month pages fetched,
// some didn't) still reports crawlOutcome 'ok' as long as at least one page
// worked and at least one future event came out — which is correct, but it
// used to be completely invisible: logUpsertResult's success call carried no
// record that N of M pages failed, so a ~2/3 yield drop still looked green.
// partialCrawlNote is the pure helper that turns that into errorMessage
// provenance on the success log row without changing status.
describe('Downtown Akron: partialCrawlNote (partial-failure provenance)', () => {
  it('returns a "N/M pages failed" note when some pages failed', () => {
    assert.equal(partialCrawlNote(1, 3), '2/3 pages failed')
  })

  it('returns null when every page succeeded (nothing to report)', () => {
    assert.equal(partialCrawlNote(3, 3), null)
  })

  it('returns null when pagesOk somehow exceeds pagesAttempted (defensive)', () => {
    assert.equal(partialCrawlNote(4, 3), null)
  })
})

describe('Downtown Akron: parseCalendarHtml guard — no /event/ links', () => {
  it('returns [] for HTML with no /event/ links at all (site markup overhaul)', () => {
    const html = `<div class="calendar"><p>No events this month.</p></div>`
    assert.deepEqual(parseCalendarHtml(html, LATE_EDT), [])
  })

  it('returns [] for an empty string', () => {
    assert.deepEqual(parseCalendarHtml('', LATE_EDT), [])
  })
})

describe('Downtown Akron: parseCalendarHtml round-trips line-broken AND single-line markup', () => {
  // Real ctycms output varies between a pretty-printed, line-broken card and a
  // single-line minified one (see the 2026-07 markup-shift regressions on
  // other ctycms/CivicPlus sources). The parser splits on tag boundaries, not
  // on literal newlines, so both forms must yield identical results.
  const singleLine = CALENDAR_HTML.replace(/\r?\n\s*/g, '')

  for (const [label, html] of [['line-broken', CALENDAR_HTML], ['single-line', singleLine]]) {
    it(`parses all three cards — ${label}`, () => {
      const events = parseCalendarHtml(html, LATE_EDT)
      assert.equal(events.length, 3)
      assert.deepEqual(events.map((e) => e.slug).sort(), [
        'all-day-art-walk', 'casual-commander-days-1', 'sketchbook-social',
      ])
    })
  }

  it('produces identical parsed output for both forms', () => {
    const lineBroken = parseCalendarHtml(CALENDAR_HTML, LATE_EDT)
    const oneLine    = parseCalendarHtml(singleLine, LATE_EDT)
    assert.deepEqual(oneLine, lineBroken)
  })
})
