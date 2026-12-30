import { spawn } from 'node:child_process'
import { constants, existsSync, realpathSync } from 'node:fs'
import { access, copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { currentLang } from '@materializecms/core/lang'
import { newer, type ReleaseNotes, type UpdateStatus, type Updates } from '@materializecms/server'
import { type Pending, type SwapResult, updatesDir } from './supervisor.ts'
import { t } from './t.ts'

const CURRENT: string = createRequire(import.meta.url)('../package.json').version
const CLI = '@materializecms/cli'

/** Runs the site's package manager; resolves with its output, rejects with the end of it. */
function npm(args: string[], cwd: string, timeout = 600_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.platform === 'win32' ? 'npm.cmd' : 'npm', args, {
      cwd,
      env: { ...process.env, npm_config_update_notifier: 'false', npm_config_fund: 'false' },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout,
    })
    let out = ''
    child.stdout.on('data', (d) => (out += d))
    child.stderr.on('data', (d) => (out += d))
    child.on('error', (error) =>
      reject(
        Object.assign(new Error(t('npm non si avvia: {error}', { error: error.message })), { log: out.slice(-4000) }),
      ),
    )
    child.on('close', (code) => {
      if (code === 0) resolve(out)
      else
        reject(
          Object.assign(new Error(t('npm si è fermato con un errore (codice {code})', { code })), {
            log: out.slice(-4000),
          }),
        )
    })
  })
}

const readJson = async <T>(file: string): Promise<T | null> =>
  JSON.parse(await readFile(file, 'utf8').catch(() => 'null')) as T | null

export interface Lockfile {
  packages?: Record<
    string,
    {
      dependencies?: Record<string, string>
      optionalDependencies?: Record<string, string>
      peerDependencies?: Record<string, string>
    }
  >
}

/**
 * The packages Materialize and Astro stand on, by name, from a site's lockfile. What the site asks for
 * by itself (a slider, an integration) is left out: its owner decides when that changes.
 */
export function foundations(lock: Lockfile): string[] {
  const all = new Map<string, Set<string>>()
  for (const [path, pkg] of Object.entries(lock.packages ?? {})) {
    if (!path) continue
    const name = path.slice(path.lastIndexOf('node_modules/') + 'node_modules/'.length)
    const needs = all.get(name) ?? new Set()
    for (const list of [pkg.dependencies, pkg.optionalDependencies, pkg.peerDependencies])
      for (const dep of Object.keys(list ?? {})) needs.add(dep)
    all.set(name, needs)
  }
  const own = Object.keys(lock.packages?.['']?.dependencies ?? {})
  const base = (name: string) => name === 'astro' || name === '@astrojs/node' || name.startsWith('@materializecms/')
  const found = new Set(own.filter((name) => base(name) && all.has(name)))
  for (const name of found)
    for (const dep of all.get(name) ?? []) if (all.has(dep) && (base(dep) || !own.includes(dep))) found.add(dep)
  // Materialize's own were just installed, at the exact version chosen.
  return [...found].filter((name) => !name.startsWith('@materializecms/')).sort()
}

/**
 * Updates for a site run by `materialize start`: the new version is installed in
 * .materialize/updates/next while the site keeps running; then the server exits and the
 * supervisor swaps it in (see supervisor.ts).
 */
export function createUpdates(options: {
  site: string
  mode: 'dev' | 'start'
  /** Closes the server and exits with RESTART. */
  restart: () => Promise<void>
}): Updates & { ready: () => Promise<void> } {
  const { site } = options
  const dir = updatesDir(site)
  // Started by the supervisor right after a swap: not done until the site is built on it.
  let swapping = process.env.MATERIALIZE_UPDATE ? (JSON.parse(process.env.MATERIALIZE_UPDATE) as Pending) : null
  let latest: string | null = null
  // In both languages: each person reads them in the language of their panel.
  let notes: { it: ReleaseNotes[]; en: ReleaseNotes[] } = { it: [], en: [] }
  let checkedAt: string | null = null
  // Kept as a kind and written when asked, in the language of whoever reads the status.
  let checkFailure: 'unpublished' | 'unreachable' | undefined
  let job: UpdateStatus['job'] = { state: 'idle' }

  const unavailable = async (): Promise<string | undefined> => {
    if (options.mode === 'dev')
      return t(
        'In sviluppo (materialize dev) si aggiorna da terminale: gli aggiornamenti dal pannello funzionano con materialize start.',
      )
    if (!process.env.MATERIALIZE_SUPERVISED)
      return t(
        'Il server è avviato senza il suo supervisore: aggiorna da terminale, oppure avvialo con materialize start.',
      )
    // Linked from a source checkout (like the example in the repository): git updates it.
    const here = realpathSync(fileURLToPath(import.meta.url))
    if (!here.startsWith(realpathSync(join(site, 'node_modules')) + sep))
      return t('Materialize è collegato dal codice sorgente: si aggiorna con git.')
    const pkg = await readJson<{ dependencies?: Record<string, string> }>(join(site, 'package.json'))
    if (!pkg?.dependencies?.[CLI]) return t('Il package.json del sito non ha {name} tra le dipendenze.', { name: CLI })
    try {
      await access(site, constants.W_OK)
      await access(join(site, 'node_modules'), constants.W_OK)
    } catch {
      return t(
        'Il programma non può scrivere nella cartella del sito: aggiorna da terminale, con l’utente che la possiede.',
      )
    }
    return undefined
  }

  const previous = async () => {
    const pkg = await readJson<{ dependencies?: Record<string, string> }>(join(dir, 'previous', 'package.json'))
    return existsSync(join(dir, 'previous', 'node_modules')) ? (pkg?.dependencies?.[CLI] ?? null) : null
  }

  const status = async (): Promise<UpdateStatus> => ({
    current: CURRENT,
    latest,
    // Versions published before the English changelog have only the Italian one.
    notes: currentLang() === 'en' && notes.en.length ? notes.en : notes.it,
    checkedAt,
    checkError:
      checkFailure === 'unpublished'
        ? t('Nessuna versione pubblicata da controllare.')
        : checkFailure === 'unreachable'
          ? t('Non riesco a raggiungere il registro dei pacchetti: riprova più tardi.')
          : undefined,
    unavailable: await unavailable(),
    previous: await previous(),
    job: swapping ? { state: 'restarting', step: t('Preparo il sito con la nuova versione') } : job,
    last: await readJson<SwapResult>(join(dir, 'result.json')),
  })

  const restartWith = async (pending: Pending) => {
    await writeFile(join(dir, 'pending.json'), JSON.stringify(pending))
    job = { state: 'restarting', step: t('Riavvio') }
    // A moment for the panel to hear back before the server goes away.
    setTimeout(() => void options.restart(), 300)
  }

  return {
    status,

    /** The server is up and the site built: a swap that brought it here went well. */
    async ready() {
      if (!swapping) return
      const result: SwapResult = { ok: true, ...swapping }
      await writeFile(join(dir, 'result.json'), JSON.stringify(result))
      swapping = null
    },

    async check() {
      try {
        const out = await npm(['view', `${CLI}@latest`, 'version', 'changelog', 'changelogEn', '--json'], site, 30_000)
        const info = JSON.parse(out) as
          | { version?: string; changelog?: ReleaseNotes[]; changelogEn?: ReleaseNotes[] }
          | string
        latest = typeof info === 'string' ? info : (info.version ?? null)
        const fresh = (list?: ReleaseNotes[]) => (list ?? []).filter((r) => newer(r.version, CURRENT))
        notes =
          typeof info === 'string' ? { it: [], en: [] } : { it: fresh(info.changelog), en: fresh(info.changelogEn) }
        checkFailure = undefined
      } catch (error) {
        const log = (error as { log?: string }).log ?? ''
        checkFailure = /E404|404 Not Found/.test(log) ? 'unpublished' : 'unreachable'
      }
      checkedAt = new Date().toISOString()
      return status()
    },

    async install(version, backup) {
      const reason = await unavailable()
      if (reason) throw new Error(reason)
      if (job.state === 'working' || job.state === 'restarting') throw new Error(t('C’è già un aggiornamento in corso'))
      if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(t('Versione non valida'))
      job = { state: 'working', step: t('Backup del database e dei media') }
      void (async () => {
        try {
          await backup()
          job = { state: 'working', step: t('Scarico Materialize {version}', { version }) }
          const next = join(dir, 'next')
          await rm(next, { recursive: true, force: true })
          await mkdir(next, { recursive: true })
          // The site's own package files, with every Materialize package at the new version.
          const pkg = JSON.parse(await readFile(join(site, 'package.json'), 'utf8'))
          for (const name of Object.keys(pkg.dependencies ?? {}))
            if (name.startsWith('@materializecms/')) pkg.dependencies[name] = version
          await writeFile(join(next, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`)
          for (const name of ['package-lock.json', '.npmrc'])
            if (existsSync(join(site, name))) await copyFile(join(site, name), join(next, name))
          await npm(['install', '--no-audit', '--no-fund'], next)
          // The lockfile keeps Astro, Vite and everything under them at the versions of the day the site
          // was made, security fixes left out: they move to the newest the site's own ranges allow.
          const lock = await readJson<Lockfile>(join(next, 'package-lock.json'))
          const behind = lock ? foundations(lock) : []
          if (behind.length) await npm(['update', '--no-audit', '--no-fund', ...behind], next)

          job = { state: 'working', step: t('Controllo la nuova versione') }
          const installed = await readJson<{ version: string }>(join(next, 'node_modules', CLI, 'package.json'))
          if (installed?.version !== version)
            throw new Error(
              t('Installata la {installed} invece della {version}', { installed: installed?.version ?? '?', version }),
            )
          await restartWith({ kind: 'install', from: CURRENT, to: version, at: new Date().toISOString() })
        } catch (error) {
          job = {
            state: 'failed',
            message: error instanceof Error ? error.message : String(error),
            log: (error as { log?: string }).log,
          }
          await rm(join(dir, 'next'), { recursive: true, force: true })
        }
      })()
    },

    async rollback() {
      const reason = await unavailable()
      if (reason) throw new Error(reason)
      const to = await previous()
      if (!to) throw new Error(t('Non c’è una versione precedente a cui tornare'))
      await restartWith({ kind: 'rollback', from: CURRENT, to, at: new Date().toISOString() })
    },
  }
}
