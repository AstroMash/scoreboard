import test from 'node:test'
import assert from 'node:assert/strict'
import { run, notify, thin, sources } from '../collect.mjs'

const config = { github: 'me', robotRepo: 'scoreboard', npm: 'me', rubygems: 'me', greasyfork: 1, projects: { 'npm:a': 'proj-a' }, sites: [{ name: 'Site', url: 'https://site.test/', expect: 'Hello' }] }
const now = Date.now()
const day = n => new Date(now - n * 864e5).toISOString().slice(0, 10)

// Answers for every address the robot asks. A test changes only what it needs.
function web(changes = {}) {
  const answers = {
    'https://registry.npmjs.org/-/': { objects: [{ package: { name: 'a', version: '1.0.0', date: day(1) + 'T10:00:00Z' } }] },
    'https://registry.npmjs.org/a': { time: { created: day(9) + 'T10:00:00Z' } },
    'https://api.npmjs.org/': { downloads: [9, 8, 7, 6, 5, 4, 3, 2, 1, 0].map(n => ({ day: day(n), downloads: n === 0 ? 0 : 10 })) },
    'https://rubygems.org/': [{ name: 'gem', version: '1', downloads: 2914 }],
    'https://api.greasyfork.org/': { scripts: [{ id: 5, name: 'Script - Long name', url: 'u', total_installs: 13 }] },
    'https://api.github.com/users/': [{ name: 'dotify', stargazers_count: 2, forks_count: 0, html_url: 'h' }, { name: 'forked', fork: true }, { name: 'scoreboard' }],
    'https://api.github.com/search/': { items: [] },
    'https://site.test/': 'Hello there',
    ...changes
  }
  globalThis.fetch = async (url, init = {}) => {
    const key = Object.keys(answers).filter(k => url.startsWith(k)).sort((a, b) => b.length - a.length)[0]
    let v = answers[key]
    if (typeof v === 'function') v = v(url, init)
    if (v === undefined) return new Response('', { status: 404 })
    if (typeof v === 'number') return new Response('', { status: v })
    return new Response(typeof v === 'string' ? v : JSON.stringify(v))
  }
}
const go = (old, extra) => run({ config, old, tries: 1, pause: 0, ...extra })

test('counts everything, with npm history from the first day', async () => {
  web()
  const d = await go()
  const a = d.items.find(i => i.id === 'npm:a')
  assert.equal(a.total, 90)
  assert.equal(a.project, 'proj-a')
  assert.equal(a.history.at(-1)[0], day(1), 'today is left off until npm has counted it')
  assert.equal(d.items.find(i => i.id === 'rubygems:gem').total, 2914)
  assert.equal(d.items.find(i => i.id === 'greasyfork:5').name, 'Script')
  assert.deepEqual(d.items.filter(i => i.where === 'GitHub').map(i => i.name), ['dotify'])
  assert.deepEqual(d.problems, [])
  assert.equal(JSON.stringify(d).includes('@'), false, 'no email address gets saved')
})

test('growth comes from saved history, and is empty until there is some', async () => {
  web()
  assert.equal((await go()).items.find(i => i.id === 'rubygems:gem').week, null)
  const old = { items: [{ id: 'rubygems:gem', total: 2900, history: [[day(8), 2900]] }] }
  const gem = (await go(old)).items.find(i => i.id === 'rubygems:gem')
  assert.equal(gem.week, 14)
  assert.equal(gem.history.length, 2)
})

test('running twice in a day keeps one entry for the day', async () => {
  web()
  const again = await go(await go())
  assert.equal(again.items.find(i => i.id === 'rubygems:gem').history.length, 1)
})

test('a source that fails keeps its last numbers, and speaks up after three days', async () => {
  web()
  const first = await go()
  web({ 'https://rubygems.org/': 500 })
  const second = await go(first)
  assert.equal(second.items.find(i => i.id === 'rubygems:gem').total, 2914)
  assert.equal(second.problems.length, 0)
  const later = await go(second, { now: now + 3 * 864e5 })
  assert.equal(later.problems[0].key, 'source:rubygems')
  assert.equal(later.failing.rubygems.since, day(0))
  web()
  assert.deepEqual((await go(later)).failing, {})
})

test('an empty answer never wipes the numbers', async () => {
  web()
  const first = await go()
  web({ 'https://rubygems.org/': [] })
  assert.equal((await go(first)).items.find(i => i.id === 'rubygems:gem').total, 2914)
})

test('a site that is down or shows the wrong page is a problem', async () => {
  web({ 'https://site.test/': 503 })
  assert.match((await go()).problems[0].detail, /503/)
  web({ 'https://site.test/': 'Domain for sale' })
  assert.equal((await go()).problems[0].kind, 'site')
})

const report = (over = {}) => ({ title: 'It broke', html_url: 'https://github.com/me/dotify/issues/1', repository_url: 'https://api.github.com/repos/me/dotify', created_at: day(2) + 'T00:00:00Z', comments: 0, user: { type: 'User' }, ...over })
const issues = (...items) => ({ 'https://api.github.com/search/': url => ({ items: url.includes('is:issue') ? items : [] }) })

test('reports from people count, and reports from bots do not', async () => {
  web(issues(report(), report({ user: { type: 'Bot' } })))
  const d = await go()
  assert.equal(d.problems.length, 1)
  assert.equal(d.problems[0].project, 'dotify')
})

test('one notice per problem, closed when it is fixed', async () => {
  const made = [], closed = []
  let open = []
  const inbox = {
    'https://api.github.com/repos/me/scoreboard/issues': (url, { method, body }) => {
      if (method === 'POST') { const i = { number: made.length + 1, ...JSON.parse(body) }; made.push(i); open.push(i); return i }
      if (method === 'PATCH') { const n = +url.split('/').pop(); closed.push(n); open = open.filter(i => i.number !== n); return {} }
      return open
    }
  }
  const tell = d => notify(d, { config, token: 't' })
  const bad = { ...issues(report(), report({ html_url: 'https://github.com/me/dotify/issues/2', comments: 1 })), 'https://site.test/': 503, ...inbox }
  web(bad); await tell(await go())
  web(bad); await tell(await go())
  assert.equal(made.length, 2, 'the answered report gets none, and a second day adds none')
  assert.deepEqual(made[0].assignees, ['me'])
  web(inbox); await tell(await go())
  assert.deepEqual(closed, [1, 2])
})

test('a brand new report waits a day before the nudge', async () => {
  const made = []
  web({ ...issues(report({ created_at: new Date(now).toISOString() })), 'https://api.github.com/repos/me/scoreboard/issues': (u, { method }) => method === 'POST' ? made.push(1) && {} : [] })
  const d = await go()
  assert.equal(d.problems.length, 1)
  await notify(d, { config, token: 't' })
  assert.equal(made.length, 0)
})

test('long histories stay small', () => {
  const long = Array.from({ length: 500 }, (_, i) => [day(499 - i), i])
  const kept = thin(long)
  assert.ok(kept.length <= 90)
  assert.equal(kept.at(-1)[1], 499)
})
