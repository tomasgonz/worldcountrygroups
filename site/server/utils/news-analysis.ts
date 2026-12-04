import { existsSync, statSync } from 'fs'
import { join } from 'path'
import { readDataFile, dataFileMtime } from './data-file'
import { getRegistry } from './wcg'

/**
 * Analysis of the news and statements feeds for the News page:
 * stories (articles about the same event grouped across outlets), countries whose
 * coverage is rising, topic momentum, regional attention and the mix of sources.
 * Results are cached until either feed file changes.
 */

export interface NewsItem {
  id: string
  title: string
  summary: string
  url: string
  kind: 'news' | 'statement'
  source: string        // feed source id
  outlet: string        // publication or office shown to readers
  ownership: string | null
  sourceType: string
  publishedAt: string
  countries: string[]
  topics: string[]
  groups: SpecialGroup[]        // LDCs, LLDCs, SIDS the item involves: a member country is in it, or the group itself is named
  groupsNamed: SpecialGroup[]   // of those, the ones the item is about as a group (named, or their programme of action, OHRLLS …)
}

export interface Story {
  id: string
  headline: string
  url: string
  outlets: number
  items: number
  officialItems: number
  stateMediaItems: number
  countries: string[]
  topics: string[]
  groups: SpecialGroup[]
  groupsNamed: SpecialGroup[]
  firstSeen: string
  latest: string
  hourly: number[]      // items per 6-hour bucket over the story window, oldest first
  score: number
  coverage: NewsItem[]
}

// ---------- topics ----------
export const TOPICS: { id: string; label: string; re: RegExp }[] = [
  { id: 'conflict', label: 'Conflict & security', re: /\b(war|wars|attack|attacks|airstrikes?|strikes? on|missiles?|troops|ceasefire|truce|military|drones?|shelling|clashes|insurgen\w*|militants?|terror\w*|hostages?|offensive|army|armed group|peacekeep\w*|invasion|bombing)\b/i },
  { id: 'diplomacy', label: 'Diplomacy', re: /\b(talks|summit|state visit|official visit|visits?|meets|met with|bilateral|foreign ministers?|envoys?|ambassadors?|diplomat\w*|negotiat\w*|accord|memorandum|counterpart|joint statement)\b/i },
  { id: 'politics', label: 'Elections & politics', re: /\b(elections?|electoral|votes?|voters|polls?|parliament\w*|coalition|opposition|coup|protests?|protesters|cabinet|impeach\w*|referendum|constitution\w*|prime minister|president\w*)\b/i },
  { id: 'economy', label: 'Economy & trade', re: /\b(trade|tariffs?|econom\w*|inflation|gdp|investments?|debt|imf|world bank|exports?|imports?|budget|currency|markets?|growth|recession|bonds?|loans?|finance|financing|fiscal)\b/i },
  { id: 'humanitarian', label: 'Humanitarian', re: /\b(humanitarian|refugees?|displaced|famine|hunger|food insecurity|cholera|relief|aid convoy|evacuat\w*|casualties|civilians)\b/i },
  { id: 'climate', label: 'Climate & environment', re: /\b(climate|emissions|floods?|flooding|droughts?|heatwaves?|cyclones?|hurricanes?|typhoons?|wildfires?|cop\s?3\d|biodiversity|deforestation|earthquakes?)\b/i },
  { id: 'rights', label: 'Rights & justice', re: /\b(human rights|rights|courts?|icc|icj|trial|sentenced|convicted|journalists?|detention|detained|torture|executions?|freedom of|tribunal|genocide|war crimes)\b/i },
  { id: 'energy', label: 'Energy', re: /\b(oil|gas|lng|energy|electricity|power plant|opec|renewables?|solar|pipeline|nuclear power|grid)\b/i },
  { id: 'health', label: 'Health', re: /\b(health|disease|outbreaks?|vaccines?|ebola|mpox|malaria|pandemic|hospitals?|world health organi[sz]ation)\b/i },
  { id: 'migration', label: 'Migration', re: /\b(migrants?|migration|asylum|deport\w*|border crossings?|smuggling)\b/i },
  { id: 'tech', label: 'Technology & cyber', re: /\b(artificial intelligence|ai|cyber\w*|semiconductors?|chipmakers?|technology|satellites?|space agency|spacecraft)\b/i },
  { id: 'sanctions', label: 'Sanctions', re: /\b(sanctions?|embargo|asset freeze|blacklist\w*)\b/i },
  { id: 'multilateral', label: 'UN & multilateral', re: /\b(united nations|security council|general assembly|unga|\bun\b|g20|g7|brics|nato|african union|asean|european union|\beu\b|wto|unhcr|unicef|osce)\b/i },
]
/** Topic rules from news-topics.json (shared with the archive script), falling back to the list above. */
function topicRules(): { id: string; label: string; re: RegExp }[] {
  const f = readDataFile<any>('news-topics.json')
  if (!f?.topics?.length) return TOPICS
  if (_rules && _rulesSrc === f) return _rules
  try {
    _rules = f.topics.map((t: any) => ({ id: t.id, label: t.label, re: new RegExp(t.pattern, 'i') }))
    _rulesSrc = f
  } catch { _rules = TOPICS }
  return _rules!
}
let _rules: { id: string; label: string; re: RegExp }[] | null = null
let _rulesSrc: any = null
export const topicLabel = (id: string) => topicRules().find(t => t.id === id)?.label || id

function classify(text: string): string[] {
  return topicRules().filter(t => t.re.test(text)).map(t => t.id).slice(0, 4)
}

// ---------- LDCs, LLDCs and SIDS ----------
export type SpecialGroup = 'ldc' | 'lldc' | 'sids'
export const SPECIAL_GROUPS: { id: SpecialGroup; gid: string; label: string; name: string }[] = [
  { id: 'ldc', gid: 'ldcs', label: 'LDC', name: 'Least developed countries' },
  { id: 'lldc', gid: 'lldcs', label: 'LLDC', name: 'Landlocked developing countries' },
  { id: 'sids', gid: 'sids', label: 'SIDS', name: 'Small island developing States' },
]
// The group itself as the subject: its name (English, French, Spanish), its programme of action, its bodies.
// `re` ignores case; `cs` is for acronyms that are ordinary letters in lower case.
const GROUP_NAMED: Record<SpecialGroup, { re: RegExp; cs: RegExp; not?: RegExp }> = {
  ldc: {
    re: /\bleast[- ]developed (?:countr(?:y|ies)|nations?|states?|economies)\b|\b(?:doha|istanbul) programme of action\b|\bldc (?:graduation|status|category|group|fund|ministerial)\b|\bgraduat\w+ from (?:the )?(?:ldc|least[- ]developed)\b|\benhanced integrated framework\b|\btechnology bank for (?:the )?least\b|\bpays les moins avanc[eé]s\b|\bpa[ií]ses menos adelantados\b/i,
    cs: /\bLDCs?\b|\bLDC[- ]?5\b|\bPMA\b(?=.*\b(?:pays|pa[ií]ses)\b)/,
  },
  lldc: {
    re: /\bland-?locked (?:developing |least[- ]developed )?(?:countr(?:y|ies)|nations?|states?|econom(?:y|ies))\b|\b(?:awaza|vienna|almaty) programme of action\b|\bpays (?:en d[eé]veloppement )?sans littoral\b|\bpa[ií]ses (?:en desarrollo )?sin litoral\b/i,
    cs: /\bLLDCs?\b|\bLLDC[- ]?3\b/,
  },
  sids: {
    re: /\bsmall[- ]island (?:developing )?(?:states?|nations?|countr(?:y|ies)|econom(?:y|ies))\b|\balliance of small island states\b|\bantigua and barbuda agenda\b|\bsamoa pathway\b|\bmultidimensional vulnerability index\b|\bpetits [eé]tats insulaires\b|\bpeque[nñ]os estados insulares\b/i,
    cs: /\bSIDS4?\b|\bAOSIS\b|\bABAS\b/,
    not: /sudden infant|infant death|cot death|\bbab(?:y|ies)\b|\bnewborns?\b|safe sleep/i,   // the other SIDS
  },
}
// All three at once: the UN office for them, and the phrase the UN uses for the three together
const ALL_NAMED = /\bOHRLLS\b|\bUN-OHRLLS\b|high representative for the least developed|\bcountries in special situations\b|\bLDCs?, ?LLDCs? and SIDS\b/i

let _members: { reg: any; sets: Record<SpecialGroup, Set<string>> } | null = null
export function specialMembers(): Record<SpecialGroup, Set<string>> {
  const reg = getRegistry()
  if (_members?.reg === reg && _members.sets.ldc.size) return _members.sets
  const sets = Object.fromEntries(SPECIAL_GROUPS.map(g => [g.id, new Set((reg.getCountries(g.gid) || []).map((c: any) => c.iso3).filter(Boolean))])) as Record<SpecialGroup, Set<string>>
  _members = { reg, sets }
  return sets
}

/** Which of the three groups an item involves, and which of them it is about as a group. */
export function specialGroups(text: string, countries: string[]): { groups: SpecialGroup[]; groupsNamed: SpecialGroup[] } {
  const members = specialMembers()
  const all = ALL_NAMED.test(text)
  const groups: SpecialGroup[] = []
  const groupsNamed: SpecialGroup[] = []
  for (const g of SPECIAL_GROUPS) {
    const r = GROUP_NAMED[g.id]
    const named = all || r.re.test(text) || (r.cs.test(text) && !(r.not && r.not.test(text)))
    if (named) groupsNamed.push(g.id)
    if (named || countries.some(c => members[g.id].has(c))) groups.push(g.id)
  }
  return { groups, groupsNamed }
}

const inGroup = (i: { groups: SpecialGroup[]; groupsNamed: SpecialGroup[] }, group?: string, named?: boolean) => {
  if (!group) return true
  const list = named ? i.groupsNamed : i.groups
  return group === 'special' ? list.length > 0 : list.includes(group as SpecialGroup)
}

// Outlets whose ownership matters to readers (by publication name as Google News reports it)
const OUTLET_OWNERSHIP: Record<string, string> = {
  'xinhua': 'state-run (China)', 'global times': 'state-run (China)', 'cgtn': 'state-run (China)', 'china daily': 'state-run (China)',
  "people's daily": 'state-run (China)', 'tass': 'state-run (Russia)', 'rt': 'state-run (Russia)', 'sputnik': 'state-run (Russia)',
  'ria novosti': 'state-run (Russia)', 'presstv': 'state-run (Iran)', 'press tv': 'state-run (Iran)', 'irna': 'state-run (Iran)',
  'tehran times': 'state-affiliated (Iran)', 'anadolu agency': 'state-run (Türkiye)', 'trt world': 'state-run (Türkiye)',
  'al jazeera': 'state-funded (Qatar)', 'saudi press agency': 'state-run (Saudi Arabia)', 'wam': 'state-run (UAE)',
  'kcna': 'state-run (North Korea)', 'vietnamplus': 'state-run (Viet Nam)', 'bernama': 'state-owned (Malaysia)',
  'antara news': 'state-owned (Indonesia)', 'philippine news agency': 'state-run (Philippines)', 'ahram online': 'state-owned (Egypt)',
  'voice of america': 'US government-funded', 'radio free europe/radio liberty': 'US government-funded', 'france 24': 'public broadcaster (France)',
  'dw': 'publicly funded (Germany)', 'bbc': 'public broadcaster (UK)', 'nhk world': 'public broadcaster (Japan)', 'yonhap news agency': 'publicly funded (South Korea)',
}

// ---------- load and normalise ----------
const asList = (v: any): string[] => {
  if (Array.isArray(v)) return v
  if (typeof v === 'string' && v.startsWith('[')) { try { return JSON.parse(v.replace(/'/g, '"')) } catch { return [] } }
  return []
}
const cleanText = (s: string) => (s || '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;|&#160;/g, ' ').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;|&rsquo;/g, '’').replace(/\s+/g, ' ').trim()
const tidySource = (id: string) => id.replace(/^(gnews|country|region)-/, '').replace(/-/g, ' ').replace(/\b(un|eu|mfa|ohchr|ocha|icj|icc|pga|who|wfp|unhcr|unicef|bbc|dw|osce|oic|sco|adb)\b/gi, m => m.toUpperCase()).replace(/^\w/, c => c.toUpperCase())

let cache: { key: string; items: NewsItem[] } | null = null

export function loadItems(): NewsItem[] {
  const key = `${dataFileMtime('news-feed.json')}|${dataFileMtime('statements-feed.json')}|${dataFileMtime('news-config.json')}`
  if (cache?.key === key) return cache.items
  const names: Record<string, { name: string; ownership?: string }> = {}
  for (const f of ['news-config.json', 'statements-config.json']) {
    for (const s of readDataFile<any>(f)?.sources || []) names[s.id] = { name: String(s.name || s.id).replace(/ \(via Google News\)$/, ''), ownership: s.ownership }
  }
  const out: NewsItem[] = []
  const seen = new Set<string>()
  const add = (x: any, kind: 'news' | 'statement') => {
    const title = cleanText(x.title)
    if (!title || !x.publishedAt) return
    const k = (x.url || '') + '|' + title.toLowerCase()
    if (seen.has(k)) return
    seen.add(k)
    let summary = cleanText(x.description || x.excerpt || '')
    if (summary.toLowerCase().startsWith(title.toLowerCase().slice(0, 40))) summary = ''
    const meta = names[x.source] || { name: tidySource(x.source || '') }
    const searchSource = /^(country|region|coverage)-|^gnews-/.test(x.source || '') || meta.name.endsWith('news')
    const outlet = cleanText(x.outlet || '') || (searchSource ? meta.name : meta.name)
    const ownership = x.sourceOwnership || OUTLET_OWNERSHIP[outlet.toLowerCase()] || meta.ownership || null
    const topics = classify(`${title} ${summary}`)
    const countries = asList(x.countries).concat(x.country && !asList(x.countries).includes(x.country) ? [x.country] : [])
    out.push({
      id: x.id || k, title, summary: summary.slice(0, 280), url: x.url, kind, source: x.source, outlet, ownership,
      sourceType: kind === 'statement' ? (x.sourceType || 'official') : (x.sourceType || 'news'),
      publishedAt: x.publishedAt, countries,
      topics, ...specialGroups(`${title} ${summary}`, countries),
    })
  }
  for (const a of readDataFile<any>('news-feed.json')?.articles || []) add(a, 'news')
  for (const s of readDataFile<any>('statements-feed.json')?.statements || []) if (s.source !== 'un-webtv-schedule') add(s, 'statement')
  out.sort((a, b) => b.publishedAt.localeCompare(a.publishedAt))
  cache = { key, items: out }
  analysisCache.clear()
  return out
}

// ---------- archive (every item ever collected; written by scripts/archive_feeds.py) ----------
const DATA_DIR = process.env.WCG_SITE_DATA || join(process.env.HOME || '/home/exedev', 'worldcountrygroups/site/server/data')
const ARCHIVE = join(DATA_DIR, 'archive.db')
let adb: any = null
let adbIno = 0
function archiveDb(): any | null {
  if (!existsSync(ARCHIVE)) return null
  const ino = statSync(ARCHIVE).ino
  if (adb && ino === adbIno) return adb
  try { adb?.close() } catch {}
  const { DatabaseSync } = (process as any).getBuiltinModule('node:sqlite')
  adb = new DatabaseSync(ARCHIVE, { readOnly: true })
  adbIno = ino
  return adb
}

/** Daily counts per country or topic from the archive (news only unless kind is given). */
function archiveDaily(field: 'countries' | 'topics', dayKeys: string[], kind = 'news'): Map<string, number[]> | null {
  const db = archiveDb()
  if (!db) return null
  const table = field === 'countries' ? 'item_countries' : 'item_topics'
  const col = field === 'countries' ? 'iso3' : 'topic'
  const idx = new Map(dayKeys.map((d, i) => [d, i]))
  const rows = db.prepare(`SELECT day, ${col} AS k, COUNT(*) AS n FROM ${table} WHERE kind = ? AND day >= ? AND day <= ? GROUP BY day, ${col}`)
    .all(kind, dayKeys[0], dayKeys[dayKeys.length - 1]) as any[]
  const out = new Map<string, number[]>()
  for (const r of rows) {
    const i = idx.get(r.day)
    if (i === undefined) continue
    if (!out.has(r.k)) out.set(r.k, new Array(dayKeys.length).fill(0))
    out.get(r.k)![i] = r.n
  }
  return out
}

export function archiveStats(): { items: number; news: number; statements: number; firstDay: string | null; daysWithNews: number } | null {
  const db = archiveDb()
  if (!db) return null
  const r = db.prepare("SELECT COUNT(*) AS items, SUM(kind = 'news') AS news FROM items").get() as any
  // Some searches return items weeks old, so history counts from when collecting began
  const c = db.prepare("SELECT MIN(substr(archived_at, 1, 10)) AS first FROM items").get() as any
  const first = c.first || new Date().toISOString().slice(0, 10)
  const days = Math.max(0, Math.round((Date.now() - new Date(first + 'T00:00:00Z').getTime()) / 86400_000))
  return { items: r.items, news: r.news || 0, statements: r.items - (r.news || 0), firstDay: first, daysWithNews: days }
}

// ---------- story clustering ----------
const STOP = new Set(('the a an and or of to in on for with by at from as is are was were be been this that these those it its their our we you they he she his her ' +
  'after before over under amid says said say new news live update updates latest report reports first more than into about against during will would could ' +
  'not no can may also how why what who when where which today week year years day days one two three four five six seven eight nine ten us vs via ' +
  'statement press release remarks minister ministers president government official officials meeting meets visit talks').split(' '))

function tokens(title: string): Set<string> {
  const out = new Set<string>()
  for (let w of title.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').match(/[a-z0-9]+/g) || []) {
    if (w.length < 3 || STOP.has(w)) continue
    if (w.length > 4 && w.endsWith('s') && !w.endsWith('ss')) w = w.slice(0, -1)
    out.add(w)
  }
  return out
}

function overlap(a: Set<string>, b: Set<string>): number {
  let n = 0
  for (const x of a) if (b.has(x)) n++
  return n
}

const analysisCache = new Map<string, any>()

export interface AnalysisFilters {
  days?: number; country?: string; topic?: string; region?: string; q?: string; kind?: 'news' | 'statement' | 'all'
  group?: SpecialGroup | 'special'   // items involving LDCs, LLDCs or SIDS ('special': any of the three)
  named?: boolean                    // with group: only items about the group itself, not just a member country
}
/** The group filter as the API reads it from a query. */
export function groupFilter(q: Record<string, any>): Pick<AnalysisFilters, 'group' | 'named'> {
  const g = String(q.group || '').toLowerCase()
  if (!['ldc', 'lldc', 'sids', 'special'].includes(g)) return {}
  return { group: g as any, ...(q.named === '1' || q.named === 'true' ? { named: true } : {}) }
}

function regionMap(): Record<string, string> {
  const stats = readDataFile<any>('country-stats.json') || {}
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries<any>(stats)) if (k !== '_meta' && v?.iso3 && v.region) out[v.iso3] = v.region
  return out
}

function filtered(items: NewsItem[], f: AnalysisFilters, regions: Record<string, string>) {
  const q = (f.q || '').toLowerCase().trim()
  return items.filter(i =>
    (!f.country || i.countries.includes(f.country)) &&
    (!f.topic || i.topics.includes(f.topic)) &&
    (!f.region || i.countries.some(c => regions[c] === f.region)) &&
    inGroup(i, f.group, f.named) &&
    (!f.kind || f.kind === 'all' || i.kind === f.kind) &&
    (!q || `${i.title} ${i.summary} ${i.outlet}`.toLowerCase().includes(q)))
}

export function buildStories(items: NewsItem[], hours: number): Story[] {
  const now = Date.now()
  const cut = new Date(now - hours * 3600_000).toISOString()
  const pool = items.filter(i => i.publishedAt >= cut && i.publishedAt <= new Date(now + 3600_000).toISOString())
  type C = { tok: Set<string>; countries: Set<string>; members: NewsItem[] }
  const clusters: C[] = []
  for (const it of pool) {
    const t = tokens(it.title)
    if (t.size < 2) continue
    let best: C | null = null
    let bestScore = 0
    for (const c of clusters) {
      const ov = overlap(t, c.tok)
      if (ov < 2) continue
      const coeff = ov / Math.min(t.size, c.tok.size)
      const sharedCountry = it.countries.some(x => c.countries.has(x))
      const ok = (ov >= 3 && coeff >= 0.45) || (ov >= 2 && coeff >= 0.6 && sharedCountry)
      if (ok && coeff + (sharedCountry ? 0.2 : 0) > bestScore) { best = c; bestScore = coeff + (sharedCountry ? 0.2 : 0) }
    }
    if (best) {
      best.members.push(it)
      if (best.members.length <= 4) for (const x of t) best.tok.add(x)
      for (const c of it.countries) best.countries.add(c)
    } else {
      clusters.push({ tok: new Set(t), countries: new Set(it.countries), members: [it] })
    }
  }
  const buckets = Math.max(1, Math.ceil(hours / 6))
  const stories: Story[] = clusters.map((c) => {
    const m = c.members
    const outlets = new Set(m.map(x => x.outlet.toLowerCase()))
    const latest = m.reduce((a, x) => (x.publishedAt > a ? x.publishedAt : a), '')
    const first = m.reduce((a, x) => (x.publishedAt < a ? x.publishedAt : a), latest)
    // headline: prefer an official or wire item that shares the most words with the rest
    const rank = (x: NewsItem) => overlap(tokens(x.title), c.tok) + (x.kind === 'statement' ? 1 : 0) + (['wire', 'official'].includes(x.sourceType) ? 0.5 : 0)
    const head = [...m].sort((a, b) => rank(b) - rank(a))[0]
    const countryCount = new Map<string, number>()
    for (const x of m) for (const k of x.countries) countryCount.set(k, (countryCount.get(k) || 0) + 1)
    const topicCount = new Map<string, number>()
    for (const x of m) for (const k of x.topics) topicCount.set(k, (topicCount.get(k) || 0) + 1)
    const hourly = new Array(buckets).fill(0)
    for (const x of m) {
      const ago = (now - new Date(x.publishedAt).getTime()) / 3600_000
      const b = buckets - 1 - Math.min(buckets - 1, Math.max(0, Math.floor(ago / 6)))
      hourly[b]++
    }
    // a group marks the story when an item is about the group itself, or a third of its items involve a member
    const groupsNamed = SPECIAL_GROUPS.map(g => g.id).filter(g => m.some(x => x.groupsNamed.includes(g)))
    const groups = SPECIAL_GROUPS.map(g => g.id).filter(g => groupsNamed.includes(g) || m.filter(x => x.groups.includes(g)).length * 3 >= m.length)
    const ageH = (now - new Date(latest).getTime()) / 3600_000
    const score = (outlets.size + 0.5 * m.filter(x => x.kind === 'statement').length) * Math.exp(-ageH / 36)
    return {
      id: head.id, headline: head.title, url: head.url, outlets: outlets.size, items: m.length,
      officialItems: m.filter(x => x.kind === 'statement').length,
      stateMediaItems: m.filter(x => x.ownership && /state|government/i.test(x.ownership)).length,
      countries: [...countryCount.entries()].sort((a, b) => b[1] - a[1]).map(e => e[0]).slice(0, 6),
      topics: [...topicCount.entries()].sort((a, b) => b[1] - a[1]).map(e => e[0]).slice(0, 3),
      groups, groupsNamed,
      firstSeen: first, latest, hourly, score,
      coverage: [...m].sort((a, b) => b.publishedAt.localeCompare(a.publishedAt)).slice(0, 25),
    }
  })
  return stories.filter(s => s.outlets >= 2).sort((a, b) => b.score - a.score)
}

function dailySeries(items: NewsItem[], days: number, keyOf: (i: NewsItem) => string[]) {
  const today = new Date()
  const dayKeys: string[] = []
  for (let i = days - 1; i >= 0; i--) dayKeys.push(new Date(today.getTime() - i * 86400_000).toISOString().slice(0, 10))
  const idx = new Map(dayKeys.map((d, i) => [d, i]))
  const series = new Map<string, number[]>()
  for (const it of items) {
    const di = idx.get(it.publishedAt.slice(0, 10))
    if (di === undefined) continue
    for (const k of keyOf(it)) {
      if (!series.has(k)) series.set(k, new Array(days).fill(0))
      series.get(k)![di]++
    }
  }
  return { dayKeys, series }
}

/** Recent (last 2 days) vs baseline (the days before), as a smoothed ratio. */
function momentum(s: number[], from = 0) {
  const recent = s.slice(-2).reduce((a, b) => a + b, 0) / 2
  const base = s.slice(Math.max(0, from), -2)
  const baseline = base.length ? base.reduce((a, b) => a + b, 0) / base.length : 0
  return { recent, baseline, ratio: (recent + 1) / (baseline + 1), total: s.reduce((a, b) => a + b, 0) }
}

export function newsAnalysis(f: AnalysisFilters) {
  const items = loadItems()
  const key = JSON.stringify(f)
  if (analysisCache.has(key)) return analysisCache.get(key)
  const regions = regionMap()
  const reg = getRegistry()
  const name = (iso3: string) => reg.getCountryMembership(iso3)?.name || iso3
  const iso2 = (iso3: string) => (reg.getCountryMembership(iso3) as any)?.iso2 || ''
  const days = Math.min(365, Math.max(7, f.days || 14))
  const scoped = filtered(items, f, regions)
  const news = scoped.filter(i => i.kind === 'news')

  const stories = buildStories(scoped, 72).slice(0, 30)

  // countries: from the daily history when nothing is filtered, else from the items in the feed
  const unfiltered = !f.country && !f.topic && !f.region && !f.q && !f.group && (!f.kind || f.kind === 'all')
  const dayList: string[] = []
  for (let i = days - 1; i >= 0; i--) dayList.push(new Date(Date.now() - i * 86400_000).toISOString().slice(0, 10))
  const fromHistory = (field: 'countries' | 'topics') => ({ dayKeys: dayList, series: archiveDaily(field, dayList) || dailySeries(news, days, i => (field === 'countries' ? i.countries : i.topics)).series })
  const arch = archiveStats()
  const historyDays = arch?.daysWithNews || 0
  const { dayKeys, series: cSeries } = unfiltered ? fromHistory('countries') : dailySeries(news, days, i => i.countries)
  // days before collection began are incomplete: leave them out of baselines
  const startIdx = Math.max(0, dayKeys.findIndex(d => d >= (arch?.firstDay || dayKeys[0])))
  const countries = [...cSeries.entries()].map(([c, s]) => ({ iso3: c, iso2: iso2(c), name: name(c), series: s, ...momentum(s, startIdx) }))
  // a trend needs a baseline: at least a week of days with real volume
  const trendsReady = historyDays >= 8
  const rising = trendsReady ? countries.filter(c => c.recent >= 3 && c.baseline > 0 && c.iso3 !== f.country).sort((a, b) => b.ratio - a.ratio).slice(0, 10) : []
  const last48 = [...countries].sort((a, b) => b.recent - a.recent).slice(0, 10)
  const mostCovered = [...countries].sort((a, b) => b.total - a.total).slice(0, 12)

  // topics
  const { series: tSeries } = unfiltered ? fromHistory('topics') : dailySeries(news, days, i => (i.topics.length ? i.topics : ['other']))
  const topics = [...tSeries.entries()].filter(([t]) => t !== 'other')
    .map(([t, s]) => ({ id: t, label: topicLabel(t), series: s, ...momentum(s, startIdx) }))
    .sort((a, b) => b.total - a.total)

  // regions (last 7 days vs the 7 before)
  const now = Date.now()
  const d7 = new Date(now - 7 * 86400_000).toISOString()
  const d14 = new Date(now - 14 * 86400_000).toISOString()
  const regionCount = new Map<string, { now: number; before: number }>()
  for (const i of news) {
    const rs = new Set(i.countries.map(c => regions[c]).filter(Boolean))
    for (const r of rs) {
      const e = regionCount.get(r) || { now: 0, before: 0 }
      if (i.publishedAt >= d7) e.now++
      else if (i.publishedAt >= d14) e.before++
      regionCount.set(r, e)
    }
  }
  const regionList = [...regionCount.entries()].map(([r, v]) => ({ region: r, ...v })).sort((a, b) => b.now - a.now)

  // source mix (last 7 days)
  const recent = scoped.filter(i => i.publishedAt >= d7)
  const mix = new Map<string, number>()
  for (const i of recent) {
    const k = i.kind === 'statement' ? 'official' : i.ownership && /state|government/i.test(i.ownership) ? 'state media' : ['specialist-media', 'think-tank'].includes(i.sourceType) ? 'specialist' : i.sourceType === 'national-agency' ? 'national agency' : 'independent media'
    mix.set(k, (mix.get(k) || 0) + 1)
  }
  const untagged = news.filter(i => !i.topics.length).length

  // one country in focus: its daily coverage from the archive (complete, not just the live feed)
  let focus: any = null
  if (f.country) {
    const fd: string[] = []
    for (let i = 29; i >= 0; i--) fd.push(new Date(Date.now() - i * 86400_000).toISOString().slice(0, 10))
    const news30 = archiveDaily('countries', fd)?.get(f.country) || new Array(30).fill(0)
    const st30 = archiveDaily('countries', fd, 'statement')?.get(f.country) || new Array(30).fill(0)
    focus = { iso3: f.country, days: fd, news: news30, statements: st30, collectingSince: arch?.firstDay || null }
  }
  // LDCs, LLDCs and SIDS: what involves each over the last 7 days (with the other filters, whichever group is chosen)
  const members = specialMembers()
  const pool7 = (f.group ? filtered(items, { ...f, group: undefined, named: undefined }, regions) : scoped).filter(i => i.publishedAt >= d7)
  const special = SPECIAL_GROUPS.map((g) => {
    const mine = pool7.filter(i => i.groups.includes(g.id))
    const per = new Map<string, number>()
    for (const i of mine) for (const c of i.countries) if (members[g.id].has(c)) per.set(c, (per.get(c) || 0) + 1)
    return {
      id: g.id, label: g.label, name: g.name, members: [...members[g.id]],
      items: mine.length, named: mine.filter(i => i.groupsNamed.includes(g.id)).length,
      statements: mine.filter(i => i.kind === 'statement').length,
      top: [...per.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([c, n]) => ({ iso3: c, name: name(c), iso2: iso2(c), n })),
    }
  })
  const specialAny = pool7.filter(i => i.groups.length).length
  const metaIsos = new Set<string>([...stories.flatMap(st => [...st.countries, ...st.coverage.flatMap(c => c.countries)]), ...cSeries.keys()])
  const countryMeta = Object.fromEntries([...metaIsos].map(c => [c, { name: name(c), iso2: iso2(c) }]))
  const out = {
    generatedAt: new Date().toISOString(),
    countryMeta,
    filters: f,
    totals: { items: scoped.length, news: news.length, statements: scoped.length - news.length, outlets: new Set(scoped.map(i => i.outlet.toLowerCase())).size, countries: cSeries.size, topicCoverage: news.length ? 1 - untagged / news.length : 0 },
    days: dayKeys,
    stories,
    rising, last48, mostCovered, topics, focus,
    special: { groups: special, any: specialAny, of: pool7.length },
    trends: { ready: trendsReady, historyDays, historyStart: arch?.firstDay || null },
    archive: arch,
    regions: regionList,
    regionNames: [...new Set(Object.values(regions))].sort(),
    mix: [...mix.entries()].map(([k, v]) => ({ kind: k, count: v })).sort((a, b) => b.count - a.count),
  }
  analysisCache.set(key, out)
  if (analysisCache.size > 60) analysisCache.delete(analysisCache.keys().next().value as string)
  return out
}

// Words that may name a group, for the archive's SQL (LIKE ignores case; the exact reading is specialGroups)
const ARCHIVE_WORDS: Record<SpecialGroup, string[]> = {
  ldc: ['least developed', 'least-developed', 'LDC', 'Doha Programme of Action', 'moins avanc', 'menos adelantados'],
  lldc: ['landlocked', 'land-locked', 'LLDC', 'Awaza Programme', 'sans littoral', 'sin litoral'],
  sids: ['small island', 'SIDS', 'AOSIS', 'Antigua and Barbuda Agenda', 'insulaires', 'insulares'],
}

/** The plain stream, newest first, with the same filters. */
export function newsStream(f: AnalysisFilters, offset = 0, limit = 40) {
  const regions = regionMap()
  const live = filtered(loadItems(), f, regions)
  let page = live.slice(offset, offset + limit)
  let total = live.length
  // past the live feed, continue with older items from the archive
  const db = archiveDb()
  if (db) {
    const oldestLive = loadItems().reduce((m, i) => (i.publishedAt < m ? i.publishedAt : m), '9999')
    const where: string[] = ['i.published_at < ?']
    const params: any[] = [oldestLive]
    let from = 'items i'
    if (f.country) { from += ' JOIN item_countries c ON c.item_id = i.id'; where.push('c.iso3 = ?'); params.push(f.country) }
    if (f.topic) { from += ' JOIN item_topics t ON t.item_id = i.id'; where.push('t.topic = ?'); params.push(f.topic) }
    if (f.kind && f.kind !== 'all') { where.push('i.kind = ?'); params.push(f.kind) }
    if (f.q) { where.push("(i.title || ' ' || i.summary || ' ' || i.outlet) LIKE ?"); params.push(`%${f.q}%`) }
    if (f.group) {
      // a wide net in SQL (a member country, or words that may name the group); each row is then read exactly below
      const ids = SPECIAL_GROUPS.map(g => g.id).filter(g => f.group === 'special' || f.group === g)
      const isos = [...new Set(ids.flatMap(g => [...specialMembers()[g]]))]
      const words = ['OHRLLS', 'special situations', ...ids.flatMap(g => ARCHIVE_WORDS[g])]
      const text = "(i.title || ' ' || coalesce(i.summary, ''))"
      const any = words.map(() => `${text} LIKE ?`)
      if (!f.named && isos.length) any.push(`i.id IN (SELECT item_id FROM item_countries WHERE iso3 IN (${isos.map(() => '?').join(',')}))`)
      where.push(`(${any.join(' OR ')})`)
      params.push(...words.map(w => `%${w}%`), ...(f.named ? [] : isos))
    }
    const older = (db.prepare(`SELECT COUNT(*) AS n FROM ${from} WHERE ${where.join(' AND ')}`).get(...params) as any).n as number
    total += older
    if (page.length < limit && older) {
      const skip = Math.max(0, offset - live.length)
      const rows = db.prepare(`SELECT i.* FROM ${from} WHERE ${where.join(' AND ')} ORDER BY i.published_at DESC LIMIT ? OFFSET ?`)
        .all(...params, limit - page.length, skip) as any[]
      const extra: NewsItem[] = rows.map((r) => {
        const countries = parseCountries(r.countries)
        return {
          id: r.id, title: r.title, summary: r.summary || '', url: r.url, kind: r.kind, source: r.source, outlet: r.outlet,
          ownership: r.ownership, sourceType: r.source_type, publishedAt: r.published_at,
          countries, topics: JSON.parse(r.topics || '[]'), ...specialGroups(`${r.title} ${r.summary || ''}`, countries),
        }
      }).filter(i => (!f.region || i.countries.some(c => regions[c] === f.region)) && inGroup(i, f.group, f.named))
      page = [...page, ...extra]
    }
  }
  const reg = getRegistry()
  const isos = new Set(page.flatMap(i => i.countries))
  const countryMeta = Object.fromEntries([...isos].map(c => [c, { name: reg.getCountryMembership(c)?.name || c, iso2: (reg.getCountryMembership(c) as any)?.iso2 || '' }]))
  return { total, items: page, countryMeta }
}

/** Search the archive by country, words and date range (for the Ask desk). */
export function archiveSearch(o: { iso3?: string | null; words?: string[]; from?: string; to?: string; kind?: 'news' | 'statement'; limit?: number }) {
  const db = archiveDb()
  if (!db) return []
  const where: string[] = ['i.day >= ?', 'i.day <= ?']
  const params: any[] = [o.from || '0000', o.to || '9999']
  let from = 'items i'
  if (o.iso3) { from = 'item_countries c JOIN items i ON i.id = c.item_id'; where.push('c.iso3 = ?'); params.push(o.iso3) }
  if (o.kind) { where.push('i.kind = ?'); params.push(o.kind) }
  for (const w of (o.words || []).slice(0, 6)) { where.push("(i.title || ' ' || i.summary) LIKE ?"); params.push(`%${w}%`) }
  return db.prepare(`SELECT i.id, i.kind, i.outlet, i.ownership, i.title, i.summary, i.url, i.published_at AS publishedAt, i.countries
                     FROM ${from} WHERE ${where.join(' AND ')} ORDER BY i.published_at DESC LIMIT ?`).all(...params, Math.min(40, o.limit || 15)) as any[]
}

/** Items archived after a moment (for alerts): optionally only some countries, kinds or words. */
export function archiveSince(sinceIso: string, o: { iso3s?: string[]; kind?: 'news' | 'statement'; words?: string[]; limit?: number } = {}) {
  const db = archiveDb()
  if (!db) return []
  const where: string[] = ['i.archived_at > ?', "i.day >= ?"]
  const params: any[] = [sinceIso, new Date(Date.now() - 10 * 86400_000).toISOString().slice(0, 10)]
  let from = 'items i'
  if (o.iso3s?.length) { from = 'item_countries c JOIN items i ON i.id = c.item_id'; where.push(`c.iso3 IN (${o.iso3s.map(() => '?').join(',')})`); params.push(...o.iso3s) }
  if (o.kind) { where.push('i.kind = ?'); params.push(o.kind) }
  if (o.words?.length) { where.push(`(${o.words.map(() => "(' ' || lower(i.title) || ' ') LIKE ?").join(' OR ')})`); params.push(...o.words.map(w => `%${w.toLowerCase()}%`)) }
  const sel = o.iso3s?.length ? 'SELECT i.*, c.iso3 AS matched' : 'SELECT i.*, NULL AS matched'
  return db.prepare(`${sel} FROM ${from} WHERE ${where.join(' AND ')} ORDER BY i.published_at DESC LIMIT ?`).all(...params, Math.min(500, o.limit || 200)) as any[]
}

/** Items archived after a moment that are about LDCs, LLDCs or SIDS as groups (for alerts), each with its groups. */
export function archiveSinceGroups(sinceIso: string, limit = 300) {
  const db = archiveDb()
  if (!db) return []
  const words = ['OHRLLS', 'special situations', ...SPECIAL_GROUPS.flatMap(g => ARCHIVE_WORDS[g.id])]
  const rows = db.prepare(`SELECT i.* FROM items i WHERE i.archived_at > ? AND i.day >= ?
                           AND (${words.map(() => "(i.title || ' ' || coalesce(i.summary, '')) LIKE ?").join(' OR ')})
                           ORDER BY i.published_at DESC LIMIT ?`)
    .all(sinceIso, new Date(Date.now() - 10 * 86400_000).toISOString().slice(0, 10), ...words.map(w => `%${w}%`), limit) as any[]
  return rows.map(r => ({ ...r, ...specialGroups(`${r.title} ${r.summary || ''}`, parseCountries(r.countries)) })).filter(r => r.groupsNamed.length)
}

/** News about a set of countries over the last days: per-country counts (with the period before), topics and latest items. */
export function archiveForCountries(isos: string[], days = 7, limit = 12) {
  const db = archiveDb()
  if (!db || !isos.length) return null
  const today = new Date()
  const from = new Date(today.getTime() - days * 86400_000).toISOString().slice(0, 10)
  const before = new Date(today.getTime() - 2 * days * 86400_000).toISOString().slice(0, 10)
  const marks = isos.map(() => '?').join(',')
  const counts = db.prepare(`SELECT iso3, SUM(day >= ?) AS n, SUM(day < ?) AS prev FROM item_countries
                             WHERE kind = 'news' AND day >= ? AND iso3 IN (${marks}) GROUP BY iso3`)
    .all(from, from, before, ...isos) as any[]
  const topics = db.prepare(`SELECT t.topic AS topic, COUNT(DISTINCT t.item_id) AS n FROM item_topics t
                             JOIN item_countries c ON c.item_id = t.item_id
                             WHERE t.kind = 'news' AND t.day >= ? AND c.iso3 IN (${marks}) GROUP BY t.topic ORDER BY n DESC LIMIT 8`)
    .all(from, ...isos) as any[]
  const items = db.prepare(`SELECT DISTINCT i.id, i.kind, i.outlet, i.title, i.url, i.published_at AS publishedAt, i.countries
                            FROM item_countries c JOIN items i ON i.id = c.item_id
                            WHERE c.day >= ? AND c.iso3 IN (${marks}) ORDER BY i.published_at DESC LIMIT ?`)
    .all(from, ...isos, limit * 3) as any[]
  const seen = new Set<string>()
  const latest = items.filter((i) => {
    const k = String(i.title || '').toLowerCase().slice(0, 60)
    if (seen.has(k)) return false
    seen.add(k)
    return true
  }).slice(0, limit).map(i => ({ ...i, countries: parseCountries(i.countries).filter(c => isos.includes(c)) }))
  // distinct articles: one that mentions several members counts once in the total (and once for each member below)
  const tot = db.prepare(`SELECT COUNT(DISTINCT CASE WHEN day >= ? THEN item_id END) AS n, COUNT(DISTINCT CASE WHEN day < ? THEN item_id END) AS prev
                          FROM item_countries WHERE kind = 'news' AND day >= ? AND iso3 IN (${marks})`).get(from, from, before, ...isos) as any
  const total = tot?.n || 0
  // the week before only counts once the archive covers all of it
  const first = (db.prepare("SELECT substr(MIN(archived_at), 1, 10) AS d FROM items WHERE kind = 'news'").get() as any)?.d || '9999'
  const prev = first <= before ? tot?.prev || 0 : null
  return {
    days, total, prev, archiveSince: first,
    byCountry: counts.map(c => ({ iso3: c.iso3, n: c.n || 0, prev: prev === null ? null : c.prev || 0 })).filter(c => c.n > 0).sort((a, b) => b.n - a.n),
    topics: topics.map(t => ({ id: t.topic, label: topicLabel(t.topic), n: t.n })),
    latest,
  }
}

function parseCountries(v: any): string[] {
  try {
    const a = JSON.parse(v || '[]')
    return Array.isArray(a) ? a : []
  } catch {
    return []
  }
}

/** How many archived items about a country since a day, by kind (news / statement). */
export function archiveCounts(iso3: string, fromDay: string): { news: number; statement: number } {
  const db = archiveDb()
  if (!db) return { news: 0, statement: 0 }
  const rows = db.prepare('SELECT kind, COUNT(*) AS n FROM item_countries WHERE iso3 = ? AND day >= ? GROUP BY kind').all(iso3, fromDay) as any[]
  const out = { news: 0, statement: 0 }
  for (const r of rows) if (r.kind === 'news' || r.kind === 'statement') out[r.kind as 'news' | 'statement'] = r.n
  return out
}
