// Collects the numbers, looks for trouble, and writes data/latest.json.
// It has no dependencies. Run it with: node collect.mjs
import { readFile, writeFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'

const DAY = 864e5
const isoDay = t => new Date(t).toISOString().slice(0, 10)
const wait = ms => new Promise(r => setTimeout(r, ms))

export async function get(url, { headers = {}, tries = 3, pause = 5000, as = 'json' } = {}) {
  let last
  for (let i = 0; i < tries; i++) {
    if (i) await wait(pause * i)
    try {
      const res = await fetch(url, {
        headers: { 'user-agent': 'scoreboard', ...headers },
        signal: AbortSignal.timeout(20000)
      })
      if (res.ok) return as === 'json' ? await res.json() : await res.text()
      last = new Error(`${new URL(url).host} answered ${res.status}`)
    } catch (e) {
      last = new Error(`${new URL(url).host} didn't answer (${e.cause?.code ?? e.name})`)
    }
  }
  throw last
}

// ---- where the numbers come from. Each returns a list of things with a total.

export const sources = {
  // Counts every day since a package began, so its history is complete from the first run
  async npm(config, o) {
    const found = await get(`https://registry.npmjs.org/-/v1/search?text=maintainer:${config.npm}&size=250`, o)
    const list = []
    for (const { package: p } of found.objects) {
      const { time } = await get(`https://registry.npmjs.org/${p.name}`, o)
      const days = []
      // npm hands out at most 18 months at a time
      for (let from = Date.parse(isoDay(Date.parse(time.created))); from <= Date.now(); from += 366 * DAY) {
        const to = Math.min(from + 365 * DAY, Date.now())
        const range = await get(`https://api.npmjs.org/downloads/range/${isoDay(from)}:${isoDay(to)}/${p.name}`, o)
          .catch(e => { if (/404/.test(e.message)) return { downloads: [] }; throw e })
        days.push(...range.downloads)
      }
      let total = 0
      const history = days.map(d => [d.day, total += d.downloads])
      // The newest day or two read 0 until npm has counted them
      for (let i = 1; i <= 2 && history.length > 1 && !days.at(-i).downloads; i++) history.pop()
      list.push({ id: `npm:${p.name}`, name: p.name, where: 'npm', unit: 'downloads', url: `https://www.npmjs.com/package/${p.name}`, version: p.version, released: isoDay(Date.parse(p.date)), total, history })
    }
    return list
  },

  async rubygems(config, o) {
    const gems = await get(`https://rubygems.org/api/v1/owners/${config.rubygems}/gems.json`, o)
    return gems.map(g => ({ id: `rubygems:${g.name}`, name: g.name, where: 'RubyGems', unit: 'downloads', url: `https://rubygems.org/gems/${g.name}`, version: g.version, released: g.version_created_at?.slice(0, 10), total: g.downloads }))
  },

  async greasyfork(config, o) {
    const user = await get(`https://api.greasyfork.org/en/users/${config.greasyfork}.json`, o)
    return (user.scripts ?? []).filter(s => !s.deleted).map(s => ({ id: `greasyfork:${s.id}`, name: s.name.split(' - ')[0], where: 'Greasy Fork', unit: 'installs', url: s.url, version: s.version, released: s.code_updated_at?.slice(0, 10), total: s.total_installs }))
  },

  async github(config, o) {
    const repos = []
    for (let page = 1; ; page++) {
      const some = await get(`https://api.github.com/users/${config.github}/repos?type=owner&per_page=100&page=${page}`, o)
      repos.push(...some)
      if (some.length < 100) break
    }
    return repos.filter(r => !r.fork && !r.private && r.name !== config.robotRepo)
      .map(r => ({ id: `github:${r.name}`, name: r.name, where: 'GitHub', unit: 'stars', url: r.html_url, total: r.stargazers_count, forks: r.forks_count }))
  }
}

// ---- trouble

export async function openReports(config, o) {
  const q = encodeURIComponent(`user:${config.github} is:open is:public -author:${config.github} -repo:${config.github}/${config.robotRepo}`)
  const ask = kind => get(`https://api.github.com/search/issues?q=${q}+is:${kind}&per_page=100`, o)
  const found = [...(await ask('issue')).items, ...(await ask('pull-request')).items]
  return found.filter(i => i.user?.type !== 'Bot').map(i => ({
    key: `report:${i.html_url}`, kind: 'report',
    title: i.title, project: i.repository_url.split('/').pop(), url: i.html_url,
    since: i.created_at.slice(0, 10), answered: i.comments > 0
  }))
}

export async function checkSites(config, o) {
  const checks = await Promise.all(config.sites.map(async s => {
    try {
      const text = await get(s.url, { ...o, as: 'text' })
      return text.includes(s.expect) ? null : { why: 'it opened, but not with its usual page' }
    } catch (e) { return { why: e.message } }
  }))
  return config.sites.flatMap((s, i) => checks[i] ? [{ key: `site:${s.url}`, kind: 'site', title: `${s.name} isn't loading`, project: s.name, url: s.url, detail: checks[i].why }] : [])
}

// ---- putting it together

export function thin(history, most = 90) {
  // Every day for the last 60 days, then one a week before that
  const cut = isoDay(Date.now() - 60 * DAY)
  const kept = history.filter(([d], i) => d >= cut || i % 7 === 0)
  return kept.slice(-most)
}

export const before = (history, days, now = Date.now()) => {
  const cut = isoDay(now - days * DAY)
  return history.findLast(([d]) => d <= cut)?.[1]
}

export function merge(old = {}, fresh, failed, config, now = Date.now()) {
  const today = isoDay(now)
  const past = new Map((old.items ?? []).map(i => [i.id, i]))
  const items = fresh.map(i => {
    const history = i.history ?? [...(past.get(i.id)?.history ?? []).filter(([d]) => d !== today), [today, i.total]]
    const at = days => before(history, days, now)
    const born = i.where === 'npm' ? 0 : undefined
    const grew = days => { const was = at(days) ?? born; return was == null ? null : Math.max(0, i.total - was) }
    return { ...i, project: config.projects[i.id], week: grew(7), month: grew(30), history: thin(history) }
  })
  // When a source fails, yesterday's numbers stay instead of dropping to zero
  const have = new Set(items.map(i => i.id))
  for (const i of old.items ?? []) {
    if (failed[i.id.split(':')[0]] && !have.has(i.id)) items.push(i)
  }
  return items
}

export async function run({ config, old, token, now = Date.now(), tries, pause }) {
  const o = { tries, pause }
  const gh = { ...o, headers: token ? { authorization: `Bearer ${token}` } : {} }
  const today = isoDay(now)
  const fresh = [], failing = {}
  for (const [name, source] of Object.entries(sources)) {
    try {
      const list = await source(config, name === 'github' ? gh : o)
      if (!list.length && old?.items?.some(i => i.id.startsWith(name + ':'))) throw new Error(`${name} sent an empty list`)
      fresh.push(...list)
    } catch (e) {
      failing[name] = { since: old?.failing?.[name]?.since ?? today, why: e.message }
      console.log(`${name}: ${e.message}`)
    }
  }
  const items = merge(old, fresh, failing, config, now)

  let reports
  try { reports = await openReports(config, gh) } catch (e) {
    failing.reports = { since: old?.failing?.reports?.since ?? today, why: e.message }
    reports = (old?.problems ?? []).filter(p => p.kind === 'report')
  }
  const names = { npm: 'npm', rubygems: 'RubyGems', greasyfork: 'Greasy Fork', github: 'GitHub', reports: 'GitHub bug report' }
  // One bad day is normal. Three in a row means something changed.
  const stuck = Object.entries(failing).filter(([, f]) => now - Date.parse(f.since) >= 3 * DAY)
    .map(([k, f]) => ({ key: `source:${k}`, kind: 'source', title: `The ${names[k]} numbers have stopped updating`, project: config.robotRepo, detail: f.why, since: f.since }))
  const problems = [...reports, ...await checkSites(config, o), ...stuck]
  const was = new Map((old?.problems ?? []).map(p => [p.key, p]))
  for (const p of problems) p.since ??= was.get(p.key)?.since ?? today

  return { updated: new Date(now).toISOString(), items, problems, failing }
}

// ---- one GitHub notice for each problem. GitHub emails whoever it's assigned to.

export async function notify(data, { config, token, api = 'https://api.github.com', now = Date.now() }) {
  const base = `${api}/repos/${config.github}/${config.robotRepo}/issues`
  const call = async (url, method = 'GET', body) => {
    const res = await fetch(url, { method, body: body && JSON.stringify(body), headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'user-agent': 'scoreboard' } })
    if (!res.ok) throw new Error(`GitHub answered ${res.status} to ${method} ${url}`)
    return res.json()
  }
  const open = (await call(`${base}?state=open&labels=alert&per_page=100`)).filter(i => !i.pull_request)
  const tag = key => `<!-- ${key} -->`
  // GitHub already emails about a new report on a watched repo, so this waits a day and then only nudges about ones nobody answered
  const due = data.problems.filter(p => p.kind !== 'report' || (!p.answered && now - Date.parse(p.since) >= DAY))
  for (const p of due) {
    if (open.some(i => i.body?.includes(tag(p.key)))) continue
    const title = p.kind === 'report' ? `Waiting for a reply on ${p.project}` : p.title
    const body = [
      p.kind === 'report' ? `Someone opened a report on ${p.project} on ${p.since}, and nobody has answered it yet.` : p.kind === 'site' ? `I tried three times. What happened: ${p.detail}.` : `It has failed since ${p.since}. What happened: ${p.detail}.`,
      p.url, 'This closes by itself once it\'s sorted out.', tag(p.key)
    ].filter(Boolean).join('\n\n')
    await call(base, 'POST', { title, body, labels: ['alert'], assignees: [config.github] })
    console.log(`Opened: ${title}`)
  }
  for (const i of open) {
    const key = i.body?.match(/<!-- ((?:report|site|source):.+?) -->/)?.[1]
    if (!key || due.some(p => p.key === key)) continue
    await call(`${base}/${i.number}`, 'PATCH', { state: 'closed', state_reason: 'completed' })
    console.log(`Closed: ${i.title}`)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const read = async (file, other) => { try { return JSON.parse(await readFile(file, 'utf8')) } catch (e) { if (e.code === 'ENOENT') return other; throw e } }
  const config = await read('config.json')
  const token = process.env.GITHUB_TOKEN
  const data = await run({ config, old: await read('data/latest.json'), token })
  data.codepen = await read('data/codepen.json', null)
  await writeFile('data/latest.json', JSON.stringify(data) + '\n')
  console.log(`${data.items.length} things counted, ${data.problems.length} problems.`)
  if (token && process.env.NOTIFY === 'yes') await notify(data, { config, token })
}
