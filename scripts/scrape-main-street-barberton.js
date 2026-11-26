/**
 * scrape-main-street-barberton.js
 *
 * Main Street Barberton — the downtown Barberton revitalization nonprofit.
 * Its calendar carries the community lineup: the Lake Anna Concert Series,
 * the .5K race, the Summer Crawl, White Rabbit Galleries art classes, plus
 * downtown business programming.
 *
 * Platform: WordPress + The Events Calendar, but an OLD install (ECPv6.16.x
 * with legacy recurrence): the REST API ignores date windows and reports
 * recurring series with their ORIGINAL dates (a 2026 query returns the same
 * 2023-dated "Open Mic Night" parent, duplicated within a page). The iCal
 * export is the sane path — real dated 2026 one-offs interleaved with the
 * same stale recurring parents, which skipPast + UID dedupe cleanly drop.
 *
 * Known tradeoff (verified 2026-07-08): weekly bar programming exported with
 * stale parent dates (Kavé Open Mic, Pregame Karaoke, Sporcle Trivia at
 * Ignite) is lost to skipPast because the feed carries no RRULE to expand.
 * That programming belongs to those venues' own calendars anyway (Ignite
 * Brewing is a census To Do).
 *
 * City Council / Main Street board meetings ride this feed too — dropped by
 * the meeting filter (municipal meetings are city_of_barberton territory,
 * and we filter them there as well).
 *
 * Attribution: this is a Tier-3 aggregator (src/lib/sourceTiers.js). The
 * calendar republishes other hosts' events and the feed carries no organizer
 * field, so the scraper credits no organization at all: real organizer or
 * none, never Main Street Barberton as presenter of every row.
 *
 * Usage:   node scripts/scrape-main-street-barberton.js
 * Env:     VITE_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY
 */

import { pathToFileURL } from 'node:url'
import { runIcsScraper } from './lib/ics.js'
import { classifySummitLocation } from './lib/summit-county.js'

export const SOURCE_KEY = 'main_street_barberton'
const FEED_URL = 'https://www.mainstreetbarberton.com/?post_type=tribe_events&ical=1&eventDisplay=list'

// Governance entries on a community calendar — never public events.
const MEETING_RE = /\b(city council|board meeting|committee|commission|trustees?)\b/i

/**
 * Summit gate: true when the VEVENT's LOCATION parses to a city that
 * classifySummitLocation() confidently places OUT of county, or to a non-Ohio
 * state. Unparseable / empty LOCATION falls to the in-county default venue, so
 * it is kept (false). City-only classification needs no boundary preload.
 */
export function isOutOfScope(ev = {}) {
  const parsed = parseLocation(ev.LOCATION ?? '')
  if (!parsed) return false
  const { city, state } = parsed.details
  if (classifySummitLocation({ city }) === 'out') return true
  return Boolean(state) && state !== 'OH'
}

/**
 * Review hook (runIcsScraper `flagNeedsReview`): a parsed city the gate can't
 * place ('unknown') goes to the admin queue rather than publishing silently.
 */
export function flagNeedsReview(ev = {}) {
  const parsed = parseLocation(ev.LOCATION ?? '')
  if (!parsed) return false
  return classifySummitLocation({ city: parsed.details.city }) === 'unknown'
}

/** Drop meetings and out-of-county rows; the rest of the calendar is fair game. */
export function includeEvent(ev = {}) {
  return !MEETING_RE.test(ev.SUMMARY ?? '') && !isOutOfScope(ev)
}

/** ICS CATEGORIES ("Music", "art class") + title keywords → category hint. */
export function mapCategory(ev = {}) {
  const cats = String(ev.CATEGORIES ?? '').toLowerCase()
  const title = String(ev.SUMMARY ?? '').toLowerCase()
  if (cats.includes('music') || /\bconcert\b/.test(title)) return 'music'
  if (cats.includes('art')) return 'visual-art'
  if (/\bcrawl\b|\bchristmas walk\b/.test(title)) return 'festival'
  if (/\brace\b|\b5k\b/.test(title)) return 'fitness'
  return null // text inference decides
}

/**
 * Tribe iCal LOCATION: "Kavé Coffee Bar\, 584 W. Tuscarawas\, Barberton\, OH\,
 * 44203\, United States" (already unescaped by the parser). First segment is
 * the venue name unless it starts with a digit (bare address — let the
 * address-named-venue guard route it).
 *
 * City/state/zip are parsed from the chain, not assumed. 2026-11-26 (Rocket
 * Arena leak): city was hardcoded 'Barberton', so a Cavs game at "Rocket
 * Arena, 1 Center Ct, Cleveland, OH, 44115" was minted as a Barberton venue
 * and sailed past the Summit gate. 'Barberton'/'OH' is now only the fallback
 * when no city segment exists (name-only LOCATION); zip only when parsed.
 */
export function parseLocation(loc = '') {
  const parts = String(loc).split(',').map((s) => s.trim()).filter(Boolean)
  if (!parts.length) return null
  const name = parts[0]
  if (/^\d/.test(name)) return null // bare address → default venue
  // Region-only LOCATION ("Ohio, United States") has no real venue name in
  // parts[0] and doesn't start with a digit, so it slips past the bare-
  // address guard above — route it to the default venue too.
  const REGION_ONLY = new Set(['ohio', 'oh', 'united states', 'usa', 'us'])
  if (REGION_ONLY.has(name.toLowerCase())) return null // bare region → default venue
  // The concert series LOCATION bakes the cross-streets into the name
  // ("Lake Anna W. Park Ave/6th St NW") — canonicalize to the park record
  // instead of minting an address-in-name venue (first live run 2026-07-08).
  if (/^lake anna\b/i.test(name)) {
    return { name: 'Lake Anna Park', details: { address: 'W Park Ave & 6th St NW', city: 'Barberton', state: 'OH', zip: '44203' } }
  }
  const address = parts[1] && /\d/.test(parts[1]) ? parts[1] : null
  const rest = parts.slice(1)
  const isRegionToken = (p) => REGION_ONLY.has(p.toLowerCase()) || /^[a-z]{2}$/i.test(p)
  const parsedCity = rest.find((p) => p !== address && !/\d/.test(p) && !isRegionToken(p)) ?? null
  // Combined "OH 44203" segment carries both state and zip.
  const combined = rest.map((p) => p.match(/^([A-Za-z]{2})\s+(\d{5}(-\d{4})?)$/)).find(Boolean)
  const stateTok = rest.find((p) => /^[a-z]{2}$/i.test(p) || /^ohio$/i.test(p)) ?? combined?.[1] ?? null
  let parsedState = stateTok ? (/^ohio$/i.test(stateTok) ? 'OH' : stateTok.toUpperCase()) : null
  const zip = rest.find((p) => /^\d{5}(-\d{4})?$/.test(p)) ?? combined?.[2] ?? null
  // Feed often omits the state ("…, Barberton, 44203, United States"): an
  // in-county city or an Ohio-range zip is enough to call it OH.
  if (parsedCity && !parsedState &&
      (classifySummitLocation({ city: parsedCity }) === 'in' || /^4[3-5]\d{3}/.test(zip ?? ''))) {
    parsedState = 'OH'
  }
  const details = parsedCity
    ? { address, city: parsedCity, state: parsedState }
    : { address, city: 'Barberton', state: 'OH' }
  if (zip) details.zip = zip
  return { name, details }
}

async function main() {
  await runIcsScraper({
    source:   SOURCE_KEY,
    feedUrl:  FEED_URL,
    skipPast: true,   // stale recurring parents export 2023/24 dates — drop them
    includeEvent,
    flagNeedsReview,  // parsed city the Summit gate can't place → admin queue
    mapCategory,
    parseLocation,
    mapTags: () => ['barberton', 'downtown-barberton', 'main-street-barberton'],
    // No organizationName: this is a Tier-3 aggregator (AGGREGATOR_SELF_ORG in
    // src/lib/sourceTiers.js). Crediting it on every row told the public it hosts
    // library programs and city trick-or-treat. Real organizer or none.
    defaultVenueName: 'Downtown Barberton',
    defaultVenueDetails: {
      address: 'W Tuscarawas Ave & 2nd St NW',
      city: 'Barberton', state: 'OH', zip: '44203',
      website: 'https://www.mainstreetbarberton.com',
      description: 'The Magic City’s historic downtown district around Lake Anna.',
    },
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main()
}
