/**
 * Fixture data for Summit Artspace scraper tests.
 *
 * Each fixture represents a distinct permutation of the Tribe Events Calendar
 * API response structure. Named to describe what edge case they exercise.
 */

// ── 1. Complete event with all fields populated ──────────────────────────────
export const COMPLETE_EVENT = {
  id: 5001,
  title: 'Contemporary Art Exhibition Opening',
  description: '<p>Celebrating new works by emerging <strong>local artists</strong>. Reception with refreshments.</p>',
  url: 'https://www.summitartspace.org/events/art-opening',
  website: 'https://www.summitartspace.org/events/art-opening',
  utc_start_date: '2026-05-22 17:00:00',
  utc_end_date: '2026-05-22 20:00:00',
  categories: [
    { id: 1, name: 'Exhibition', slug: 'exhibition' }
  ],
  tags: [
    { id: 50, name: 'Art', slug: 'art' },
    { id: 51, name: 'Opening Reception', slug: 'opening-reception' }
  ],
  cost: 'Free',
  cost_details: { values: [] },
  image: {
    id: 901,
    url: 'https://example.com/images/art-exhibition.jpg',
    alt: 'Contemporary Art Exhibition',
  },
  featured: false,
}

// ── 2. Event with music/concert category ────────────────────────────────────
export const MUSIC_EVENT = {
  id: 5002,
  title: 'Live Music Performance: Akron Symphony',
  description: '<p>Classical music in an intimate gallery setting.</p>',
  url: null,
  website: 'https://www.summitartspace.org/symphony',
  utc_start_date: '2026-06-19 19:00:00',
  utc_end_date: '2026-06-19 20:30:00',
  categories: [
    { name: 'Music', slug: 'music' },
    { name: 'Performance', slug: 'performance' }
  ],
  tags: [
    { name: 'Classical', slug: 'classical' }
  ],
  cost: '$15 - $25',
  cost_details: {
    values: ['15', '25']
  },
  image: {
    url: 'https://example.com/images/symphony.jpg'
  },
  featured: false,
}

// ── 3. Event with food/market category ──────────────────────────────────────
export const FOOD_MARKET_EVENT = {
  id: 5003,
  title: 'Artisan Food & Craft Market',
  description: '<p>Local vendors selling handmade goods and artisan foods.</p>',
  url: 'https://www.summitartspace.org/market',
  website: null,
  utc_start_date: '2026-07-18 10:00:00',
  utc_end_date: '2026-07-18 16:00:00',
  categories: [
    { slug: 'market' },
    { slug: 'food' }
  ],
  tags: [
    { name: 'Market', slug: 'market' },
    { name: 'Artisan', slug: 'artisan' }
  ],
  cost: 'Free',
  cost_details: {},
  image: null,
  featured: false,
}

// ── 4. Event with sports/fitness category ───────────────────────────────────
export const FITNESS_EVENT = {
  id: 5004,
  title: 'Yoga in the Gallery',
  description: '<p>Mindful yoga practice surrounded by art.</p>',
  url: null,
  website: 'https://example.com/yoga',
  utc_start_date: '2026-08-06 09:30:00',
  utc_end_date: '2026-08-06 10:45:00',
  categories: [
    { slug: 'fitness' },
    { slug: 'wellness' }
  ],
  tags: [
    { name: 'Yoga', slug: 'yoga' }
  ],
  cost: '$12',
  cost_details: {
    values: ['12']
  },
  image: {
    url: 'https://example.com/yoga-gallery.jpg'
  },
  featured: false,
}

// ── 5. Event with education/workshop category ───────────────────────────────
export const WORKSHOP_EVENT = {
  id: 5005,
  title: 'Painting Techniques Workshop',
  description: '<p>Learn contemporary painting methods from a professional artist.</p>',
  url: 'https://www.summitartspace.org/workshop',
  website: null,
  utc_start_date: '2026-06-07 13:00:00',
  utc_end_date: '2026-06-07 16:00:00',
  categories: [
    { slug: 'education' },
    { slug: 'workshop' }
  ],
  tags: [
    { name: 'Painting', slug: 'painting' },
    { name: 'Class', slug: 'class' }
  ],
  cost: '$35 - $45',
  cost_details: {
    values: ['35', '45']
  },
  image: null,
  featured: false,
}

// ── 6. Event with nonprofit/fundraiser category ─────────────────────────────
export const FUNDRAISER_EVENT = {
  id: 5006,
  title: 'Gala Benefit Dinner for the Arts',
  description: '<p>An elegant evening supporting arts education in Akron.</p>',
  url: 'https://example.com/gala',
  website: null,
  utc_start_date: '2026-09-12 18:00:00',
  utc_end_date: '2026-09-12 21:00:00',
  categories: [
    { slug: 'benefit' },
    { slug: 'fundraiser' }
  ],
  tags: [
    { name: 'Fundraiser', slug: 'fundraiser' }
  ],
  cost: '$150',
  cost_details: {
    values: ['150']
  },
  image: {
    url: 'https://example.com/gala.jpg'
  },
  featured: true,
}

// ── 7. Event with community/family category ─────────────────────────────────
export const FAMILY_EVENT = {
  id: 5007,
  title: 'Family Art Day',
  description: '<p>Create art with your family in our interactive space.</p>',
  url: 'https://www.summitartspace.org/family',
  website: null,
  utc_start_date: '2026-05-30 11:00:00',
  utc_end_date: '2026-05-30 14:00:00',
  categories: [
    { slug: 'family' }
  ],
  tags: [
    { name: 'Kids', slug: 'kids' }
  ],
  cost: '$8 per child',
  cost_details: {},
  image: null,
  featured: false,
}

// ── 8. Event with missing start date (should skip) ───────────────────────────
export const MISSING_START_DATE = {
  id: 5008,
  title: 'Upcoming Event Details TBD',
  description: 'Date to be announced.',
  url: null,
  website: null,
  utc_start_date: null,
  utc_end_date: null,
  categories: [],
  tags: [],
  cost: 'TBD',
  cost_details: {},
  image: null,
  featured: false,
}

// ── 9. Event with no description ────────────────────────────────────────────
export const NO_DESCRIPTION_EVENT = {
  id: 5009,
  title: 'Gallery Walk & Networking',
  description: null,
  url: 'https://example.com/walk',
  website: null,
  utc_start_date: '2026-05-15 18:00:00',
  utc_end_date: '2026-05-15 19:30:00',
  categories: [
    { slug: 'networking' }
  ],
  tags: [
    { name: 'Networking', slug: 'networking' }
  ],
  cost: 'Free',
  cost_details: {},
  image: null,
  featured: false,
}

// ── 10. Event defaulting to art category (no specific match) ──────────────────
export const DEFAULT_ART_EVENT = {
  id: 5010,
  title: 'Special Presentation: Film & Discussion',
  description: '<p>Documentary screening followed by artist talk.</p>',
  url: null,
  website: 'https://example.com/film-discussion',
  utc_start_date: '2026-07-24 19:00:00',
  utc_end_date: '2026-07-24 21:00:00',
  categories: [
    { slug: 'screening' }
  ],
  tags: [
    { name: 'Film', slug: 'film' }
  ],
  cost: 'Free',
  cost_details: {},
  image: {
    url: 'https://example.com/screening.jpg'
  },
  featured: false,
}

// ── 11. Event with featured flag ────────────────────────────────────────────
export const FEATURED_EVENT = {
  id: 5011,
  title: 'Season Opening: Celebrating Creative Voices',
  description: '<p>Summit Artspace proudly presents our most ambitious season yet.</p>',
  url: 'https://www.summitartspace.org/season-opening',
  website: null,
  utc_start_date: '2026-09-01 17:00:00',
  utc_end_date: '2026-09-01 19:00:00',
  categories: [
    { slug: 'opening' }
  ],
  tags: [
    { name: 'Opening', slug: 'opening' }
  ],
  cost: 'Free',
  cost_details: {},
  image: {
    url: 'https://example.com/season-opening.jpg'
  },
  featured: true,
}

// ── 12. Event with image fallback from description ──────────────────────────
export const IMAGE_IN_DESCRIPTION = {
  id: 5012,
  title: 'Artist Talk Series',
  description: '<p>Meet and engage with featured artists in our gallery.</p><img src="https://example.com/artist-talk.jpg" alt="artist talk">',
  url: null,
  website: 'https://example.com/artist-talk',
  utc_start_date: '2026-06-26 18:00:00',
  utc_end_date: '2026-06-26 19:30:00',
  categories: [
    { slug: 'talk' }
  ],
  tags: [
    { name: 'Artist Talk', slug: 'artist-talk' }
  ],
  cost: 'Free',
  cost_details: {},
  image: null,
  featured: false,
}

export const ALL_FIXTURES = [
  COMPLETE_EVENT,
  MUSIC_EVENT,
  FOOD_MARKET_EVENT,
  FITNESS_EVENT,
  WORKSHOP_EVENT,
  FUNDRAISER_EVENT,
  FAMILY_EVENT,
  MISSING_START_DATE,
  NO_DESCRIPTION_EVENT,
  DEFAULT_ART_EVENT,
  FEATURED_EVENT,
  IMAGE_IN_DESCRIPTION,
]

// ── Occurrence-assessment fixtures (assessOccurrences) ───────────────────────
// Minimal Tribe shape: only the fields assessOccurrences reads. start_date is
// the Eastern wall time; utc_* are UTC. Kept out of ALL_FIXTURES on purpose.

const occ = (id, title, startDate, utcStart, utcEnd) => ({
  id, title, start_date: startDate, utc_start_date: utcStart, utc_end_date: utcEnd,
})

// One 57-day exhibition that Tribe expanded into Fri/Sat "occurrences".
export const GHOST_SPRING_SERIES = [
  occ(7001, '2026 Spring Exhibitions', '2026-03-06 11:00:00', '2026-03-06 16:00:00', '2026-05-02 16:00:00'),
  occ(7002, '2026 Spring Exhibitions', '2026-03-07 11:00:00', '2026-03-07 16:00:00', '2026-05-03 16:00:00'),
  occ(7003, '2026  spring exhibitions ', '2026-03-13 11:00:00', '2026-03-13 15:00:00', '2026-05-09 15:00:00'),
  occ(7004, '2026 Spring Exhibitions', '2026-03-14 11:00:00', '2026-03-14 15:00:00', '2026-05-10 15:00:00'),
]

// Same-year ghost group (no stale year involved). Tribe recurrences share one
// duration, so every occurrence spans the same 13d 6h.
export const GHOST_HOLIDAY_SERIES = [
  occ(7101, 'Holiday Gift Gallery', '2026-12-04 11:00:00', '2026-12-04 16:00:00', '2026-12-17 22:00:00'),
  occ(7102, 'Holiday Gift Gallery', '2026-12-05 11:00:00', '2026-12-05 16:00:00', '2026-12-18 22:00:00'),
  occ(7103, 'Holiday Gift Gallery', '2026-12-11 11:00:00', '2026-12-11 16:00:00', '2026-12-24 22:00:00'),
]

// A 57-day exhibition plus a same-title 2-hour opening reception the next day.
export const EXHIBITION_PLUS_RECEPTION = [
  occ(7111, 'Fall Members Show', '2026-09-04 11:00:00', '2026-09-04 15:00:00', '2026-10-31 15:00:00'),
  occ(7112, 'Fall Members Show', '2026-09-05 18:00:00', '2026-09-05 22:00:00', '2026-09-06 00:00:00'),
]

// Fri–Sun festival listed once per day, every listing ending Sunday 18:00 ET
// (spans 3d / 2d / 1d + the day's hours).
export const FESTIVAL_PER_DAY = [
  occ(7121, 'Artwalk Weekend', '2026-08-14 10:00:00', '2026-08-14 14:00:00', '2026-08-16 22:00:00'),
  occ(7122, 'Artwalk Weekend', '2026-08-15 10:00:00', '2026-08-15 14:00:00', '2026-08-16 22:00:00'),
  occ(7123, 'Artwalk Weekend', '2026-08-16 10:00:00', '2026-08-16 14:00:00', '2026-08-16 22:00:00'),
]

// Same-day sessions 10–15, 11–12, 12–13 ET: the last two do not overlap each
// other, only the first. Neighbour-only checks miss 12–13.
export const OVERLAP_CHAIN = [
  occ(7131, 'Print Lab', '2026-06-20 10:00:00', '2026-06-20 14:00:00', '2026-06-20 19:00:00'),
  occ(7132, 'Print Lab', '2026-06-20 11:00:00', '2026-06-20 15:00:00', '2026-06-20 16:00:00'),
  occ(7133, 'Print Lab', '2026-06-20 12:00:00', '2026-06-20 16:00:00', '2026-06-20 17:00:00'),
]

// Genuine weekly recurrence: 2-hour class, 7-day gaps.
export const WEEKLY_CLASS_SERIES = [
  occ(7201, 'Figure Drawing Class', '2026-04-07 18:00:00', '2026-04-07 22:00:00', '2026-04-08 00:00:00'),
  occ(7202, 'Figure Drawing Class', '2026-04-14 18:00:00', '2026-04-14 22:00:00', '2026-04-15 00:00:00'),
  occ(7203, 'Figure Drawing Class', '2026-04-21 18:00:00', '2026-04-21 22:00:00', '2026-04-22 00:00:00'),
]

// True duplicate (identical start/end) plus a real occurrence a week later.
export const DUPLICATE_PLUS_WEEKLY = [
  occ(7211, 'Glass Blowing Demo', '2026-04-11 13:00:00', '2026-04-11 17:00:00', '2026-04-11 19:00:00'),
  occ(7212, 'Glass Blowing Demo', '2026-04-11 13:00:00', '2026-04-11 17:00:00', '2026-04-11 19:00:00'),
  occ(7213, 'Glass Blowing Demo', '2026-04-18 13:00:00', '2026-04-18 17:00:00', '2026-04-18 19:00:00'),
]

// Same-day overlapping sessions: 10:00–15:00 and 13:00–16:00 ET.
export const SAME_DAY_OVERLAP = [
  occ(7221, 'Kids Art Camp', '2026-07-08 10:00:00', '2026-07-08 14:00:00', '2026-07-08 19:00:00'),
  occ(7222, 'Kids Art Camp', '2026-07-08 13:00:00', '2026-07-08 17:00:00', '2026-07-08 20:00:00'),
]

export const SIX_WEEK_EXHIBITION =
  occ(7301, 'Regional Ceramics Invitational', '2026-05-01 11:00:00', '2026-05-01 15:00:00', '2026-06-12 21:00:00')

export const PAST_YEAR_TITLE =
  occ(7302, '2025 Juried Show', '2026-02-06 18:00:00', '2026-02-06 23:00:00', '2026-02-07 02:00:00')

export const SEASON_RANGE_TITLE =
  occ(7303, '2026-27 Season Opener', '2027-01-15 19:00:00', '2027-01-16 00:00:00', '2027-01-16 02:00:00')

export const CURRENT_YEAR_TITLE =
  occ(7304, 'Art 2026', '2026-06-05 17:00:00', '2026-06-05 21:00:00', '2026-06-06 00:00:00')

export const NO_YEAR_TITLE =
  occ(7305, 'Gallery Talk', '2026-06-10 18:00:00', '2026-06-10 22:00:00', '2026-06-10 23:00:00')

// Eastern start is still 2026 even though UTC has rolled into 2027.
export const EASTERN_YEAR_BOUNDARY =
  occ(7306, '2026 New Year\'s Eve Party', '2026-12-31 22:00:00', '2027-01-01 03:00:00', '2027-01-01 06:00:00')

export const MISSING_END_DATE =
  occ(7307, 'Open Studio Night', '2026-07-10 18:00:00', '2026-07-10 22:00:00', undefined)
