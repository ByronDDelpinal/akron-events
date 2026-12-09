/**
 * test-summit-county.js
 *
 * Unit tests for the shared Summit County locality classifier
 * (scripts/lib/summit-county.js) — the primitive behind the strict Summit
 * mandate (2026-07-14: "everything inside listed, nothing outside, period"):
 *
 *   • classifySummitLocation — 3-way 'in' / 'out' / 'unknown'
 *   • isSummitCountyLocation — strict boolean wrapper (only 'in' passes)
 *   • allowlist/blocklist hygiene (no overlap; Uniontown stays allowed)
 *
 * Run:
 *   node --test scripts/tests/test-summit-county.js
 */

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import {
  preloadSummitCountyBoundary,
  classifySummitLocation,
  isSummitCountyLocation,
  SUMMIT_COUNTY_CITIES,
  NOT_SUMMIT_COUNTY_CITIES,
  NOT_SUMMIT_COUNTY_CITIES_EXACT,
  SUMMIT_AREA_ZIP3,
} from '../lib/summit-county.js'

await preloadSummitCountyBoundary()

describe('classifySummitLocation — coordinate path (polygon wins)', () => {
  it("downtown Akron coords → 'in'", () => {
    assert.equal(classifySummitLocation({ lat: 41.0814, lng: -81.5190 }), 'in')
  })

  it("Blossom Music Center coords → 'in'", () => {
    assert.equal(classifySummitLocation({ lat: 41.1858, lng: -81.5544 }), 'in')
  })

  it("Strongsville coords → 'out' (the original Akron Life leak)", () => {
    assert.equal(classifySummitLocation({ lat: 41.3141, lng: -81.8194 }), 'out')
  })

  it("Eastwood Field, Niles coords → 'out' (the Scrappers leak)", () => {
    assert.equal(classifySummitLocation({ lat: 41.1907, lng: -80.7327 }), 'out')
  })

  it('coords beat a contradictory city label', () => {
    // In-county coords + out-of-county label → coords win.
    assert.equal(classifySummitLocation({ lat: 41.0814, lng: -81.5190, city: 'Cleveland' }), 'in')
    // Out-of-county coords + in-county label → coords win.
    assert.equal(classifySummitLocation({ lat: 41.4993, lng: -81.6944, city: 'Akron' }), 'out')
  })

  it('accepts numeric-string coordinates (feeds often stringify)', () => {
    assert.equal(classifySummitLocation({ lat: '41.0814', lng: '-81.5190' }), 'in')
  })

  it('ignores the (0,0) placeholder and falls through to the city', () => {
    assert.equal(classifySummitLocation({ lat: 0, lng: 0, city: 'Akron' }), 'in')
    assert.equal(classifySummitLocation({ lat: 0, lng: 0, city: 'Canton' }), 'out')
  })
})

describe('classifySummitLocation — city fallback (no coords)', () => {
  it("allowlisted cities → 'in'", () => {
    for (const city of ['Akron', 'Cuyahoga Falls', 'Hudson', 'Barberton', 'Peninsula', 'Uniontown']) {
      assert.equal(classifySummitLocation({ city }), 'in', `Expected ${city} in`)
    }
  })

  it("blocklisted cities → 'out' (incl. Youngstown metro, added 2026-07)", () => {
    for (const city of ['Cleveland', 'Canton', 'Kent', 'Medina', 'Niles', 'Warren', 'Youngstown', 'Boardman']) {
      assert.equal(classifySummitLocation({ city }), 'out', `Expected ${city} out`)
    }
  })

  it('normalizes a trailing "Township"/"Twp." suffix', () => {
    assert.equal(classifySummitLocation({ city: 'Bath Township' }), 'in')
    assert.equal(classifySummitLocation({ city: 'Copley Twp.' }), 'in')
    assert.equal(classifySummitLocation({ city: 'Rootstown Township' }), 'out')
  })

  it('is case- and whitespace-insensitive', () => {
    assert.equal(classifySummitLocation({ city: '  AKRON  ' }), 'in')
    assert.equal(classifySummitLocation({ city: 'nILes' }), 'out')
  })

  it("missing or unrecognized city → 'unknown' (review queue, never auto-published)", () => {
    assert.equal(classifySummitLocation({}), 'unknown')
    assert.equal(classifySummitLocation({ city: '' }), 'unknown')
    assert.equal(classifySummitLocation({ city: null }), 'unknown')
    assert.equal(classifySummitLocation({ city: 'Springfield' }), 'unknown')  // ambiguous: Summit twp vs Clark Co. city
    assert.equal(classifySummitLocation(), 'unknown')
  })
})

describe('isSummitCountyLocation — strict boolean wrapper', () => {
  it("only 'in' passes; both 'out' and 'unknown' fail", () => {
    assert.equal(isSummitCountyLocation({ city: 'Akron' }), true)
    assert.equal(isSummitCountyLocation({ city: 'Canton' }), false)
    assert.equal(isSummitCountyLocation({ city: 'Springfield' }), false)
    assert.equal(isSummitCountyLocation({}), false)
  })
})

describe('allowlist / blocklist hygiene', () => {
  it('the two lists never overlap', () => {
    for (const city of SUMMIT_COUNTY_CITIES) {
      assert.equal(NOT_SUMMIT_COUNTY_CITIES.has(city), false, `${city} is on both lists`)
    }
  })

  it('Uniontown (straddles the county line) stays on the allowlist only', () => {
    assert.equal(SUMMIT_COUNTY_CITIES.has('uniontown'), true)
    assert.equal(NOT_SUMMIT_COUNTY_CITIES.has('uniontown'), false)
  })
})

describe('classifySummitLocation — abbreviations + 2026-12-03 blocklist additions', () => {
  it("newly blocklisted / abbreviated non-Summit cities → 'out' with no zip", () => {
    for (const city of ['North Lima', 'Oberlin', 'Ashland', 'Bridgeport', 'Woodmere', 'Broadview hts', 'WARRENSVL HTS']) {
      assert.equal(classifySummitLocation({ city }), 'out', city)
    }
  })

  it("abbreviated Summit places → 'in'", () => {
    assert.equal(classifySummitLocation({ city: 'Boston Hts' }), 'in')
    assert.equal(classifySummitLocation({ city: 'Boston Hts.' }), 'in')
    assert.equal(classifySummitLocation({ city: 'Coventry Twp' }), 'in')
    assert.equal(classifySummitLocation({ city: 'Northfield Ctr' }), 'in')
  })

  it("unrecognized / misspelled cities stay 'unknown'", () => {
    for (const input of [{ city: '' }, { city: 'Akrn' }, { city: 'Cuyahoga Fals' }, { city: 'Springfield' }, {}]) {
      assert.equal(classifySummitLocation(input), 'unknown', JSON.stringify(input))
    }
  })

  it("every allowlist entry → 'in'; every blocklist entry → 'out'", () => {
    for (const city of SUMMIT_COUNTY_CITIES) assert.equal(classifySummitLocation({ city }), 'in', city)
    for (const city of NOT_SUMMIT_COUNTY_CITIES) assert.equal(classifySummitLocation({ city }), 'out', city)
    for (const city of NOT_SUMMIT_COUNTY_CITIES_EXACT) assert.equal(classifySummitLocation({ city }), 'out', city)
  })

  it('exact-only set never overlaps the allowlist or the free-text blocklist', () => {
    for (const city of NOT_SUMMIT_COUNTY_CITIES_EXACT) {
      assert.equal(SUMMIT_COUNTY_CITIES.has(city), false, `${city} is also on the allowlist`)
      assert.equal(NOT_SUMMIT_COUNTY_CITIES.has(city), false, `${city} is on both blocklists`)
    }
  })

  it('generic exact-only names stay off the free-text-scanned NOT_SUMMIT_COUNTY_CITIES', () => {
    // fair-housing-akron, bath-richfield-kiwanis and workz word-scan free text
    // with NOT_SUMMIT_COUNTY_CITIES; their scanners aren't exported, so guard here.
    for (const name of ['burton', 'madison', 'ashland', 'concord', 'geneva', 'bridgeport']) {
      assert.equal(NOT_SUMMIT_COUNTY_CITIES.has(name), false, name)
      assert.equal(NOT_SUMMIT_COUNTY_CITIES_EXACT.has(name), true, name)
    }
  })
})

describe('classifySummitLocation — ZIP fallback (unknown → out only)', () => {
  it('SUMMIT_AREA_ZIP3 covers the Akron/Cleveland/Canton prefixes', () => {
    assert.deepEqual([...SUMMIT_AREA_ZIP3].sort(), ['440', '441', '442', '443', '446', '447'])
  })

  it("unknown city + out-of-area ZIP → 'out'", () => {
    assert.equal(classifySummitLocation({ city: 'Smallville', zip: '43912' }), 'out')
    assert.equal(classifySummitLocation({ city: 'Smallville', zip: '43912-1234' }), 'out')
  })

  it("unknown city + in-area ZIP stays 'unknown'", () => {
    assert.equal(classifySummitLocation({ city: 'Smallville', zip: '44614' }), 'unknown')
  })

  it("allowlisted city wins over an out-of-area ZIP", () => {
    assert.equal(classifySummitLocation({ city: 'Akron', zip: '95113' }), 'in')
  })

  it('malformed ZIPs are ignored', () => {
    for (const zip of ['abc', '4431', '443120', '']) {
      assert.equal(classifySummitLocation({ city: 'Smallville', zip }), 'unknown', zip)
    }
  })

  it('coordinates still win over the ZIP', () => {
    assert.equal(classifySummitLocation({ lat: 41.0814, lng: -81.5190, zip: '95113' }), 'in')
  })
})

describe('classifySummitLocation — 2026-12 Eventbrite leak regressions (no coords)', () => {
  it("leaked non-Summit city/ZIP pairs → 'out'", () => {
    for (const [city, zip] of [
      ['Norwalk', '44857'], ['Steubenville', '43952'], ['Vermilion', '44089'],
      ['Ashland', '44805'], ['Berlin Heights', '44814'], ['Vienna Center', '44473'],
    ]) {
      assert.equal(classifySummitLocation({ city, zip }), 'out', `${city} ${zip}`)
    }
  })

  it("residual unrecognized places stay 'unknown' (review queue; venue minted unlisted)", () => {
    assert.equal(classifySummitLocation({ city: 'Sterling', zip: '44276' }), 'unknown')
    assert.equal(classifySummitLocation({ city: 'Uhrichsville', zip: '44683' }), 'unknown')
  })

  it("Summit places with Summit ZIPs → 'in'", () => {
    assert.equal(classifySummitLocation({ city: 'Fairlawn', zip: '44333' }), 'in')
    assert.equal(classifySummitLocation({ city: 'Peninsula', zip: '44264' }), 'in')
  })
})
