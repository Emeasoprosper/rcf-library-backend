// rcf-library-backend/src/data/starterPodcasts.js
// Starter podcast shows, found with the Apple iTunes Search API and tested on
// 2026-12-29 (feed read + newest episode played over https). They are added
// as PENDING by POST /api/podcasts/admin/starter-import, so an admin approves
// each one. The note tells the admin what to check before publishing.
export const STARTER_PODCASTS = [
  // ---------- Sermons ----------
  { category: 'sermons', itunesId: 1703308563, feedUrl: 'https://media.rss.com/pastoreaadeboye/feed.xml',
    adminNote: 'UNVERIFIED: not on an RCCG website; may be a fan upload. Check before publishing.' },
  { category: 'sermons', itunesId: 1698979496, feedUrl: 'https://anchor.fm/s/e5b62890/podcast/rss',
    adminNote: 'Looks official: links to theoasislagos.org (an RCCG parish).' },
  { category: 'sermons', itunesId: 1704678476, feedUrl: 'https://anchor.fm/s/e7eb6d28/podcast/rss',
    adminNote: 'UNVERIFIED: no Dunamis website link; may be a fan upload.' },
  { category: 'sermons', itunesId: 1873824527, feedUrl: 'https://media.rss.com/destroying-the-devil-s-work-through-the-anointing/feed.xml',
    adminNote: 'UNVERIFIED: feed name is not Deeper Life\'s; probably a fan upload.' },
  { category: 'sermons', itunesId: 1826850187, feedUrl: 'https://anchor.fm/s/1065bfa84/podcast/rss',
    adminNote: 'UNVERIFIED: owner says "Koinonia Global" but no official website link.' },
  { category: 'sermons', itunesId: 1684351542, feedUrl: 'https://anchor.fm/s/d8d51d98/podcast/rss',
    adminNote: 'Looks official: The Covenant Nation (Poju Oyemade), links to insightsforliving.org.' },
  { category: 'sermons', itunesId: 1522200113, feedUrl: 'https://anchor.fm/s/39f5c90c/podcast/rss',
    adminNote: 'Looks official: links to centralgospel.com (ICGC, Mensa Otabil).' },
  { category: 'sermons', itunesId: 1566864790, feedUrl: 'https://anchor.fm/s/f385cfe8/podcast/rss',
    adminNote: 'Looks official: links to houseontherock.org.ng.' },
  { category: 'sermons', itunesId: 1813318712, feedUrl: 'https://feed.podbean.com/daystarchristiancentre/feed.xml',
    adminNote: 'Looks official: owner is Daystar Christian Centre (Sam Adeyemi).' },
  { category: 'sermons', itunesId: 1462831439, feedUrl: 'https://anchor.fm/s/9ce80ac/podcast/rss',
    adminNote: 'Looks official: links to eastwoodanaba.com (Ghana).' },

  // ---------- Academics ----------
  { category: 'academics', itunesId: 81934659, feedUrl: 'https://feeds.acast.com/public/shows/0185cea5-9e3b-4b82-a887-26f91f92765f',
    adminNote: 'Official: Springer Nature (science).' },
  { category: 'academics', itunesId: 1028908750, feedUrl: 'https://feeds.simplecast.com/kwWc0lhf',
    adminNote: 'Official: Hidden Brain (psychology, how people think and learn).' },
  { category: 'academics', itunesId: 152022135, feedUrl: 'http://feeds.harvardbusiness.org/harvardbusiness/ideacast',
    adminNote: 'Official: Harvard Business Review (business).' },
  { category: 'academics', itunesId: 1150510297, feedUrl: 'https://feeds.megaphone.fm/VMP2035168248',
    adminNote: 'Official: Guy Raz / Vox Media (business, founders). Test play before publishing.' },
  { category: 'academics', itunesId: 1871494749, feedUrl: 'https://anchor.fm/s/10e1d4354/podcast/rss',
    adminNote: 'Official: TechCabal (African tech and business news).' },

  // ---------- Tutorials ----------
  { category: 'tutorials', itunesId: 1765481386, feedUrl: 'https://www.howtolearn.org.uk/feed.xml',
    adminNote: 'Study skills. Independent host (howtolearn.org.uk).' },
  { category: 'tutorials', itunesId: 1313660749, feedUrl: 'https://freecodecamp.libsyn.com/rss',
    adminNote: 'Official: freeCodeCamp (programming).' },
  { category: 'tutorials', itunesId: 919219256, feedUrl: 'http://feeds.codenewbie.org/cnpodcast.xml',
    adminNote: 'Official: CodeNewbie (programming for beginners).' },
  { category: 'tutorials', itunesId: 1253186678, feedUrl: 'https://feeds.megaphone.fm/FSI1483080183',
    adminNote: 'Official: Syntax (web development).' },
  { category: 'tutorials', itunesId: 173429229, feedUrl: 'https://feeds.acast.com/public/shows/69c1476c007cdcf83fc0964b',
    adminNote: 'Official: Grammar Girl (English grammar and writing).' },
  { category: 'tutorials', itunesId: 1832277352, feedUrl: 'https://feeds.simplecast.com/BvmH4CtL',
    adminNote: 'English vocabulary. Small independent show.' },
]
