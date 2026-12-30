import { describe, expect, it } from 'vitest'
import { foundations } from '../src/updates.ts'

describe('what an update from the panel brings up to date', () => {
  it('takes Astro, Vite and what Materialize stands on, not what the site added by itself', () => {
    const lock = {
      packages: {
        '': {
          dependencies: {
            '@materializecms/cli': '0.10.1',
            astro: '^7.4.4',
            '@astrojs/node': '^11.1.9',
            swiper: '^12.0.0',
          },
        },
        'node_modules/@materializecms/cli': {
          dependencies: { '@materializecms/server': '0.10.1' },
          peerDependencies: { astro: '^7.0.0' },
        },
        'node_modules/@materializecms/server': { dependencies: { hono: '4.13.21', swiper: '^12.0.0' } },
        'node_modules/hono': {},
        'node_modules/astro': { dependencies: { vite: '^8.3.3' }, optionalDependencies: { sharp: '^0.35.0' } },
        'node_modules/astro/node_modules/vite': { dependencies: { rolldown: '1.0.0' } },
        'node_modules/rolldown': {},
        'node_modules/@astrojs/node': { dependencies: { missing: '^1.0.0' } },
        'node_modules/swiper': { dependencies: { 'ssr-window': '^5.0.0' } },
        'node_modules/ssr-window': {},
      },
    }
    expect(foundations(lock)).toEqual(['@astrojs/node', 'astro', 'hono', 'rolldown', 'vite'])
    expect(foundations({})).toEqual([])
  })
})
