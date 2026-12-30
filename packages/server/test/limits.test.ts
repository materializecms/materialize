import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defineCollection, defineConfig, f } from '@materializecms/core'
import { type Database, openDatabase } from '@materializecms/db'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp } from '../src/index.ts'

let app: ReturnType<typeof createApp>
let database: Database
let dir: string

function client() {
  let cookie = ''
  return async (method: string, path: string, json?: unknown) => {
    const res = await app.request(path, {
      method,
      headers: { origin: 'http://localhost', ...(json ? { 'content-type': 'application/json' } : {}), cookie },
      body: json ? JSON.stringify(json) : undefined,
    })
    const set = res.headers.get('set-cookie')
    if (set) cookie = set.split(';')[0] ?? ''
    const text = await res.text()
    // biome-ignore lint/suspicious/noExplicitAny: test responses are read freely
    let body: any = text
    try {
      body = JSON.parse(text)
    } catch {}
    return { status: res.status, body }
  }
}

let admin: ReturnType<typeof client>

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'mz-limits-'))
  const config = defineConfig({
    site: { name: 'Studio Rossi' },
    media: { dir: join(dir, 'media') },
    collections: [
      defineCollection({
        name: 'pages',
        url: (d) => `/${d.slug}`,
        fields: { title: f.text({ required: true }), slug: f.slug({ from: 'title' }), page: f.page() },
      }),
    ],
  })
  database = await openDatabase({ url: ':memory:' })
  app = createApp({ config: () => config, database })
  admin = client()
  await admin('POST', '/api/setup', { email: 'a@prova.example', name: 'Anna', password: 'una-password-lunga' })
})
afterEach(async () => {
  vi.unstubAllGlobals()
  database.close()
  await rm(dir, { recursive: true, force: true })
})

async function editor() {
  const { body } = await admin('POST', '/api/users/invites', { email: 'e@prova.example', role: 'editor' })
  const eva = client()
  await eva('POST', `/api/invites/${body.link.split('/').pop()}/accept`, { name: 'Eva', password: 'password-editor' })
  return eva
}

describe('lists', () => {
  it('give at most what they are made for, whatever number is asked', async () => {
    const now = Date.now()
    await database.client.batch(
      Array.from({ length: 230 }, (_, i) => ({
        sql: `INSERT INTO documents (id, collection, locale, slug, title, data, published_data, created_at, updated_at, published_at)
              VALUES (?, 'pages', 'it', ?, 'Pagina', '{"title":"Pagina"}', '{"title":"Pagina"}', ?, ?, ?)`,
        args: [`d${i}`, `p${i}`, now, now, now],
      })),
      'write',
    )
    const visitor = client()
    for (const limit of ['-1', '1000000', '1e9', '-9999']) {
      const { status, body } = await visitor('GET', `/api/content/pages?limit=${limit}`)
      expect(status, limit).toBe(200)
      expect(body.items.length, limit).toBeLessThanOrEqual(200)
    }
    for (const query of ['limit=abc', 'limit=0', 'offset=-5', 'offset=abc', 'limit=2.7'])
      expect((await visitor('GET', `/api/content/pages?${query}`)).status, query).toBe(200)
    for (const path of ['media', 'submissions', 'subscribers', 'collections/pages'])
      for (const query of ['limit=-1&offset=-1', 'limit=abc&offset=abc'])
        expect((await admin('GET', `/api/${path}?${query}`)).status, `${path} ${query}`).toBe(200)
  })
})

describe('editors who may change only contents', () => {
  const layout = [{ id: 's1', type: 'frame', pad: 40, children: [{ id: 't1', type: 'text', text: 'Ciao' }] }]

  it('cannot choose templates nor make a page with a layout of its own, but can copy one', async () => {
    await admin('POST', '/api/collections/pages', { data: { title: 'Prima', page: layout } })
    const eva = await editor()
    // Before the rule, everything as usual.
    expect((await eva('PUT', '/api/templates', { templates: { posts: 'x' } })).status).toBe(200)
    await admin('PUT', '/api/editorial', { editorial: { editorsContentOnly: true } })

    expect((await eva('PUT', '/api/templates', { templates: { posts: 'y' } })).status).toBe(403)
    expect((await eva('PUT', '/api/templates', { templates: { posts: 'x' } })).status).toBe(200)
    let n = 0
    const make = (page: unknown) => eva('POST', '/api/collections/pages', { data: { title: `Nuova ${n++}`, page } })
    expect((await make([{ ...layout[0], pad: 0 }])).status).toBe(403)
    expect((await make([])).status).toBe(201)
    const words = [{ ...layout[0], children: [{ id: 't1', type: 'text', text: 'Altre parole' }] }]
    expect((await make(words)).status).toBe(201)

    expect((await admin('PUT', '/api/templates', { templates: {} })).status).toBe(200)
    const log = (await admin('GET', '/api/activity?group=settings')).body.items.map((e: { action: string }) => e.action)
    expect(log).toContain('settings.templates')
  })
})

describe('fonts', () => {
  it('a stranger cannot have the whole catalog downloaded, people in the panel can', async () => {
    let downloads = 0
    vi.stubGlobal('fetch', async () => {
      downloads++
      return new Response('', { status: 404 })
    })
    const visitor = client()
    const statuses: number[] = []
    for (let i = 0; i < 70; i++) statuses.push((await visitor('GET', `/fonts/font-${i}.css`)).status)
    expect(statuses.filter((s) => s === 429)).toHaveLength(10)
    expect(downloads).toBe(60)
    expect((await visitor('GET', '/fonts/geist/latin-400-normal.woff2')).status).toBe(429)
    expect((await admin('GET', '/fonts/geist/latin-400-normal.woff2')).status).toBe(404)
  })
})
