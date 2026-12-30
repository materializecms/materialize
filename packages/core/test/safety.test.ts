import { describe, expect, it } from 'vitest'
import { sanitizeSvg } from '../src/icons.ts'
import {
  type Component,
  collapseComponents,
  collapseGlobals,
  componentInItself,
  expandComponents,
  expandGlobals,
  type NodeProps,
  normalizeTheme,
  type PageNode,
  renderPage,
  renderSections,
  safeHref,
  walk,
} from '../src/page.ts'
import { trackingHtml } from '../src/tracking.ts'

/** Saved pages are written by editors, an AI or an import: nothing in them may become markup or script. */
describe('saved pages render safely', () => {
  const html = (nodes: unknown[]) => {
    const out = renderPage(nodes as PageNode[])
    return `${out.html}<style>${out.css}</style>`
  }

  it('keeps element names to the ones the editor offers', () => {
    const out = html([{ id: 'a', type: 'text', text: 'x', tag: 'img src=x onerror=alert(1) x' }])
    expect(out).not.toContain('onerror')
    expect(out).toContain('<p')
    expect(html([{ id: 'b', type: 'text', text: 'Titolo', tag: 'h2' }])).toContain('<h2')
  })

  it('never renders rich text taken from the saved page', () => {
    expect(html([{ id: 'a', type: 'text', text: 'x', rich: '<img src=x onerror=alert(2)>' }])).not.toContain('alert(2)')
  })

  it('escapes the hover effect and drops unknown ones', () => {
    expect(html([{ id: 'a', type: 'frame', children: [], hover: 'x" onmouseover="alert(3)' }])).not.toContain(
      'onmouseover',
    )
  })

  it('keeps CSS values inside their declaration and the <style> element', () => {
    const out = html([
      { id: 'a', type: 'frame', children: [], overflow: 'x}</style><script>alert(4)</script>' },
      { id: 'b', type: 'image', src: '/a.jpg', focal: { x: '1;}</style><script>alert(5)</script>', y: 2 } },
    ])
    expect(out).not.toContain('<script>')
    expect(out).not.toContain('</style><')
  })

  it('lets a component copy change its content only', () => {
    const components: Record<string, Component> = {
      card: {
        id: 'card',
        name: 'Card',
        variants: [
          {
            id: 'v',
            name: 'V',
            node: { id: 'root', type: 'frame', children: [{ id: 't1', type: 'text', text: 'Ciao' }] } as PageNode,
          },
        ],
      },
    }
    const [copy] = expandComponents(
      [
        {
          id: 'n',
          type: 'frame',
          component: 'card',
          overrides: { t1: { text: 'Salve', type: 'embed', html: '<script>x</script>', form: { to: 'a@b.c' } } },
        } as unknown as PageNode,
      ],
      components,
    )
    const child = copy?.children?.[0] as PageNode & { html?: string; form?: unknown }
    expect(child.text).toBe('Salve')
    expect(child.type).toBe('text')
    expect(child.html).toBeUndefined()
    expect(child.form).toBeUndefined()
  })
})

describe('custom SVG', () => {
  it('drops scripts, handlers, links and animation, however they are written', () => {
    const tricks = [
      '<svg><script>alert(1)</script ><path d="M0 0"/></svg>',
      '<svg><animate onbegin=alert(1) attributeName=x dur=1s /></svg>',
      '<svg><a href=javascript&colon;alert(1)><rect width=1 height=1/></a></svg>',
      '<svg><set attributeName="href" to="jav&#x61;script:alert(1)"/></svg>',
      '<svg><rect fill="url(javascript:alert(1))" onclick="x"/><image href="x" onerror="alert(1)"/></svg>',
      '<svg><style>*{}</style><foreignObject><div onclick=1></div></foreignObject></svg>',
    ]
    for (const t of tricks)
      expect(sanitizeSvg(t)).not.toMatch(/alert|script|onclick|onbegin|onerror|href|style|animate|<set/i)
  })

  it('keeps a real drawing as it is', () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><defs><linearGradient id="g"><stop offset="0" stop-color="#f00"/></linearGradient></defs><g fill="url(#g)"><path d="M12 2L2 22h20z" stroke-width="2"/><circle cx="12" cy="12" r="3"/></g></svg>'
    expect(sanitizeSvg(svg)).toBe(svg)
    expect(sanitizeSvg('not an svg')).toBe('')
    expect(sanitizeSvg('<svg><!-- a --><path d="M0 0"/ ><![CDATA[x]]></svg>')).toBe('<svg><path d="M0 0"/></svg>')
  })

  it('cleans a drawing made to take forever in a moment, and drops one too long', () => {
    const start = Date.now()
    for (const part of ['<a', '<!--', '<path ', '<', '< ', '<![CDATA[', '<g a="', '</g ', '/'])
      sanitizeSvg(`<svg>${part.repeat(Math.floor(290_000 / part.length))}`)
    sanitizeSvg(`<svg><${' '.repeat(290_000)}`)
    sanitizeSvg(`<svg><path ${' '.repeat(290_000)}`)
    expect(Date.now() - start).toBeLessThan(3000)
    expect(sanitizeSvg(`<svg>${'<g/>'.repeat(100_000)}</svg>`)).toBe('')
  })
})

describe('values written straight into the page', () => {
  const sec = (children: PageNode[]): PageNode[] => [{ id: 's', type: 'frame', children }]
  it('cannot open attributes, styles or scripts', () => {
    const { html } = renderSections(
      sec([
        { id: 'i', type: 'input', text: 'x', inputKind: 'x" autofocus onfocus="alert(1)' as never },
        { id: 'f', type: 'frame', bgImage: { src: '/m.jpg', alt: '' }, bgDim: '1)}</style><script>alert(2)' as never },
        { id: 'm', type: 'frame', marquee: { duration: '1s}body{display:none' as never }, children: [] },
        { id: 'l', type: 'input', text: 'f', inputKind: 'file', accept: 'nope' as never },
      ]),
    )
    expect(html).not.toMatch(/onfocus|alert|display:none/)
    expect(html).toContain('type="text"')
  })

  it('links: no javascript, however it is written', () => {
    for (const h of [
      'java\tscript:alert(1)',
      'java\nscript:alert(1)',
      '\u0001javascript:alert(1)',
      ' JavaScript:x',
      'data:text/html,x',
    ])
      expect(safeHref(h)).toBe('#')
    for (const h of ['/chi-siamo', 'https://example.com', 'mailto:a@example.com', 'tel:+39', '#sezione', 'pagina'])
      expect(safeHref(h)).toBe(h)
  })
})

const EVIL = '"><img src=x onerror=alert(1)></style><script>alert(1)</script>'
const leaks = (out: { html: string; css: string }) => /<img src=x|<script|<\/style/.test(out.html + out.css)

describe('values of the wrong kind', () => {
  // Every property the editor knows, with the values a program could save there by mistake or on purpose.
  const props: (keyof NodeProps | 'overrides' | 'global' | 'over' | 'component' | 'section')[] = [
    ...(['text', 'runs', 'options', 'src', 'alt', 'href', 'font', 'fontSize', 'width', 'fixedW', 'maxW', 'h'] as const),
    ...(['padX', 'padY', 'radius', 'bg', 'shadow', 'gradient', 'textGradient', 'hoverStyle', 'interactions'] as const),
    ...([
      'anim',
      'animDur',
      'hover',
      'scene',
      'bind',
      'marquee',
      'bgImage',
      'focal',
      'form',
      'layout',
      'cols',
    ] as const),
    ...([
      'strokeW',
      'icon',
      'svg',
      'inputKind',
      'accept',
      'fieldName',
      'style',
      'tag',
      'color',
      'ratio',
      'fit',
    ] as const),
    ...([
      'variant',
      'size',
      'anchor',
      'field',
      'site',
      'langs',
      'bgDim',
      'borderW',
      'borderColor',
      'overflow',
    ] as const),
    ...([
      'overrides',
      'global',
      'over',
      'component',
      'section',
      'textStyle',
      'placeholder',
      'poster',
      'tracking',
    ] as const),
  ]
  const values: unknown[] = [
    ...[5, -1, Number.NaN, true, '', EVIL, 'constructor', '__proto__', [], [5], [null], [EVIL], [{}], {}],
    ...[[{ t: 5, href: {} }], { src: 5, family: 5, from: 5, to: {}, collection: 5, colors: 'x', sort: 5, filter: {} }],
    { src: EVIL, family: EVIL, from: EVIL, to: EVIL, collection: EVIL, x: EVIL, duration: EVIL, colors: [EVIL, 5, {}] },
    { collection: 'x', limit: EVIL, moreLabel: 5, sort: { field: 5 }, filter: { field: 'a', value: 5 } },
  ]
  const entry = {
    id: 'e',
    title: EVIL,
    url: '/x',
    data: { a: EVIL, body: [{ type: 'image', children: [], image: { src: '/a.jpg', width: EVIL, height: EVIL } }] },
  }

  it('neither stop the page nor get out of their place', () => {
    const problems: string[] = []
    for (const type of ['frame', 'text', 'image', 'button', 'video', 'scene', 'icon', 'input', 'constructor', 5])
      for (const prop of props)
        for (const value of values) {
          const node = { id: 'n', type, text: 'x', children: type === 'frame' ? [] : undefined, [prop]: value }
          const globals = { g: { type: 'frame', [prop]: value } } as unknown as Record<string, PageNode>
          const components = {
            c: {
              id: 'c',
              name: 'c',
              variants: [{ id: 'v', name: 'v', node: { id: 'r', type: 'frame', children: [node] } }],
            },
          } as unknown as Record<string, Component>
          const page = [
            { id: 's', type: 'frame', children: [node] },
            { id: 'g1', type: 'frame', global: 'g' },
            { id: 'c1', type: 'frame', component: 'c' },
          ] as unknown as PageNode[]
          try {
            const nodes = expandComponents(expandGlobals(page, globals), components)
            const out = renderPage(nodes, undefined, { data: { x: [entry] }, entry } as never)
            if (leaks(out)) problems.push(`${type}.${prop} = ${JSON.stringify(value)}: markup`)
            collapseGlobals(collapseComponents(nodes, components).nodes)
          } catch (e) {
            problems.push(`${type}.${prop} = ${JSON.stringify(value)}: ${(e as Error).message}`)
          }
        }
    expect(problems).toEqual([])
    // Thousands of pages: on a busy computer they take longer than a test normally may.
  }, 30_000)

  it('the size of a picture inside a text is a number', () => {
    const out = renderPage([{ id: 't', type: 'text', field: 'body' }] as PageNode[], undefined, { entry } as never)
    expect(leaks(out)).toBe(false)
  })

  it('the elements of a page are not taken for a formatted text', () => {
    const page = [{ id: 'a', type: 'image', children: [], image: { src: '/a.jpg' } }]
    const out = renderPage([{ id: 't', type: 'text', text: 'x', field: 'page' }] as PageNode[], undefined, {
      entry: { ...entry, data: { page } },
    } as never)
    expect(out.html).not.toContain('<figure')
  })

  it('a value cannot add declarations of its own', () => {
    const out = renderPage([
      { id: 'a', type: 'frame', children: [], overflow: 'hidden;position:fixed;inset:0', maxW: '10px;z-index:9' },
    ] as unknown as PageNode[])
    expect(out.css).not.toContain('position:fixed')
    expect(out.css).not.toContain('z-index:9')
  })

  it('a length as long as a book is not read', () => {
    const start = Date.now()
    renderPage([{ id: 'a', type: 'frame', children: [], maxW: `${'9'.repeat(200_000)}x` }] as unknown as PageNode[])
    expect(Date.now() - start).toBeLessThan(500)
  })
})

describe('the theme', () => {
  it('holds only what a theme can: nothing in it becomes markup or a rule', () => {
    const color = Object.fromEntries(['bg', 'text', 'accent', 'surface'].map((k) => [k, EVIL]))
    const theme = normalizeTheme({
      mode: EVIL,
      cursor: EVIL,
      transition: EVIL,
      display: EVIL,
      body: `x'},{</style>`,
      displayCategory: EVIL,
      scale: EVIL,
      btnRadius: EVIL,
      cardRadius: '8px;position:fixed',
      colors: { light: color, dark: color },
      swatches: [
        { id: EVIL, name: EVIL, light: EVIL, dark: EVIL },
        { id: 'ok', name: 'Ok', light: EVIL, dark: '#fff' },
      ],
      textStyles: [
        { id: 'x', name: 'X', props: { color: EVIL, rich: EVIL, html: EVIL, type: 'embed', font: { family: 5 } } },
      ],
      breakpoints: { tablet: EVIL, mobile: {} },
    })
    const out = renderPage(
      [
        { id: 'a', type: 'text', text: 'x', textStyle: 'x', color: 'accent' },
        { id: 'b', type: 'text', text: 'x', color: 'ok' },
      ] as PageNode[],
      theme,
    )
    expect(leaks(out)).toBe(false)
    expect(out.html).not.toContain('position:fixed')
    // The styles hold what a page's elements do, and are cleaned with them.
    expect(JSON.stringify({ ...theme, textStyles: [] })).not.toContain('<')
    expect(theme.swatches?.map((s) => s.id)).toEqual(['ok'])
  })

  it('keeps a real theme as it is', () => {
    const theme = normalizeTheme({
      mode: 'dark',
      display: 'Playfair Display',
      displayCategory: 'serif',
      scale: 1.2,
      btnRadius: 999,
      cursor: 'ring',
      transition: 'fade',
      colors: { light: { accent: 'oklch(0.6 0.2 30 / 50%)' }, dark: { accent: 'rgba(1, 2, 3, .5)' } },
      swatches: [{ id: 'sw_1', name: 'Mare', light: '#0af', dark: '#08c' }],
      textStyles: [
        { id: 't1', name: 'Occhiello', props: { fontSize: 14, upper: true }, over: { mobile: { fontSize: 12 } } },
      ],
    })
    expect(theme).toMatchObject({
      mode: 'dark',
      display: 'Playfair Display',
      displayCategory: 'serif',
      scale: 1.2,
      btnRadius: 999,
      cursor: 'ring',
      transition: 'fade',
      swatches: [{ id: 'sw_1', name: 'Mare', light: '#0af', dark: '#08c' }],
      textStyles: [
        { id: 't1', name: 'Occhiello', props: { fontSize: 14, upper: true }, over: { mobile: { fontSize: 12 } } },
      ],
    })
    expect(theme.colors.light.accent).toBe('oklch(0.6 0.2 30 / 50%)')
    expect(theme.colors.dark.accent).toBe('rgba(1, 2, 3, .5)')
    expect(normalizeTheme(normalizeTheme(theme))).toEqual(theme)
  })

  it('gives the cookie banner a color, never a rule', () => {
    const html = trackingHtml({ ga4: 'G-ABC123DEF4' } as never, { accent: `red}</style><script>alert(1)</script>` })
    expect(html).not.toContain('alert(1)')
  })
})

describe('components', () => {
  const component = (id: string, node: unknown): Component =>
    ({ id, name: id, variants: [{ id: 'v', name: 'v', node }] }) as Component
  const count = (nodes: PageNode[]) => {
    let n = 0
    walk(nodes, () => n++)
    return n
  }

  it('a name JavaScript already uses is not a component', () => {
    const page = [{ id: 'a', type: 'frame', component: 'constructor', global: 'toString' }] as unknown as PageNode[]
    expect(count(expandComponents(expandGlobals(page, {}), {}))).toBe(1)
  })

  it('one that contains itself does not multiply, and is named', () => {
    const copies = Array.from({ length: 25 }, (_, i) => ({ id: `k${i}`, type: 'frame', component: 'loop' }))
    const components = { loop: component('loop', { id: 'r', type: 'frame', children: copies }) }
    const page = [{ id: 'a', type: 'frame', component: 'loop' }] as PageNode[]
    const nodes = expandComponents(page, components)
    expect(count(nodes)).toBe(26)
    // Saving the page again leaves the component whole.
    expect(collapseComponents(nodes, components).components.loop?.variants[0]?.node.children).toHaveLength(25)
    expect(componentInItself(components)?.id).toBe('loop')

    const two = {
      a: component('a', { id: 'r', type: 'frame', children: [{ id: 'x', type: 'frame', component: 'b' }] }),
      b: component('b', { id: 'r', type: 'frame', children: [{ id: 'x', type: 'frame', component: 'a' }] }),
    }
    expect(componentInItself(two)).not.toBeNull()
    expect(componentInItself({ b: two.b, c: component('c', { id: 'r', type: 'frame', component: 'b' }) })).toBeNull()
  })

  it('nested ones stop growing past a limit', () => {
    const components: Record<string, Component> = {}
    for (let level = 0; level < 8; level++)
      components[`c${level}`] = component(`c${level}`, {
        id: 'r',
        type: 'frame',
        children: Array.from({ length: 10 }, (_, i) => ({ id: `k${i}`, type: 'frame', component: `c${level + 1}` })),
      })
    const nodes = expandComponents([{ id: 'a', type: 'frame', component: 'c0' }] as PageNode[], components)
    expect(count(nodes)).toBeLessThan(120_000)
  })
})
