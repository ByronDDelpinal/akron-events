import 'dotenv/config'
import { createSign, createPrivateKey } from 'node:crypto'
import { pathToFileURL } from 'node:url'

/**
 * GA4 snapshot: yesterday's traffic metrics for the 9am morning briefing.
 *
 * Fetches activeUsers, totalUsers, and screenPageViews for yesterday from the
 * Google Analytics Data API (v1beta runReport) and prints a single JSON line
 * to stdout, e.g.:
 *
 *   {"date":"2026-08-03","activeUsers":42,"totalUsers":45,"screenPageViews":180}
 *
 * Usage:
 *   node scripts/ga-snapshot.js
 *
 * Env vars (both required):
 *   GA4_PROPERTY_ID   Numeric GA4 property id (538991588)
 *   GA4_SA_KEY_B64    Single-line base64 of the Google service-account JSON
 *                     key (the whole key file, base64-encoded)
 *
 * NOT_CONFIGURED contract: when either env var is missing or empty, the
 * script prints the literal line NOT_CONFIGURED to stdout and exits 0, so
 * callers (the morning briefing) can skip the section without treating the
 * absence of credentials as a failure. Real failures (bad key, API error)
 * print one line to stderr prefixed "ga-snapshot:" and exit 1. Error paths
 * never include key material, JWT assertions, or access tokens.
 */

const TOKEN_URL = 'https://oauth2.googleapis.com/token'
const GA_SCOPE = 'https://www.googleapis.com/auth/analytics.readonly'
const METRICS = ['activeUsers', 'totalUsers', 'screenPageViews']

/**
 * Read and validate config from env. Missing or empty env vars mean the
 * feature is intentionally unconfigured: return null. A present-but-broken
 * key is a real error: throw with a clean message that never echoes the
 * decoded payload or any key material.
 */
export function loadConfig() {
  const propertyId = (process.env.GA4_PROPERTY_ID || '').trim()
  const keyB64 = (process.env.GA4_SA_KEY_B64 || '').trim()
  if (!propertyId || !keyB64) return null

  let sa
  try {
    sa = JSON.parse(Buffer.from(keyB64, 'base64').toString('utf8'))
  } catch {
    throw new Error('GA4_SA_KEY_B64 is not valid base64-encoded JSON')
  }
  if (!sa || typeof sa !== 'object' || !sa.client_email || !sa.private_key) {
    throw new Error('service-account key is missing client_email or private_key')
  }
  try {
    createPrivateKey(sa.private_key)
  } catch {
    throw new Error('service-account private_key failed to parse as a PEM key')
  }
  return { propertyId, sa }
}

/**
 * GA4 dimension filter restricting a report to US traffic.
 *
 * Akron Pulse serves Summit County, Ohio, and the site is US-only by explicit
 * decision (no Consent Mode). Every non-US visitor seen so far has been a
 * headless crawler: 2026-09/10 a Chrome-on-Windows bot walking /events/* and
 * /organizations/* from China, then Singapore ranges, at up to 340 "users" a
 * day against ~50 real ones. Left unfiltered it reported as record traffic in
 * the morning briefing and was baked into site_metrics_daily. Applying the
 * filter at the request runner means no individual report can forget it.
 */
export const US_ONLY_FILTER = {
  filter: { fieldName: 'country', stringFilter: { matchType: 'EXACT', value: 'United States' } },
}

/**
 * Return a copy of a runReport body scoped to US traffic. An existing
 * dimensionFilter is preserved by AND-ing it with the country filter; a body
 * without one simply gains it. The input object is never mutated.
 */
export function usOnly(body) {
  const dimensionFilter = body.dimensionFilter
    ? { andGroup: { expressions: [US_ONLY_FILTER, body.dimensionFilter] } }
    : US_ONLY_FILTER
  return { ...body, dimensionFilter }
}

/**
 * GA4 dimension filter dropping the "Mozilla Compatible Agent" browser class.
 *
 * GA4 files a user agent it cannot identify as a real browser under this
 * label, and the US-only filter cannot see it when the client is US-hosted.
 * 2026-11-08 one such client, a single "user" in nine sessions, fired 5,522
 * page views at one organization page inside an hour (513 more on 11-06),
 * against about 250 real page views a day. It reported as a record day and
 * was baked into site_metrics_daily. Across the property's whole history the
 * class is about 50 of 8,350 users, so excluding it costs well under 1% of
 * real traffic and removes the only way one script can outvote every reader.
 */
export const NOT_GENERIC_AGENT_FILTER = {
  notExpression: {
    filter: { fieldName: 'browser', stringFilter: { matchType: 'EXACT', value: 'Mozilla Compatible Agent' } },
  },
}

/**
 * GA4 dimension filter dropping desktop Chrome emulating a 375x812 phone.
 *
 * 2026-12-09 a crawler began walking /events/* through a rotating proxy pool:
 * Germany, the UK, France, India, the Netherlands and Japan, plus US exits in
 * Chicago and Santa Clara. The US-only filter removes the foreign two thirds;
 * the US exits (about 30 sessions a day against about 50 real ones) were
 * baked into site_metrics_daily and read as a traffic rebound in the weekly
 * review. Every session reports Chrome at exactly 375x812, split evenly
 * between "Android" and "iOS", direct, one page, a new user each time.
 *
 * 375x812 is the iPhone X viewport and the default phone preset of headless
 * Chrome's device emulation. No Android phone reports it, and real Chrome on
 * an iPhone at that size was 24 US sessions in the four months before the
 * crawler appeared (2026-08-01 to 12-08, of about 13,400), so the exclusion
 * costs under 0.2% of real traffic. Safari at 375x812 is untouched.
 */
export const NOT_EMULATED_PHONE_FILTER = {
  notExpression: {
    andGroup: {
      expressions: [
        { filter: { fieldName: 'browser', stringFilter: { matchType: 'EXACT', value: 'Chrome' } } },
        { filter: { fieldName: 'screenResolution', stringFilter: { matchType: 'EXACT', value: '375x812' } } },
      ],
    },
  },
}

/**
 * Every non-human exclusion a stored GA4 number goes through, in the order
 * they were added. A new bot fingerprint is one more entry here, and every
 * report picks it up through realTrafficOnly().
 */
export const NOT_BOT_FILTERS = [NOT_GENERIC_AGENT_FILTER, NOT_EMULATED_PHONE_FILTER]

/**
 * The scope every stored or reported GA4 number goes through: US traffic
 * (usOnly) minus the known non-human fingerprints (NOT_BOT_FILTERS). Composes
 * exactly like usOnly: an existing dimensionFilter is kept and AND-ed, and the
 * input is never mutated.
 */
export function realTrafficOnly(body) {
  const expressions = body.dimensionFilter ? [...NOT_BOT_FILTERS, body.dimensionFilter] : [...NOT_BOT_FILTERS]
  return usOnly({ ...body, dimensionFilter: { andGroup: { expressions } } })
}

/** Base64url encoding per RFC 7515 (JWT segments). */
export function b64url(input) {
  return Buffer.from(input).toString('base64url')
}

/**
 * Mint a short-lived RS256 JWT asserting the service-account identity,
 * scoped to Analytics read-only. Exchanged for an access token below.
 */
export function mintJwt(sa) {
  const now = Math.floor(Date.now() / 1000)
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))
  const claims = b64url(
    JSON.stringify({
      iss: sa.client_email,
      scope: GA_SCOPE,
      aud: TOKEN_URL,
      iat: now,
      exp: now + 3600,
    })
  )
  const unsigned = `${header}.${claims}`
  const signature = createSign('RSA-SHA256')
    .update(unsigned)
    .sign(sa.private_key, 'base64url')
  return `${unsigned}.${signature}`
}

/**
 * fetch wrapper: 10s timeout, JSON response. Non-2xx throws with the status
 * and the response body truncated to 200 chars (Google error bodies are safe
 * to surface; our own secrets never appear in them).
 */
async function fetchJson(url, init = {}) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(10000) })
  const body = await res.text()
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} from ${url}: ${body.slice(0, 200)}`)
  }
  return JSON.parse(body)
}

/** Exchange the signed JWT for an OAuth2 access token. */
async function getAccessToken(sa) {
  const params = new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
    assertion: mintJwt(sa),
  })
  const data = await fetchJson(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params.toString(),
  })
  if (!data.access_token) {
    throw new Error('token endpoint returned no access_token')
  }
  return data.access_token
}

/** Run the GA4 report: yesterday only, three metrics, date dimension, real US traffic only. */
async function runReport(token, propertyId) {
  const url = `https://analyticsdata.googleapis.com/v1beta/properties/${propertyId}:runReport`
  return fetchJson(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(
      realTrafficOnly({
        dateRanges: [{ startDate: 'yesterday', endDate: 'yesterday' }],
        metrics: METRICS.map((name) => ({ name })),
        dimensions: [{ name: 'date' }],
      })
    ),
  })
}

/**
 * Shape the API response into the one-line JSON we print. No rows (a brand
 * new property, or zero traffic yesterday) yields all-zero metrics with no
 * date key. Metric values are matched to names via metricHeaders by index,
 * never by assumed order, since the API echoes whatever order it likes.
 */
export function formatOutput(report) {
  const out = {}
  const rows = report?.rows || []
  if (rows.length === 0) {
    for (const name of METRICS) out[name] = 0
    return out
  }

  const row = rows[0]
  const dimHeaders = report.dimensionHeaders || []
  const dateIdx = dimHeaders.findIndex((h) => h.name === 'date')
  const raw = dateIdx >= 0 ? row.dimensionValues?.[dateIdx]?.value : undefined
  if (raw && /^\d{8}$/.test(raw)) {
    out.date = `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}`
  } else if (raw) {
    out.date = raw
  }

  const metricHeaders = report.metricHeaders || []
  for (const name of METRICS) {
    const idx = metricHeaders.findIndex((h) => h.name === name)
    const value = idx >= 0 ? row.metricValues?.[idx]?.value : undefined
    out[name] = Number(value ?? 0)
  }
  return out
}

async function main() {
  try {
    const config = loadConfig()
    if (!config) {
      console.log('NOT_CONFIGURED')
      return
    }
    const token = await getAccessToken(config.sa)
    const report = await runReport(token, config.propertyId)
    console.log(JSON.stringify(formatOutput(report)))
  } catch (err) {
    console.error(`ga-snapshot: ${err instanceof Error ? err.message : String(err)}`)
    process.exitCode = 1
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main()
