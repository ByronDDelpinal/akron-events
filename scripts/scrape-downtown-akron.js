/**
 * scrape-downtown-akron.js
 *
 * Scrapes upcoming events from the Downtown Akron Partnership calendar.
 * Platform: CityInsight CMS (ctycms.com) — events rendered server-side as HTML cards.
 *
 * Fetches the current month plus the next 2 months for coverage.
 *
 * Usage:
 *   node scripts/scrape-downtown-akron.js
 *
 * Required .env vars:
 *   VITE_SUPABASE_URL         — Supabase project URL
 *   SUPABASE_SERVICE_ROLE_KEY — Supabase service role key
 */

import { pathToFileURL } from 'node:url'
import 'dotenv/config'
import {
  logUpsertResult,
  logScraperError,
  decodeEntities,
  htmlToText,
  enrichWithImageDimensions,
  upsertEventSafe,
  linkEventVenue,
  linkEventOrganization,
  ensureVenue,
  ensureOrganization,
  easternToIso,
  easternTodayIso,
} from './lib/normalize.js'
// The date-only default-time disclosure lives in lib/ics.js next to the other
// consumers of the same product decision. DAP is not an ICS feed, but the note
// string is what the digest matches on, so it is shared rather than re-declared.
import { withDateOnlyTimeNote } from './lib/ics.js'
import { addDaysYmd } from '../src/lib/recurrence.js'
import { proseTime } from './lib/prose-time.js'
import { getPublishedEventsAtVenue, classifyAggregatorEvent } from './lib/source-tiers.js'

const BASE_URL = 'https://www.downtownakron.com'

// ── Helpers ────────────────────────────────────────────────────────────────

const MONTH_MAP = {
  january: 1, february: 2, march: 3, april: 4, may: 5, june: 6,
  july: 7, august: 8, september: 9, october: 10, november: 11, december: 12,
  jan: 1, feb: 2, mar: 3, apr: 4, jun: 6, jul: 7, aug: 8,
  sep: 9, sept: 9, oct: 10, nov: 11, dec: 12,
}

// Short month abbreviations as used in the ctycms DOM:
// "Sunday 22 Mar" → day-of-week, day number, month abbrev
// `now` is injectable so tests can freeze the clock; production passes nothing.
function reconstructDate(dayNum, monthAbbr, now = new Date()) {
  const m = MONTH_MAP[monthAbbr.toLowerCase()]
  if (!m) return null
  // Anchor "today" to Eastern time. Between 8pm and midnight ET the UTC date is
  // already tomorrow, which used to push today's listings a full year forward.
  const [ty, tm, td] = easternTodayIso(now).split('-').map(Number)
  let   year = ty
  const d    = parseInt(dayNum, 10)
  // If this month+day combination is in the past this year, move to next year.
  // Compare NUMBERS on both sides — never a Date against a string.
  if (Date.UTC(year, m - 1, d) < Date.UTC(ty, tm - 1, td)) year++
  return `${year}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
}

/**
 * Parse a single clock token ("2 p.m.", "7:30 p.m.", "noon", "midnight") to
 * HH:MM:00, or null when it carries no parseable time. A bare number with no
 * meridiem ("12") is null — we never guess am/pm.
 */
function parseTimeToken(s) {
  if (!s) return null
  if (s.includes('noon')) return '12:00:00'
  if (s.includes('midnight')) return '00:00:00'

  // Handle "X p.m." or "X:XX p.m."
  const match = s.match(/(\d{1,2})(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?)/)
  if (match) {
    let hr  = parseInt(match[1], 10)
    const m = match[2] ?? '00'
    const isPm = /p/i.test(match[3])
    if (isPm && hr !== 12) hr += 12
    if (!isPm && hr === 12) hr = 0
    return `${String(hr).padStart(2, '0')}:${m}:00`
  }

  return null
}

/**
 * Parse a time or time range like "2 p.m.", "noon - 3 p.m.", "9 p.m. - 1 a.m."
 * into `{ startTime, endTime }`, each HH:MM:00 or null. The raw string is split
 * on the first '-', en-dash, em-dash or " to ", and each side goes through the
 * single-token parser. An end side that fails to parse on its own (e.g. the
 * "12" in "12 - 3pm", whose meridiem is only implied) yields endTime null —
 * we never guess an end time.
 */
export function parseTimeRange(raw) {
  if (!raw) return { startTime: null, endTime: null }
  const s = raw.trim().toLowerCase()
  const [startPart, ...rest] = s.split(/\s*(?:[-\u2013\u2014]|\bto\b)\s*/)
  const startTime = parseTimeToken(startPart)
  const endTime   = startTime != null && rest.length ? parseTimeToken(rest[0]) : null
  return { startTime, endTime }
}

/**
 * Parse time from strings like "2 p.m.", "7:30 p.m.", "noon", "2 p.m. - 11 p.m."
 * Returns the start time as HH:MM:00, or null when the input is missing or
 * unparseable — we never fabricate a clock time for timeless listings.
 */
function parseTime(raw) {
  return parseTimeRange(raw).startTime
}

// SANCTIONED-DEFAULT-TIME
// A DAP card that gives a date but no time div, and whose detail-page prose
// does not yield exactly one time either (see resolveCardTime / proseTime),
// gets noon Eastern. That is deliberate, not an oversight, and it is no longer an open question. The
// alternatives were both rejected: a null start_at is not storable (every feed
// orders and filters on it), and midnight — which this scraper used to emit
// via easternToIso's empty-time branch — is actively harmful, because the
// list, map, first-page, and digest feeds all filter `.gte('start_at', now())`
// with no grace window. A midnight row matches at exactly 00:00:00 and then
// drops out of the entire site from 00:00:01 ET on its own day, the one day it
// matters. (useRelatedEvents is the lone exception, with a 3-hour grace
// window; see src/hooks/useEvents.ts:548.) A mid-day default is what keeps a
// timeless listing visible to the people it is for.
//
// The default must never be silent, so resolveStart reports whether the time
// was invented; when it was, processEvents appends the shared disclosure
// sentence to the description (withDateOnlyTimeNote) and flags the row
// needs_review — the review queue is the only audit trail we have for an
// invented time. Do not "fix" this back to midnight.
const DATE_ONLY_DEFAULT_TIME = '12:00:00'

/**
 * Resolve a card's start instant, substituting DATE_ONLY_DEFAULT_TIME when the
 * card carried no time at all.
 *
 * `timeSynthesized` is gated on the ABSENCE of a parsed time, never on the
 * resulting timestamp: parseTime maps a literal "midnight" card to a real
 * '00:00:00', and comparing the output against midnight would slap a false
 * "no start time given" disclosure on a listing that plainly gave one.
 *
 * Returns `{ startAt, timeSynthesized }`; `startAt` is null when the date
 * itself is unparseable, which the caller treats as a skip.
 */
function resolveStart(dateStr, timeStr) {
  return {
    startAt:         easternToIso(dateStr, timeStr ?? DATE_ONLY_DEFAULT_TIME),
    timeSynthesized: timeStr == null,
  }
}

/**
 * Pick the time inputs for resolveStart/computeEndAt. The card's own time div
 * always wins and the prose is never consulted. Only a timeless card falls back
 * to the detail page's description, read by the shared proseTime helper with
 * its default (narrow) options: exactly one clock expression, or an explicitly
 * stated start, or nothing. proseTime's "h:mm am|pm" output is normalized to
 * HH:MM:00 through parseTimeToken so computeEndAt/hhmmToMinutes can split it.
 *
 * `detailDescription` must be the source's raw parsed description, never one
 * that already carries our DATE_ONLY_TIME_NOTE disclosure.
 *
 * Returns `{ timeStr, endTimeStr, timeSource: 'card'|'detail'|null }`.
 */
export function resolveCardTime(ev, detailDescription) {
  if (ev.timeStr != null) {
    return { timeStr: ev.timeStr, endTimeStr: ev.endTimeStr ?? null, timeSource: 'card' }
  }
  const prose = proseTime(detailDescription)
  const timeStr = prose ? parseTimeToken(prose.startTime) : null
  if (timeStr == null) return { timeStr: null, endTimeStr: null, timeSource: null }
  const endTimeStr = prose.endTime ? parseTimeToken(prose.endTime) : null
  return {
    timeStr,
    endTimeStr: endTimeStr === timeStr ? null : endTimeStr,
    timeSource: 'detail',
  }
}

const hhmmToMinutes = (t) => {
  const [h, m] = t.split(':').map(Number)
  return h * 60 + m
}

/**
 * Resolve a card's end instant. Null unless the card carried BOTH a parsed
 * start time and a parsed end time — a noon-default (timeless) card must keep
 * end_at null, since there is nothing to anchor an end to. An end before the
 * start ("9 p.m. - 1 a.m.") rolls to the next calendar day; an end EQUAL to
 * the start ("8 p.m. - 8 p.m.") is a listing typo, not a 24-hour event, and
 * yields null.
 */
export function computeEndAt(dateStr, timeStr, endTimeStr) {
  if (timeStr == null || endTimeStr == null || !dateStr) return null
  const startMin = hhmmToMinutes(timeStr)
  const endMin   = hhmmToMinutes(endTimeStr)
  if (endMin === startMin) return null
  const endDate = endMin < startMin ? addDaysYmd(dateStr, 1) : dateStr
  return easternToIso(endDate, endTimeStr)
}

/**
 * Title keywords → v2 category, or null to let text inference decide.
 * Audience (family/kids) and purpose (gala/benefit) words are NOT mapped —
 * the shared facet inference handles both, and mapping them to a content
 * category was how storytimes and galas landed in the Other bucket.
 */
function parseCategory(title = '') {
  const lower = title.toLowerCase()
  if (/festival|block party|porch/.test(lower)) return 'festival'
  if (/concert|music|jazz|band|symphony|orchestra/.test(lower)) return 'music'
  if (/film|movie|cinema/.test(lower)) return 'film'
  if (/theatre|theater|play\b|ballet|dance/.test(lower)) return 'theater'
  if (/\bart\b|exhibit|gallery/.test(lower)) return 'visual-art'
  if (/market/.test(lower)) return 'market'
  if (/food|tasting|brew|wine|culinary/.test(lower)) return 'food'
  if (/run|race|walk|bike|5k|marathon/.test(lower)) return 'fitness'
  return null
}

// ── Directly-scraped venue suppression ───────────────────────────────────────
//
// downtownakron.com re-lists events hosted at venues we already scrape directly.
// The direct scraper owns the canonical rows (full recurring schedule, real
// venue, descriptions, prices), so the DAP copy is a thinner duplicate. Worse,
// the two sources often name the same event differently (DAP "Casual Commander
// Days" vs Full Grip's own "MTG - Commander"), which defeats title-based
// dedupe. So we suppress DAP events whose venue is one we scrape directly,
// rather than publishing a second, lower-quality copy. Same pattern as Better
// Kenmore suppressing First-Glance-venue events.
//
// Only venues where the direct scraper is a verified COMPLETE superset of what
// DAP lists are suppressed — otherwise we'd drop DAP-only content. Audited
// 2026-06-29 (events at the same venue + date across sources):
//   - full_grip_games  — owns every TCG night (Commander/Modern/Standard/One
//                         Piece/Pokémon/drafts); DAP retitles them ("Casual
//                         Commander Days" vs "MTG - Commander"), defeating dedupe.
//   - blu_jazz         — full show calendar; DAP's lone "BLU-esday" copy is a
//                         hyphen-drift dupe of blu_jazz's "BLUesday".
//   - akron_childrens_museum — both sources carry only the recurring Delight
//                         Nights; DAP's "Delight Night" is a title-drift dupe.
// NOT suppressed (DAP carries unique content the direct scraper lacks): Akron
// Art Museum (exhibitions), Akron Soul Train (exhibitions), Musica/Jilly's
// (one-off shows), The Nightlight (its scraper is currently empty), Library.
const DIRECTLY_SCRAPED_VENUES = [
  { pattern: /full\s*grip\s*games/i,        scraper: 'full_grip_games' },
  { pattern: /blu\s*jazz/i,                 scraper: 'blu_jazz' },
  { pattern: /children.?s\s+museum/i,       scraper: 'akron_childrens_museum' },
  // nightlight_cinema carries the full film schedule; DAP re-lists the same
  // films with drifted titles ("8 1/2" vs "8½"), which defeats dedupe even after
  // the venue records were merged. Matches "The Nightlight" / "The Nightlight Cinema".
  { pattern: /night\s*light/i,              scraper: 'nightlight_cinema' },
]

/** Returns the direct scraper key that owns this venue, or null. */
function directlyScrapedVenue(venueName) {
  if (!venueName) return null
  for (const v of DIRECTLY_SCRAPED_VENUES) {
    if (v.pattern.test(venueName)) return v.scraper
  }
  return null
}

// Some events a direct source owns arrive here with NO usable venue (the DAP
// card omits it), so venue-name suppression can't catch them and dedupe skips
// venue-less rows entirely. Match those by title instead. Keep patterns tight
// so only the owned events match: /rubberducks\s+vs/ hits home games (owned by
// the `rubberducks` feed with the real venue + price) but leaves DAP-only promos
// like "Win RubberDucks Tickets at the Lockview" alone.
const DIRECTLY_SCRAPED_TITLE_PATTERNS = [
  { pattern: /\brubberducks\s+vs\b/i, scraper: 'rubberducks' },
]

/** Returns the direct scraper key that owns this event by title, or null. */
function directlyScrapedTitle(title) {
  if (!title) return null
  for (const t of DIRECTLY_SCRAPED_TITLE_PATTERNS) {
    if (t.pattern.test(title)) return t.scraper
  }
  return null
}

// ── Venue cache ────────────────────────────────────────────────────────────

const venueCache = new Map()

async function ensureVenueByName(venueName) {
  if (!venueName) return null
  const name = venueName.trim()
  if (venueCache.has(name)) return venueCache.get(name)

  // Create a minimal venue record — we don't have full address data from DAP calendar
  const venueId = await ensureVenue(name, {
    city:         'Akron',
    state:        'OH',
    parking_type: 'unknown',
  })

  venueCache.set(name, venueId)
  return venueId
}

async function ensureDapOrganizer() {
  return ensureOrganization('Downtown Akron Partnership', {
    website:     'https://www.downtownakron.com',
    description: "The Downtown Akron Partnership promotes events, culture, and entertainment in downtown Akron's 49-block district.",
  })
}

// ── DAP-hosted series (attribution allowlist) ──────────────────────────────
//
// downtownakron.com is an AGGREGATOR: it re-lists events run by other orgs.
// Its event pages carry NO organizer field whatsoever (verified 2026-07-15 —
// a detail page has only Category, Date and Time, Location, Details), so for
// the large majority of DAP events there is simply no organizer to extract
// and we must assert none. See AGGREGATOR_SELF_ORG in lib/source-tiers.js.
//
// The exception is DAP's OWN programming — the Summer on the Plaza series and
// the Midday on Main lunchtime concerts are DAP-run, so crediting DAP there is
// correct, not misattribution. Those are matched by title below.
//
// Rules for this list, in order of importance:
//
//  1. Match on TITLE, never on venue. "Summit Sports and Social Cornhole
//     Leagues" happens at Cascade Plaza but is hosted by Summit Sports and
//     Social — a venue-based rule ("anything at Cascade Plaza is DAP's") would
//     credit DAP for it. Titles are the only signal that distinguishes DAP's
//     own series from a third party renting the same space.
//  2. Anchor patterns and keep them tight. A bare /plaza/ would match the
//     cornhole leagues above.
//  3. Fail toward NO attribution. If DAP adds a new Plaza series and nobody
//     updates this list, that series gets no organizer — which is merely
//     incomplete. The opposite failure (a stale-loose pattern crediting DAP
//     for a third party's event) is the bug this whole change exists to fix.
//  4. Lock 3 / Lock 4 are deliberately ABSENT. Lock 3 is a City of Akron park
//     and scrape-city-of-akron-lock3.js already credits "City of Akron" for
//     that programming. DAP promotes Lock 3 events but there's no evidence it
//     hosts them, so they get no DAP credit.
const DAP_HOSTED_TITLE_PATTERNS = [
  /^midday on main\b/i,
  /\bskate night on the plaza\b/i,
  /\bdance cardio on the plaza\b/i,
  /\bpilates on the plaza\b/i,
  /\bvinyasa yoga on the plaza\b/i,
  /\bline danc(?:e|ing) on the plaza\b/i,
]

/** True if this DAP listing is one of DAP's own series (see above). */
export function isDapHostedTitle(title) {
  if (!title) return false
  return DAP_HOSTED_TITLE_PATTERNS.some((re) => re.test(title.trim()))
}

// ── HTML fetch ─────────────────────────────────────────────────────────────

async function fetchHtml(url) {
  const res = await fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (compatible; AkronEventsBot/1.0)',
      'Accept':     'text/html,application/xhtml+xml',
    },
  })
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`)
  return res.text()
}

// ── Parse event cards ──────────────────────────────────────────────────────

/**
 * The ctycms calendar page renders events as <a href="/event/{slug}"> elements.
 * The innerText of each link contains tab/newline-separated fields:
 *   title
 *   time / venue
 *   View Details
 *   day-of-week \t day-number \t month-abbr
 *
 * Example innerText:
 *   "Man of LaMancha\n\t\t2 p.m. / Ohio Shakespeare Festival\n\t\tView Details\n\t\n\t\t\tSunday\t\t22\t\tMar"
 */
function parseCalendarHtml(html, now = new Date()) {
  const events = []

  // Find all event links
  const linkPattern = /<a[^>]*href="(\/event\/([^"/?#]+))[^"]*"[^>]*>([\s\S]*?)<\/a>/gi
  const matches     = [...html.matchAll(linkPattern)]

  for (const match of matches) {
    const slug      = match[2]
    const linkHref  = BASE_URL + match[1]
    const innerHtml = match[3]

    // Split the card's inner HTML on tag boundaries so each field (title, time,
    // venue, weekday, day, month) becomes its own part. The previous approach
    // (stripHtml + split on /[\n\t]+/) broke when the ctycms markup stopped
    // emitting literal tabs/newlines between fields and stripHtml started
    // collapsing whitespace — every card flattened to a single part.
    const parts = innerHtml
      .split(/<[^>]+>/)
      .map(p => decodeEntities(p).replace(/\s+/g, ' ').trim())
      .filter(Boolean)

    if (parts.length < 3) continue

    // First non-empty, non-"View Details" part is the title
    const title = parts.find(p => p.toLowerCase() !== 'view details' && p.length > 2)
    if (!title) continue

    let   timeStr    = null
    let   endTimeStr = null
    let   venueName  = null

    // Legacy layout: a single "<time> / <venue>" part.
    const timeVenuePart = parts.find(p => p.includes(' / '))
    if (timeVenuePart) {
      const [timePart, ...venueParts] = timeVenuePart.split(' / ')
      ;({ startTime: timeStr, endTime: endTimeStr } = parseTimeRange(timePart))
      venueName = venueParts.join(' / ').trim() || null
    } else {
      // Current layout: time and venue are separate parts.
      // Skip the title: 'Noon Tunes – Live at 6 p.m.' must not become the
      // card's clock, or its start AND end would be read out of the title.
      const timePart = parts.find(p => p !== title && /\d\s*(?:a\.?m\.?|p\.?m\.?)|noon|midnight/i.test(p))
      if (timePart) ({ startTime: timeStr, endTime: endTimeStr } = parseTimeRange(timePart))
      const WEEKDAY = /^(?:sun|mon|tues?|wed(?:nes)?|thur?s?|fri|sat(?:ur)?)(?:day)?$/i
      venueName = parts.find(p =>
        p !== title &&
        p !== timePart &&
        p.toLowerCase() !== 'view details' &&
        !/\d/.test(p) &&
        !WEEKDAY.test(p) &&
        !MONTH_MAP[p.toLowerCase()] &&
        // Exclude bare time words only. The previous /(?:a\.?m\.?|p\.?m\.?)/i
        // test matched "am"/"pm" anywhere in a string, so venues like "Full Grip
        // Games" (the "am" inside "Games") or "Programs" were silently dropped
        // and left null. Real clock times like "12pm" still carry a digit and
        // are already excluded by the !/\d/ test above.
        !/^(?:noon|midnight)$/i.test(p)
      ) || null
    }

    // Find date parts — look for day number and month abbreviation
    // ctycms renders like: "Sunday\t\t22\t\tMar" or "22\tMar"
    // Search for a number 1-31 followed by a month abbreviation
    const remaining = parts.filter(p => p !== title && !p.includes(' / ') && p.toLowerCase() !== 'view details')
    let dayNum  = null
    let monthAb = null

    for (const part of remaining) {
      // Check for numeric day
      const numMatch = part.match(/^(\d{1,2})$/)
      if (numMatch) { dayNum = numMatch[1]; continue }

      // Check for month abbreviation
      const monKey = part.toLowerCase().trim()
      if (MONTH_MAP[monKey]) { monthAb = monKey; continue }
    }

    // Also try to match from the full text with a combined pattern
    if (!dayNum || !monthAb) {
      const combined = parts.join(' ')
      const dateMatch = combined.match(/\b(\d{1,2})\s+([A-Za-z]{3,})\b/)
      if (dateMatch) {
        const candidate = dateMatch[2].toLowerCase()
        if (MONTH_MAP[candidate]) {
          dayNum  = dayNum  || dateMatch[1]
          monthAb = monthAb || candidate
        }
      }
      // Also try "MonthAbbr DayNum" ordering
      const dateMatch2 = combined.match(/\b([A-Za-z]{3,})\s+(\d{1,2})\b/)
      if (dateMatch2 && MONTH_MAP[dateMatch2[1].toLowerCase()]) {
        dayNum  = dayNum  || dateMatch2[2]
        monthAb = monthAb || dateMatch2[1].toLowerCase()
      }
    }

    if (!dayNum || !monthAb) continue

    const dateStr = reconstructDate(dayNum, monthAb, now)
    if (!dateStr) continue

    events.push({ title, dateStr, timeStr, endTimeStr, venueName, slug, linkHref })
  }

  return events
}

// ── Detail page ──────────────────────────────────────────────────────────────

/**
 * Parse a DAP (ctycms) event detail page for the description + poster image.
 * The list-view calendar cards carry neither, so we crawl each event's own page.
 *   • description — the <p> blocks under the "<h2>Details</h2>" heading (the
 *     Location section sits ABOVE it and is excluded), cut off before the site
 *     footer ("Greystone Hall").
 *   • image — the img.ctykit.com/…/images/ poster rendition.
 * Both are server-rendered, so a raw-HTML parse (no browser) sees them. Pure +
 * exported for tests.
 */
export function parseDetailPage(html) {
  const s = String(html || '')

  let description = null
  const dh = s.search(/<h2[^>]*>\s*Details\s*<\/h2>/i)
  if (dh !== -1) {
    let region = s.slice(dh)
    const cut = region.search(/Greystone Hall|Subscribe to our newsletter/i)
    if (cut !== -1) region = region.slice(0, cut)
    const paras = [...region.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)]
      .map((m) => htmlToText(m[1]).replace(/\u00a0/g, " ").trim())
      .filter((t) => t && !/^visit website$/i.test(t))
    const joined = paras.join('\n\n').replace(/\n{3,}/g, '\n\n').trim()
    description = joined ? joined.slice(0, 3000) : null
  }

  // Poster: the event image is an img.ctykit.com "/images/" rendition (the site
  // logo is a ctycms.com .svg, so it won't match).
  const img = s.match(/<img[^>]+src="([^"]*img\.ctykit\.com[^"]*\/images\/[^"]+)"/i)
  const imageUrl = img ? decodeEntities(img[1]) : null

  return { description, imageUrl }
}

/**
 * Drop events whose date has already passed. `today` is an Eastern-time
 * "YYYY-MM-DD" string and `ev.dateStr` is the same shape, so the comparison is
 * a lexical string compare (no Date coercion). Pure + exported so the
 * boundary behaviour is testable — it used to live inline in main().
 */
export function filterFutureEvents(events, today = easternTodayIso()) {
  return (events || []).filter((ev) => ev.dateStr >= today)
}

/**
 * Decide how loudly to react to a completed month-page crawl. Pure + exported
 * so the decision is unit-testable without a live run.
 *
 * 2026-07-27 incident: all three month-page fetches failed upstream (a
 * transient 403/WAF rejection), the per-URL try/catch in main() swallowed
 * every failure into console.warn, future.length landed on 0, and
 * logUpsertResult defaulted to status 'success' — a silent zero-yield run
 * that looked healthy in scraper_runs.
 *
 * Two distinct outcomes matter because they need different remediation:
 *   - 'unreachable': every page fetch failed — the SITE blocked/rejected us.
 *     Caller should throw so this falls into main()'s existing catch
 *     (logScraperError → status 'error', exit 1).
 *   - 'zero-yield': at least one page fetched, but nothing future came out —
 *     the PARSER likely broke (markup changed). Caller should log an error
 *     status via logUpsertResult directly and exit 0 so the next scheduled
 *     run still tries (mirrors scrape-city-of-green.js's zero-events guard).
 *   - 'ok': healthy run, no special handling.
 */
function crawlOutcome({ pagesAttempted = 0, pagesOk = 0, futureCount = 0 } = {}) {
  if (pagesOk === 0) {
    return {
      kind:    'unreachable',
      message: `Downtown Akron calendar unreachable — 0 of ${pagesAttempted} month page(s) fetched successfully`,
    }
  }
  if (futureCount === 0) {
    return {
      kind:    'zero-yield',
      message: `Calendar fetched (${pagesOk}/${pagesAttempted} pages) but parsed 0 future events — markup may have changed`,
    }
  }
  return { kind: 'ok' }
}

/**
 * Provenance note for a partial crawl failure (some month pages fetched OK,
 * others didn't) when the overall outcome is still 'ok' — crawlOutcome only
 * escalates on pagesOk === 0 (unreachable) or futureCount === 0 (zero-yield),
 * so a run that lost, say, 2 of 3 pages but still scraped a handful of
 * events from the one that worked reports 'ok' with no other signal. That's
 * a ~2/3 yield drop hiding behind a green status. Returns null when every
 * page succeeded. Pure + exported so main()'s success-path logUpsertResult
 * call is testable without a live run.
 */
function partialCrawlNote(pagesOk, pagesAttempted) {
  const failed = pagesAttempted - pagesOk
  return failed > 0 ? `${failed}/${pagesAttempted} pages failed` : null
}

// ── Build month URLs ───────────────────────────────────────────────────────

function getMonthUrls() {
  const urls  = [`${BASE_URL}/calendar`]
  const now   = new Date()

  for (let i = 1; i <= 2; i++) {
    const d = new Date(now.getFullYear(), now.getMonth() + i, 1)
    const month = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
    urls.push(`${BASE_URL}/calendar?month=${month}`)
  }

  return urls
}

// ── Process ────────────────────────────────────────────────────────────────
//
// Aggregator precedence (2026-07-02 data-quality plan, task 3): DAP is a
// Tier-3 aggregator. DIRECTLY_SCRAPED_VENUES above suppresses the handful of
// venues we've manually audited as a complete superset. For every other
// venue, classify against the events already linked to it
// (classifyAggregatorEvent in lib/source-tiers.js):
//   - no trusted events at this venue at all      → publish normally
//   - a trusted event within 3 days at this venue → suppress (real duplicate)
//   - a higher-priority AGGREGATOR copy at the same second with the same
//     title → suppress (2026-07-07: an eventbrite-covered "Vinyasa Yoga on
//     the Plaza" published from DAP between dedupe runs — ingest now closes
//     that window instead of waiting for dedupe)
//   - trusted events exist, but none nearby        → publish + needs_review
//     (a scraper gap or a genuine DAP-only program — human decides; never
//     silently drop, per "Free Thursday at Akron Art Museum" — DAP's only
//     copy even though akron_art_museum is scraped)
// One venue lookup per unique venue per run, cached below.
const venueEventsCache = new Map()
async function venueEventsFor(venueId) {
  if (!venueId) return []
  if (!venueEventsCache.has(venueId)) {
    venueEventsCache.set(venueId, await getPublishedEventsAtVenue(venueId))
  }
  return venueEventsCache.get(venueId)
}

/**
 * Crawl the event's own detail page for the description + poster image — the
 * calendar list cards carry neither, which is why DAP events showed up blank
 * (e.g. "Ghost Slime in the Biergarten"). Best-effort: on failure the event is
 * kept with null description/image rather than dropped, and a timeless card's
 * null description falls through to the noon default.
 */
async function fetchDetail(ev) {
  let description = null, imageUrl = null
  try {
    const detailHtml = await fetchHtml(ev.linkHref)
    ;({ description, imageUrl } = parseDetailPage(detailHtml))
  } catch (detailErr) {
    console.warn(`  ⚠ Detail fetch failed for "${ev.title}": ${detailErr.message}`)
  }
  await new Promise((r) => setTimeout(r, 250)) // polite delay between detail pages
  return { description, imageUrl }
}

async function processEvents(events, organizerId) {
  let inserted = 0, skipped = 0, suppressedByTier = 0, flaggedForReview = 0, timeFromDetail = 0

  for (const ev of events) {
    try {
      const venueId = await ensureVenueByName(ev.venueName)

      // An unparseable date is a skip whatever the time, so check it before
      // spending a detail-page request on the card.
      if (!easternToIso(ev.dateStr, DATE_ONLY_DEFAULT_TIME)) { skipped++; continue }

      // A timeless card's time often lives in the detail prose ("Every
      // Thursday from 3-9 pm"), so fetch it BEFORE resolving the start. A card
      // with its own time never consults the prose: fetch only after it
      // survives tier suppression, below.
      let detail = ev.timeStr == null ? await fetchDetail(ev) : null

      // Card time first, then exactly-one-time detail prose (resolveCardTime).
      // A time read from the source's own prose is real, not synthesized: no
      // note, no needs_review from this path. Only when neither yields a time
      // does the card get noon ET, disclosed and flagged — see the
      // SANCTIONED-DEFAULT-TIME block above resolveStart for why midnight was
      // rejected. Same marker in scrape-city-of-cuyahoga-falls.js,
      // scrape-ohio-erie-canalway.js, and scrape-ohio-festivals.js.
      const t = resolveCardTime(ev, detail?.description ?? null)
      if (t.timeSource === 'detail') {
        timeFromDetail++
        console.log(`  ⏱ time from detail prose for "${ev.title}": ${t.timeStr}-${t.endTimeStr ?? '?'}`)
      }
      const { startAt, timeSynthesized } = resolveStart(ev.dateStr, t.timeStr)
      if (!startAt) { skipped++; continue }
      // Only a start with a real end gets an end_at; a synthesized noon
      // start has nothing real to anchor an end to (see computeEndAt).
      const endAt = timeSynthesized ? null : computeEndAt(ev.dateStr, t.timeStr, t.endTimeStr)

      const atVenue = await venueEventsFor(venueId)
      const { suppress, needsReview, reason } = classifyAggregatorEvent(
        atVenue,
        { source: 'downtown_akron', startAt, title: ev.title }
      )
      if (suppress) {
        suppressedByTier++
        console.log(`  ⤷ Suppressing "${ev.title}" — ${reason === 'higher-priority-aggregator'
          ? 'a higher-priority aggregator has the same event (same venue/second/title)'
          : 'a Tier-1/2 event covers this venue within 3 days'}`)
        continue
      }

      if (!detail) detail = await fetchDetail(ev)
      const { description, imageUrl } = detail

      // Neither the card nor the detail prose carried a time, so noon was
      // invented (see resolveStart). Say so in the description. A null/blank
      // description gets no note by design — the sentence is a suffix to real prose, never a description
      // in its own right — so those rows are covered by needs_review alone,
      // same as the ICS path. The note is appended last so nothing that scores
      // the source's own copy ever sees our boilerplate.
      const storedDescription = timeSynthesized ? withDateOnlyTimeNote(description) : description

      const row = {
        title:           ev.title,
        description:     storedDescription,
        start_at:        startAt,
        end_at:          endAt,
        category:        parseCategory(ev.title),
        tags:            ['downtown-akron', 'akron', ...(ev.venueName ? [ev.venueName.toLowerCase()] : [])],
        price_min:       null,
        price_max:       null,
        age_restriction: 'not_specified',
        image_url:       imageUrl,
        ticket_url:      ev.linkHref,
        source:          'downtown_akron',
        source_id:       ev.slug,
        status:          'published',
        featured:        false,
        ...(needsReview || timeSynthesized ? { needs_review: true } : {}),
      }
      if (needsReview || timeSynthesized) flaggedForReview++

      const enrichedRow = await enrichWithImageDimensions(row)
      const { data: upserted, error } = await upsertEventSafe(enrichedRow)

      if (error) {
        console.warn(`  ⚠ Upsert failed for "${row.title}":`, error.message)
        skipped++
      } else {
        await linkEventVenue(upserted.id, venueId)
        // Credit DAP ONLY for its own series (see DAP_HOSTED_TITLE_PATTERNS).
        // Every other listing here is someone else's event that DAP merely
        // re-lists, and DAP publishes no organizer field we could use instead,
        // so those get no presenter at all rather than a wrong one.
        if (isDapHostedTitle(ev.title)) {
          await linkEventOrganization(upserted.id, organizerId, {
            source:           'downtown_akron',
            selfHostVerified: true,
          })
        }
        inserted++
      }
    } catch (err) {
      console.warn(`  ⚠ Error processing "${ev.title}":`, err.message)
      skipped++
    }
  }

  return { inserted, skipped, suppressedByTier, flaggedForReview, timeFromDetail }
}

// ── Entry point ────────────────────────────────────────────────────────────

async function main() {
  console.log('🚀  Starting Downtown Akron Partnership ingestion…')
  const start = Date.now()

  // Read the clock ONCE for the whole run. The crawl below fetches three month
  // pages with a polite delay between each, so it can straddle midnight; taking
  // a fresh `new Date()` per page (and again for the past-filter) would judge
  // different rows against different days.
  const now = new Date()

  try {
    const organizerId = await ensureDapOrganizer()

    const monthUrls = getMonthUrls()
    const allEvents = []
    const seenSlugs = new Set()

    // pagesOk vs monthUrls.length feeds crawlOutcome below — it's how we tell
    // "the site rejected every fetch" apart from "the parser found nothing".
    // pagesOk increments right after a successful fetch, BEFORE the parse
    // call — a parser exception (markup overhaul) still leaves the page
    // counted as reached, so that case reports as 'zero-yield' (parser
    // broke) rather than 'unreachable' (site blocked us).
    let pagesOk = 0

    for (const url of monthUrls) {
      console.log(`\n🔍  Fetching ${url}…`)
      try {
        const html = await fetchHtml(url)
        pagesOk++
        const events = parseCalendarHtml(html, now)
        console.log(`  Found ${events.length} events`)

        for (const ev of events) {
          if (!seenSlugs.has(ev.slug)) {
            seenSlugs.add(ev.slug)
            allEvents.push(ev)
          }
        }
      } catch (fetchErr) {
        console.warn(`  ⚠ Could not fetch ${url}:`, fetchErr.message)
      }

      // Polite delay between requests
      await new Promise(r => setTimeout(r, 500))
    }

    // Filter out past events (Eastern "today", not UTC "today"), against the
    // same instant the pages were parsed with.
    const future  = filterFutureEvents(allEvents, easternTodayIso(now))
    console.log(`\n  Total unique future events: ${future.length} (from ${allEvents.length} total found)`)

    const outcome = crawlOutcome({ pagesAttempted: monthUrls.length, pagesOk, futureCount: future.length })
    if (outcome.kind === 'unreachable') {
      // Falls into the catch below → logScraperError → status 'error', exit 1.
      throw new Error(outcome.message)
    }
    if (outcome.kind === 'zero-yield') {
      await logUpsertResult('downtown_akron', 0, 0, 0, {
        status:       'error',
        errorMessage: outcome.message,
        eventsFound:  0,
        durationMs:   Date.now() - start,
      })
      console.warn(`  ⚠ ${outcome.message} — exiting without an error so the next scheduled run still tries.`)
      process.exit(0)
    }

    // Drop events hosted at venues we scrape directly (see DIRECTLY_SCRAPED_VENUES).
    let suppressed = 0
    const visible = future.filter(ev => {
      const owner = directlyScrapedVenue(ev.venueName) || directlyScrapedTitle(ev.title)
      if (owner) {
        suppressed++
        console.log(`  ⤷ Suppressing "${ev.title}" — covered directly by ${owner}`)
        return false
      }
      return true
    })
    if (suppressed > 0) {
      console.log(`\n  Suppressed ${suppressed} event(s) at directly-scraped venues.`)
    }

    console.log(`\n📥  Processing ${visible.length} events…`)
    const { inserted, skipped, suppressedByTier, flaggedForReview, timeFromDetail } = await processEvents(visible, organizerId)
    if (timeFromDetail > 0) console.log(`  Read ${timeFromDetail} start time(s) from detail-page prose (card had none).`)
    if (suppressedByTier > 0) console.log(`  Suppressed ${suppressedByTier} event(s) — covered by a trusted source or higher-priority aggregator.`)
    if (flaggedForReview > 0) console.log(`  Flagged ${flaggedForReview} event(s) needs_review — venue has Tier-1/2 coverage but nothing nearby.`)

    // Partial crawl failure (some month pages fetched, some didn't) is still
    // a healthy 'success' run — but silently losing pages is the same
    // silent-degradation class this whole fix exists to eliminate. Carry it
    // through as errorMessage provenance so the nightly median check can see
    // the yield drop even though status stays 'success'.
    const partialNote = partialCrawlNote(pagesOk, monthUrls.length)
    await logUpsertResult('downtown_akron', inserted, 0, skipped, {
      eventsFound: future.length,
      suppressed: suppressed + suppressedByTier,
      flaggedForReview,
      durationMs:  Date.now() - start,
      ...(partialNote ? { errorMessage: partialNote } : {}),
    })
    console.log(`\n✅  Done in ${((Date.now() - start) / 1000).toFixed(1)}s`)
  } catch (err) {
    await logScraperError('downtown_akron', err, start)
    process.exit(1)
  }
}

// Pure parsers exported for unit tests (no live run on import).
export { parseCalendarHtml, parseTime, reconstructDate, resolveStart, directlyScrapedVenue, directlyScrapedTitle, crawlOutcome, partialCrawlNote }

// Run only when invoked directly (`node scripts/scrape-downtown-akron.js`); importing the module
// for tests exposes the pure parsers without triggering a live run.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main()
}
