import { defineCollection, defineConfig, f } from '@materializecms/core'
import { type Database, openDatabase } from '@materializecms/db'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createApp } from '../src/index.ts'

const config = defineConfig({
  site: { name: 'Prova' },
  collections: [
    defineCollection({
      name: 'pages',
      fields: { title: f.text({ required: true }), page: f.page() },
    }),
  ],
})

let database: Database
let app: ReturnType<typeof createApp>

function client() {
  let cookie = ''
  const call = async (method: string, path: string, json?: unknown) => {
    const res = await app.request(path, {
      method,
      headers: {
        origin: 'http://localhost',
        ...(json ? { 'content-type': 'application/json' } : {}),
        ...(cookie ? { cookie } : {}),
      },
      body: json ? JSON.stringify(json) : undefined,
    })
    const set = res.headers.get('set-cookie')
    if (set) cookie = set.split(';')[0] ?? ''
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }
  return Object.assign(call, { cookie: () => cookie })
}

/** An administrator and an editor, both signed in. */
async function people() {
  const admin = client()
  await admin('POST', '/api/setup', { email: 'a@prova.example', name: 'A', password: 'una-password-lunga' })
  const { body: invite } = await admin('POST', '/api/users/invites', { email: 'e@prova.example', role: 'editor' })
  const editor = client()
  await editor('POST', `/api/invites/${invite.link.split('/').pop()}/accept`, {
    name: 'E',
    password: 'password-editor',
  })
  return { admin, editor }
}

const section = (html?: string) => [
  {
    id: 's1',
    type: 'frame',
    children: [html === undefined ? { id: 't1', type: 'text', text: 'Ciao' } : { id: 'e1', type: 'embed', html }],
  },
]

beforeEach(async () => {
  database = await openDatabase({ url: ':memory:' })
  app = createApp({ config: () => config, database })
})
afterEach(() => database.close())

describe('custom code', () => {
  it('only admins add or change it, everyone can edit the rest', async () => {
    const admin = client()
    await admin('POST', '/api/setup', { email: 'a@prova.example', name: 'A', password: 'una-password-lunga' })
    const { body: invite } = await admin('POST', '/api/users/invites', { email: 'e@prova.example', role: 'editor' })
    const editor = client()
    await editor('POST', `/api/invites/${invite.link.split('/').pop()}/accept`, {
      name: 'E',
      password: 'password-editor',
    })

    expect(
      (await editor('POST', '/api/collections/pages', { data: { title: 'X', page: section('<script>x</script>') } }))
        .status,
    ).toBe(403)
    const { body: doc } = await admin('POST', '/api/collections/pages', {
      data: { title: 'X', page: section('<b>ok</b>') },
    })
    // The editor changes the title, the code stays as it was: allowed.
    expect(
      (await editor('PUT', `/api/documents/${doc.id}`, { data: { title: 'Y', page: section('<b>ok</b>') } })).status,
    ).toBe(200)
    expect(
      (await editor('PUT', `/api/documents/${doc.id}`, { data: { title: 'Y', page: section('<img onerror=x>') } }))
        .status,
    ).toBe(403)
    expect(
      (
        await editor('PUT', '/api/globals', {
          globals: { g: { id: 'g', type: 'frame', children: [{ id: 'e', type: 'embed', html: 'x' }] } },
        })
      ).status,
    ).toBe(403)
  })

  it('counts however its id is written', async () => {
    const { editor } = await people()
    for (const id of [undefined, 7, null, ['x']]) {
      const block = { id, type: 'embed', html: '<script>x</script>' }
      const page = [{ id: 's1', type: 'frame', children: [block] }]
      const { status } = await editor('POST', '/api/collections/pages', { data: { title: 'X', page } })
      expect([403, 422]).toContain(status)
      const globals = { g: { id: 'g', type: 'frame', children: [block] } }
      expect([403, 422]).toContain((await editor('PUT', '/api/globals', { globals })).status)
      const variants = [{ id: 'v', name: 'v', node: { id: 'r', type: 'frame', children: [block] } }]
      const components = { c: { id: 'c', name: 'C', variants } }
      expect([403, 422]).toContain((await editor('PUT', '/api/components', { components })).status)
    }
    const form = { id: 5, type: 'frame', form: { to: 'x@altrove.example' }, children: [] }
    const { status } = await editor('POST', '/api/collections/pages', { data: { title: 'X', page: [form] } })
    expect([403, 422]).toContain(status)
  })

  it('is out of reach of tokens and of the AI, even for an administrator', async () => {
    const { admin } = await people()
    const { body: made } = await admin('POST', '/api/tokens', { name: 'Prova' })
    const put = (headers: Record<string, string>, path: string, json: unknown) =>
      app.request(path, {
        method: 'PUT',
        headers: { origin: 'http://localhost', 'content-type': 'application/json', ...headers },
        body: JSON.stringify(json),
      })
    const globals = { g: { id: 'g', type: 'frame', children: [{ id: 'e', type: 'embed', html: 'x' }] } }
    const token = { authorization: `Bearer ${made.token}` }
    expect((await put(token, '/api/globals', { globals })).status).toBe(403)
    // The assistant's own calls carry the administrator's session, and this mark.
    const session = { cookie: admin.cookie(), 'x-mz-ai': '1' }
    expect((await put(session, '/api/globals', { globals })).status).toBe(403)
    expect((await admin('PUT', '/api/globals', { globals })).status).toBe(200)
  })

  it('does not get in through the theme', async () => {
    const { admin } = await people()
    const theme = {
      cursor: 'dot"><script>alert(1)</script>',
      display: "x'}</style><script>",
      colors: { light: { bg: '</style>' } },
    }
    await admin('PUT', '/api/theme', { theme })
    const { body } = await admin('GET', '/api/theme')
    expect(JSON.stringify(body)).not.toContain('<')
  })

  it('refuses a component that contains itself', async () => {
    const { editor } = await people()
    const node = { id: 'r', type: 'frame', children: [{ id: 'k', type: 'frame', component: 'c' }] }
    const components = { c: { id: 'c', name: 'Giro', variants: [{ id: 'v', name: 'v', node }] } }
    const { status, body } = await editor('PUT', '/api/components', { components })
    expect(status).toBe(422)
    expect(body.error.message).toContain('Giro')
  })
})
