/**
 * test-all-fired-up.js
 *
 * Unit tests for the All Fired Up Akron scraper's pure parsers, against real
 * captured Occasion markup. Load-bearing logic: (1) the stack card parser,
 * (2) year resolution from the data-id (the visible label has no year),
 * (3) the detail-page parser (description/price/address), and (4) buildRow's
 * non-event filter + Summit gate + UTC time.
 *
 * Fixtures: real markup captured 2026-09-05.
 *
 * Run:  node --test scripts/tests/test-all-fired-up.js
 */

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

process.env.VITE_SUPABASE_URL         = process.env.VITE_SUPABASE_URL         || 'https://dummy.supabase.co'
process.env.SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || 'dummy-key'

import {
  SOURCE_KEY,
  parseStackHtml,
  resolveCardDate,
  startIsoFromDataId,
  parseStartTime,
  parseEndTime,
  isNonEvent,
  parseDetail,
  buildRow,
  mapTags,
  parseLoadMoreHref,
  collectStackPages,
  MAX_STACK_PAGES,
  STACK_URL,
} from '../scrape-all-fired-up.js'
import { easternToIso } from '../lib/normalize.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const fx = (name) => readFileSync(resolve(__dirname, 'fixtures', name), 'utf8')
const STACK = fx('all-fired-up-stack.html')
const STACK_LOADMORE = fx('all-fired-up-stack-page1-loadmore.html')
const COWS = fx('all-fired-up-detail-cows.html')
const GOOSE = fx('all-fired-up-detail-goose.html')

const TODAY = '2026-09-05'

describe('SOURCE_KEY', () => {
  it('is all_fired_up', () => assert.equal(SOURCE_KEY, 'all_fired_up'))
})

describe('parseStackHtml', () => {
  const cards = parseStackHtml(STACK)

  it('parses all 11 occurrence cards', () => assert.equal(cards.length, 11))

  it('reads token/title/date/time/badge/image off the first card', () => {
    const c = cards[0]
    assert.equal(c.token, 'D8cgh7vB')
    assert.equal(c.title, 'Goose Bumps- 7" Desk Goose Workshop')
    assert.equal(c.dataId, '2026091320001358330')
    assert.equal(c.dateText, 'Sun, September 13')
    assert.equal(c.timeText, '4:00 PM - 6:00 PM')
    assert.equal(c.badge, 'Sold Out')
    assert.match(c.image, /cloudinary\.com/)
  })

  it('keeps recurring occurrences as separate cards (same token, different date)', () => {
    const goose = cards.filter((c) => c.token === 'D8cgh7vB')
    const cows = cards.filter((c) => c.token === 't6F7mZwq')
    assert.equal(goose.length, 2)
    assert.equal(cows.length, 2)
  })

  it('decodes an &amp; in a title', () => {
    const acotar = cards.find((c) => /ACOTAR/.test(c.title))
    assert.equal(acotar.title, 'Brushstrokes & Bookmarks: ACOTAR Book Release Party')
  })
})

describe('resolveCardDate', () => {
  it('takes the year+date from the data-id prefix (label has no year)', () => {
    assert.equal(resolveCardDate('2026091320001358330', 'Sun, September 13', TODAY), '2026-09-13')
    assert.equal(resolveCardDate('2026102522001380283', 'Sun, October 25', TODAY), '2026-10-25')
  })

  it('falls back to label + current year when the data-id is missing', () => {
    assert.equal(resolveCardDate(null, 'Thu, October 01', TODAY), '2026-10-01')
  })

  it('rolls the fallback year forward when the month precedes today', () => {
    // No data-id, label month (January) < today (September) → next year.
    assert.equal(resolveCardDate(null, 'Mon, January 05', TODAY), '2027-01-05')
  })
})

describe('parseStartTime / parseEndTime', () => {
  it('splits a "4:00 PM -  6:00 PM" range', () => {
    assert.equal(parseStartTime(' 4:00 PM -  6:00 PM '), '4:00 PM')
    assert.equal(parseEndTime(' 4:00 PM -  6:00 PM '), '6:00 PM')
  })
  it('returns null end when only one time is present', () => {
    assert.equal(parseEndTime('7:00 PM'), null)
  })
  it('parses hour-only and no-space meridiem forms', () => {
    assert.equal(parseStartTime('6 PM'), '6:00 PM')
    assert.equal(parseStartTime('7PM'), '7:00 PM')
    assert.equal(parseStartTime('10:30am'), '10:30 AM')
    assert.equal(parseEndTime('6 PM - 8 PM'), '8:00 PM')
    assert.equal(parseEndTime('6:30 PM-8PM'), '8:00 PM')
  })
  it('"6-8 PM": end parsed, start null (does not borrow the meridiem)', () => {
    assert.equal(parseStartTime('6-8 PM'), null)
    assert.equal(parseEndTime('6-8 PM'), '8:00 PM')
  })
  it('returns null for empty / non-time text', () => {
    for (const v of ['', null, undefined, 'TBD', 'All day', '13 PM']) {
      assert.equal(parseStartTime(v), null)
      assert.equal(parseEndTime(v), null)
    }
  })
})

describe('isNonEvent', () => {
  it('flags kits / to-go / gift cards / interviews', () => {
    assert.ok(isNonEvent('At-Home Kit'))
    assert.ok(isNonEvent('Party Pail- Parties to Go'))
    assert.ok(isNonEvent('Gift Card'))
    assert.ok(isNonEvent('Interviews'))
  })
  it('passes real classes', () => {
    assert.equal(isNonEvent('Painting with BABY Mini-Cows!'), false)
    assert.equal(isNonEvent('Stained Glass Class: Snake Grass Planter'), false)
  })
})

describe('parseDetail', () => {
  it('reads title/description/price/address from the cows page (Ages 8+, $12)', () => {
    const d = parseDetail(COWS)
    assert.equal(d.title, 'Painting with BABY Mini-Cows!')
    assert.match(d.description, /Ages 8\+ only please/)
    assert.equal(d.price, 12)
    assert.equal(d.city, 'Copley')
    assert.equal(d.zip, '44321')
    assert.equal(d.addressLine, '30 Rothrock Loop')
    assert.equal(d.url, 'https://occ.sn/bLtwzLp2')
    assert.match(d.image, /Fall_Cows/)
  })

  it('reads the higher $55 price and decodes the quoted goose title', () => {
    const d = parseDetail(GOOSE)
    assert.equal(d.title, 'Goose Bumps- 7" Desk Goose Workshop')
    assert.equal(d.price, 55)
    assert.equal(d.city, 'Copley')
    assert.match(d.description, /Brooms/)
    assert.match(d.description, /Beaks/)
  })
})

describe('buildRow', () => {
  const cards = parseStackHtml(STACK)
  const cardFor = (re, i = 0) => cards.filter((c) => re.test(c.title))[i]

  it('builds a Sold-Out goose row: correct UTC start, $55, sold-out tag, source_id carries the date', () => {
    const goose = cardFor(/Goose Bumps/) // Sun Sep 13, 4:00 PM, Sold Out
    const { row, venueSpec } = buildRow(goose, parseDetail(GOOSE), TODAY)
    // 4:00 PM EDT (UTC-4) → 20:00Z
    assert.equal(row.start_at, '2026-09-13T20:00:00.000Z')
    assert.equal(row.end_at, '2026-09-13T22:00:00.000Z')
    assert.equal(row.category, 'visual-art')
    assert.equal(row.price_min, 55)
    assert.equal(row.source, 'all_fired_up')
    assert.equal(row.source_id, 'D8cgh7vB-2026-09-13')
    assert.equal(row.status, 'published')
    assert.equal(row.featured, false)
    assert.equal(row.age_restriction, 'not_specified')
    assert.ok(row.tags.includes('sold-out'))
    assert.equal(venueSpec.city, 'Copley')
    assert.equal(venueSpec.zip, '44321')
  })

  it('builds an available cows row (evening → 22:00Z, $12, no sold-out tag)', () => {
    const cows = cardFor(/Mini-Cows/) // Mon Sep 14, 6:00 PM, Space Available
    const { row } = buildRow(cows, parseDetail(COWS), TODAY)
    assert.equal(row.start_at, '2026-09-14T22:00:00.000Z')
    assert.equal(row.price_min, 12)
    assert.equal(row.source_id, 't6F7mZwq-2026-09-14')
    assert.equal(row.tags.includes('sold-out'), false)
  })

  it('trims a trailing "." from a title and publishes even without a detail page', () => {
    const harvest = cardFor(/Harvest Gems/)
    const { row, venueSpec } = buildRow(harvest, null, TODAY)
    assert.equal(row.title, 'Harvest Gems: Corn Pumpkins')
    assert.equal(row.price_min, null)   // no detail → no price
    assert.equal(venueSpec.city, 'Copley')  // falls back to the fixed studio venue
  })

  it('empty timeText: uses the data-id UTC start, not inferred', () => {
    const summer = buildRow({ title: 'Open Studio', token: 'abc', dataId: '2026091320001358330', timeText: '' }, null, TODAY)
    assert.equal(summer.row.start_at, '2026-09-13T20:00:00.000Z') // 4 PM EDT
    assert.ok(!summer.row.time_inferred)
    assert.equal(summer.row.end_at, null)
    const winter = buildRow({ title: 'Open Studio', token: 'abc', dataId: '2026121520001358330', timeText: null }, null, TODAY)
    assert.equal(winter.row.start_at, '2026-12-15T20:00:00.000Z') // 3 PM EST
    assert.ok(!winter.row.time_inferred)
    assert.equal(winter.row.end_at, null)
  })

  it('"6-8 PM": start from data-id, end 8 PM', () => {
    const { row } = buildRow({ title: 'Open Studio', token: 'abc', dataId: '2026091322001358330', timeText: '6-8 PM' }, null, TODAY)
    assert.equal(row.start_at, '2026-09-13T22:00:00.000Z')
    assert.equal(row.end_at, '2026-09-14T00:00:00.000Z')
    assert.ok(!row.time_inferred)
  })

  it('no usable data-id → noon placeholder + time_inferred', () => {
    for (const dataId of ['20260913', '2026091399991358330']) {
      const { row } = buildRow({ title: 'Open Studio', token: 'abc', dataId, timeText: '' }, null, TODAY)
      assert.equal(row.start_at, '2026-09-13T16:00:00.000Z') // noon EDT
      assert.equal(row.time_inferred, true)
      assert.equal(row.end_at, null)
    }
    const { row } = buildRow({ title: 'Open Studio', token: 'abc', dataId: null, dateText: 'Sun, September 13', timeText: '' }, null, TODAY)
    assert.equal(row.start_at, '2026-09-13T16:00:00.000Z')
    assert.equal(row.time_inferred, true)
  })

  it('real times are not flagged time_inferred', () => {
    const { row } = buildRow(cardFor(/Goose Bumps/), parseDetail(GOOSE), TODAY)
    assert.equal(row.time_inferred, undefined)
    assert.equal(row.end_at, '2026-09-13T22:00:00.000Z')
  })

  it('drops non-event products by title', () => {
    assert.equal(buildRow({ title: 'At-Home Kit', token: 'x', dataId: '2026091320001358330' }, null, TODAY).skip, 'nonevent')
  })

  it('drops an out-of-county detail address via the Summit gate', () => {
    const cows = cardFor(/Mini-Cows/)
    const offsite = { ...parseDetail(COWS), city: 'Kent', addressLine: '123 Main St', zip: '44240' }
    assert.equal(buildRow(cows, offsite, TODAY).skip, 'out')
  })
})

describe('startIsoFromDataId', () => {
  it('late-evening UTC rollover: hhmm lands on the next UTC day', () => {
    assert.equal(startIsoFromDataId('2026091301001', '2026-09-13'), '2026-09-14T01:00:00.000Z') // 9 PM EDT
    assert.equal(startIsoFromDataId('2026121502001', '2026-12-15'), '2026-12-16T02:00:00.000Z') // 9 PM EST
  })

  it('data-id agrees with the time text on every fixture card', () => {
    const timed = parseStackHtml(STACK).filter((c) => parseStartTime(c.timeText))
    assert.ok(timed.length > 0)
    for (const c of timed) {
      const date = resolveCardDate(c.dataId, c.dateText, TODAY)
      assert.equal(startIsoFromDataId(c.dataId, date), easternToIso(date, parseStartTime(c.timeText)), c.title)
    }
  })
})

describe('mapTags', () => {
  it('adds medium tags from the title', () => {
    assert.ok(mapTags('Stained Glass Class: Snake Grass Planter').includes('glass'))
    assert.ok(mapTags('Clay Pumpkin- Hand Building with Clay Workshop!').includes('clay'))
  })
  it('always carries the source + place tags', () => {
    const t = mapTags('Anything')
    for (const base of ['all-fired-up', 'pottery', 'copley', 'summit-county']) assert.ok(t.includes(base))
  })
})

describe('parseLoadMoreHref', () => {
  it('resolves the Load More continuation against the Occasion origin', () => {
    assert.equal(
      parseLoadMoreHref(STACK_LOADMORE),
      'https://app.getoccasion.com/p/stacks/2668/13945?start_date=2026-10-26&page_size=30',
    )
  })
  it('returns null when the page has no Load More link', () => {
    assert.equal(parseLoadMoreHref(STACK), null)
    assert.equal(parseLoadMoreHref(''), null)
  })
  it('rejects a continuation on another host', () => {
    assert.equal(parseLoadMoreHref('<a href="https://evil.example/x?start_date=2026-10-26">Load More</a>'), null)
  })
  it('the appended link does not change the parsed cards', () => {
    assert.deepEqual(parseStackHtml(STACK_LOADMORE), parseStackHtml(STACK))
  })
})

describe('collectStackPages', () => {
  // Synthetic stack page: one minimal card per data-id, plus an optional Load More.
  const card = (id) =>
    `<div class="time-slot-list" data-id="${id}"><a href="/p/n/Tok${id.slice(-3)}">` +
    `<div class="title-truncate">Class ${id}</div></a></div>`
  const pageHtml = (ids, next) =>
    ids.map(card).join('') + (next ? `<a href="${next}">Load More</a>` : '')
  const P2 = '/p/stacks/2668/13945?start_date=2026-10-26'
  const P2_ABS = `https://app.getoccasion.com${P2}`
  const fakeFetcher = (pages) => {
    const calls = []
    const fetchHtml = async (url, i) => { calls.push([url, i]); return pages[url] ?? '' }
    return { calls, fetchHtml }
  }

  it('unions two pages, drops a repeated data-id, stops at a page without a link', async () => {
    const { calls, fetchHtml } = fakeFetcher({
      [STACK_URL]: pageHtml(['2026120120001000001', '2026120220001000002'], P2),
      [P2_ABS]: pageHtml(['2026120220001000002', '2026120320001000003']),
    })
    const { cards, pages } = await collectStackPages(fetchHtml, STACK_URL)
    assert.deepEqual(cards.map((c) => c.dataId),
      ['2026120120001000001', '2026120220001000002', '2026120320001000003'])
    assert.equal(pages, 2)
    assert.deepEqual(calls, [[STACK_URL, 0], [P2_ABS, 1]])
  })

  it('matches single-fetch behaviour when there is no Load More link', async () => {
    const { calls, fetchHtml } = fakeFetcher({ [STACK_URL]: STACK })
    const { cards, pages } = await collectStackPages(fetchHtml, STACK_URL)
    assert.deepEqual(cards, parseStackHtml(STACK))
    assert.equal(pages, 1)
    assert.equal(calls.length, 1)
  })

  it('stops at maxPages', async () => {
    // Every page links to a fresh next page, forever.
    let n = 0
    const fetchHtml = async () => { n++; return pageHtml([`20261201200010000${String(n).padStart(2, '0')}`], `/p/stacks/2668/13945?start_date=p${n}`) }
    const { cards, pages } = await collectStackPages(fetchHtml, STACK_URL, { maxPages: 3 })
    assert.equal(pages, 3)
    assert.equal(n, 3)
    assert.equal(cards.length, 3)
    assert.equal(MAX_STACK_PAGES, 8)
  })

  it('page 2+ fetch failure stops paging and keeps earlier cards', async () => {
    const calls = []
    const fetchHtml = async (url, i) => {
      calls.push(i)
      if (i === 0) return pageHtml(['2026120120001000001'], P2)
      throw new Error('continuation redirected off-origin')
    }
    const { cards, pages } = await collectStackPages(fetchHtml, STACK_URL)
    assert.deepEqual(cards.map((c) => c.dataId), ['2026120120001000001'])
    assert.equal(pages, 2)
    assert.deepEqual(calls, [0, 1])
  })

  it('page 1 fetch failure still throws', async () => {
    const fetchHtml = async () => { throw new Error('nav timeout') }
    await assert.rejects(collectStackPages(fetchHtml, STACK_URL), /nav timeout/)
  })

  it('stops on a revisited URL', async () => {
    const { calls, fetchHtml } = fakeFetcher({
      [STACK_URL]: pageHtml(['2026120120001000001'], P2),
      [P2_ABS]: pageHtml(['2026120220001000002'], P2), // links to itself
    })
    const { cards, pages } = await collectStackPages(fetchHtml, STACK_URL)
    assert.equal(pages, 2)
    assert.equal(calls.length, 2)
    assert.equal(cards.length, 2)
  })
})
