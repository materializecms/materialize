import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { constants } from 'node:fs'
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { getConnInfo } from '@hono/node-server/conninfo'
import {
  type Collection,
  describeCollection,
  type MaterializeConfig,
  type Media,
  prepare,
  SLUG_PATTERN,
  slugify,
  titleOf,
  type ValidationIssue,
  validate,
} from '@materializecms/core'
import { DISCUSSION_LIMITS, type DiscussionSettings, discussionCollections } from '@materializecms/core/discussion'
import {
  documentSlots,
  isLocaleCode,
  mergeTranslation,
  nodeSlots,
  untranslatedIds,
  withLocales,
} from '@materializecms/core/i18n'
import { currentLang, intlLocaleOf, isLang, type Lang } from '@materializecms/core/lang'
import { senderDomain } from '@materializecms/core/mail'
import {
  type Component,
  componentInItself,
  expandComponents,
  expandGlobals,
  type FormDefinition,
  formDefinition,
  normalizeTheme,
  OVERRIDE_KEYS,
  type PageNode,
  richTextHtml,
  sameDesign,
  walk,
} from '@materializecms/core/page'
import { addMove, feedCollections, normalizePath, type Redirect, type SiteSeo } from '@materializecms/core/seo'
import { TRACKING_PATTERNS, type TrackingSettings, trackingBlocks } from '@materializecms/core/tracking'
import {
  DEFAULT_UPDATES,
  isPatch,
  type UpdateSettings,
  type UpdateStatus,
  type Updates,
} from '@materializecms/core/updates'
import { type BrandVoice, VOICE_TONES, voicePrompt } from '@materializecms/core/voice'
import {
  type AuthStore,
  type ContentStore,
  createActivityStore,
  createAuthStore,
  createCommentStore,
  createContentStore,
  createMediaStore,
  createNewsletterStore,
  createPreviewLinkStore,
  createReleaseStore,
  createScheduleStore,
  createSettingsStore,
  createSubmissionStore,
  createVisitorCommentStore,
  type Database,
  EmailTakenError,
  type MediaAsset,
  type Newsletter,
  type PreviewLink,
  type Release,
  SlugTakenError,
  type StoredDocument,
  type User,
} from '@materializecms/db'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import { type Context, Hono, type MiddlewareHandler } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import { csrf } from 'hono/csrf'
import { HTTPException } from 'hono/http-exception'
import { secureHeaders } from 'hono/secure-headers'
import { streamSSE } from 'hono/streaming'
import { z } from 'zod'
import { serveAdmin } from './admin.ts'
import {
  AiError,
  type AiSettings,
  type AiUsage,
  type Conversation,
  complete,
  EMPTY_AI,
  isReady,
  languageName,
  publicAi,
  runTurn,
  translateTexts,
} from './ai.ts'
import { type ArchiveEntry, folderEntries, tarGz } from './archive.ts'
import { type BackupSettings, createBackups, DEFAULT_BACKUPS } from './backups.ts'
import { type BriefResult, briefSystem, briefTools, plain } from './brief.ts'
import { createFonts, FONT_FILE, FONT_ID } from './fonts.ts'
import {
  type FormsSettings,
  fingerprintOf,
  readSubmission,
  removeFiles,
  saveFiles,
  sendWebhook,
  spamReason,
  uploadPath,
} from './forms.ts'
import { requestLang, useProfileLang, withLang } from './lang.ts'
import {
  checkSenderDomain,
  explainMailError,
  isConfigured,
  type MailSettings,
  publicMail,
  sendMail,
  submissionText,
} from './mail.ts'
import { createMcpServer } from './mcp.ts'
import { createMediaFiles, fileBody, MAX_UPLOAD, MediaError, mediaUrl, type Output } from './media.ts'
import {
  confirmEmail,
  langOf,
  linkSignature,
  newsletterHtml,
  newsletterText,
  PIXEL,
  parseSubscribersCsv,
  validLink,
} from './newsletter.ts'
import {
  DEFAULT_OFFSITE,
  newRecoveryKey,
  type OffsiteSettings,
  type OffsiteStatus,
  runOffsite,
  testOffsite,
} from './offsite.ts'
import { createPasskeys, type PasskeySite } from './passkeys.ts'
import { hashPassword, verifyPassword } from './password.ts'
import { fetchPublicFile, RemoteError, remoteFetch } from './remote.ts'
import { ArchiveError, checkArchive, type Restorer, receiveArchive } from './restore.ts'
import { statusPage } from './status-page.ts'
import { studioSystem, studioTools } from './studio.ts'
import { t } from './t.ts'
import { apiCaller, assistantTools, contentTools, pageTools, type SiteSchema, ToolError } from './tools.ts'
import { newSecret, otpauthUri, recoveryCodes, verifyCode } from './totp.ts'
import { networkOf, plainAddress } from './visitor.ts'
import { type Fetcher, readRest, readWxr, WordPressError, type WpSite } from './wordpress.ts'
import {
  fold,
  type ImportDeps,
  type ImportPlan,
  type ImportProgress,
  optionsOf,
  relayoutProblem,
  restoreAlts,
  runImport,
  sourcesFor,
  suggest,
} from './wpimport.ts'

/** The installed version, from this package's package.json (same place in the sources and in the release). */
export const VERSION: string = createRequire(import.meta.url)('../package.json').version
const SESSION_COOKIE = 'mz_session'
const SESSION_TTL = 30 * 24 * 60 * 60 * 1000
/**
 * Failed sign-ins before a pause: for an email from one address, for the address (one attacker, many
 * accounts), and for the email from anywhere. The last one is high: a pause that a few wrong
 * passwords bring on the whole account would let anyone keep its owner out.
 */
const EMAIL_THRESHOLD = 5
const IP_THRESHOLD = 20
const ACCOUNT_THRESHOLD = 50
/** A password accepted, the code still to come: how long the second step may take. */
const CHALLENGE_TTL = 5 * 60 * 1000
/** Checked against when an email has no account, so both answers take as long. */
const dummyHash = hashPassword(randomBytes(16).toString('hex'))
const INVITE_TTL = 7 * 24 * 60 * 60 * 1000
const RESET_TTL = 24 * 60 * 60 * 1000
/** A link asked for from the sign-in page: shorter, since nobody vouched for the request. */
const FORGOT_TTL = 60 * 60 * 1000
/** Links asked for per email, and per address, before a pause: no one is flooded with emails. */
const FORGOT_THRESHOLD = 3
const FORGOT_IP_THRESHOLD = 10
/** Where people open their one-time link: the admin's welcome screen. */
const linkPath = (token: string) => `/admin/_invite/${token}`

/** `viaToken`: signed in with a personal access token (an MCP client, a script) instead of the panel's cookie. */
type Env = { Variables: { user: User; viaToken?: boolean } }

/**
 * Marks the calls the AI makes for someone (the assistant, the dashboard requests, MCP with the
 * panel's cookie): they can do what a personal token can, never more, since the AI may be following
 * something it read on a page. Sending it can only take permissions away, so it needs no proof.
 */
const AI_HEADER = 'x-mz-ai'

/**
 * The custom code blocks in a document (it runs on the public site) and where its forms send
 * their messages: only admins may change them. Every one counts, however its id is written or
 * missing: the page gives it one when it is drawn.
 */
function embedsOf(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) for (const v of value) embedsOf(v, out)
  else if (value && typeof value === 'object') {
    const node = value as Record<string, unknown>
    const id = JSON.stringify(node.id ?? null)
    if (node.type === 'embed') out.push(`embed:${id}:${String(node.html ?? '')}`)
    // Where a form's messages go, and the email it sends back to whoever writes (to any address a
    // visitor types): someone who only edits pages must not divert them or write that email.
    const form = node.form as { to?: string; webhook?: string; autoReply?: unknown } | null | undefined
    if (form && typeof form === 'object' && (form.to || form.webhook || form.autoReply))
      out.push(`form:${id}:${form.to ?? ''}:${form.webhook ?? ''}:${JSON.stringify(form.autoReply ?? null)}`)
    // A component's copy keeps only its own words, links and images; anything else in its overrides
    // (a type, custom code, a form) would turn an element of the component into something the
    // checks above never see by its id.
    const overrides = node.overrides
    if (overrides && typeof overrides === 'object')
      for (const [child, own] of Object.entries(overrides as Record<string, unknown>)) {
        const extra =
          own && typeof own === 'object'
            ? Object.keys(own).filter((k) => !(OVERRIDE_KEYS as readonly string[]).includes(k))
            : []
        if (extra.length)
          out.push(
            `override:${id}:${child}:${JSON.stringify(Object.fromEntries(extra.map((k) => [k, (own as Record<string, unknown>)[k]])))}`,
          )
      }
    for (const v of Object.values(node)) if (v && typeof v === 'object') embedsOf(v, out)
  }
  return out
}

const sameEmbeds = (before: unknown, after: unknown) =>
  JSON.stringify(embedsOf(before).sort()) === JSON.stringify(embedsOf(after).sort())
/** Said to a token and to the AI: this is changed by a person, in the panel. */
const embedByHand = () =>
  t('Il codice personalizzato e i destinatari dei moduli si cambiano a mano dal pannello, non con un token né con l’AI')

/** What a form shows to visitors: the rest (who receives it, the webhook, the automatic reply) is the site's own. */
const PUBLIC_FORM_KEYS = ['name', 'success', 'newsletter']

/**
 * A published document as anyone may read it: page elements (and component copies' overrides)
 * keep only the public part of their forms. The site itself reads the database, not this.
 */
function withoutFormSettings(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutFormSettings)
  if (!value || typeof value !== 'object') return value
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value)) {
    out[k] =
      k === 'form' && v && typeof v === 'object' && !Array.isArray(v)
        ? Object.fromEntries(Object.entries(v).filter(([key]) => PUBLIC_FORM_KEYS.includes(key)))
        : withoutFormSettings(v)
  }
  return out
}

/**
 * A cell of a spreadsheet (CSV). A value starting with =, +, - or @ would run as a formula, and so
 * would one after a separator: programs that expect `;` split a cell written for `,`.
 */
const csvCell = (v: string) => {
  const safe = v.replace(/^(?=[=+\-@\t\r\n])/, "'").replace(/([;,\t\r\n])(?=[=@]|[+-]\S)/g, "$1'")
  return /[",;\t\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe
}

class ApiError extends HTTPException {
  constructor(
    status: 400 | 401 | 403 | 404 | 409 | 413 | 422 | 429,
    code: string,
    message: string,
    issues?: ValidationIssue[],
  ) {
    super(status, { res: Response.json({ error: { code, message, issues } }, { status }) })
  }
}

/** The language of an email to someone with an account: their profile's, else the current one. */
/**
 * The language of an email to someone with an account: their profile's, else Italian, the panel's
 * default — never the language of whoever made the request (a stranger trying to sign in).
 */
const langFor = (locale: string | null | undefined): Lang => (isLang(locale) ? locale : 'it')

/** A document's schedules with the reason of the last failure in the reader's language (t.keep). */
const readSchedule = <S extends { failed: { error: string | null } | null }>(schedule: S): S =>
  schedule.failed?.error
    ? { ...schedule, failed: { ...schedule.failed, error: t.read(schedule.failed.error) } }
    : schedule

/** Longer than any real password: hashing a huge one would only cost the server time. */
const MAX_PASSWORD = 1000
/** No address is longer (RFC 5321). It ends up in the activity log and in the limits on sign-ins. */
const emailField = z.email().max(254)
const credentials = z.object({ email: emailField, password: z.string().min(1).max(MAX_PASSWORD) })
const setupBody = z.object({
  email: emailField,
  name: z.string().trim().min(1),
  password: z.string().min(10).max(MAX_PASSWORD),
  /** From the link `materialize start` prints, when it set one. */
  token: z.string().optional(),
  site: z
    .object({
      name: z.string().trim().min(1).max(120).optional(),
      locale: z
        .string()
        .refine(isLocaleCode, { error: () => t('Codice lingua non valido') })
        .optional(),
    })
    .optional(),
})
const roleSchema = z.enum(['admin', 'editor'])
const documentBody = z.object({ data: z.record(z.string(), z.unknown()), locale: z.string().optional() })

const mediaRef = z
  .object({
    src: z.string().min(1).max(1000),
    alt: z.string().max(500),
    width: z.number().optional(),
    height: z.number().optional(),
  })
  .optional()
const short = z.string().trim().max(200).optional()
const siteSeoSchema = z.object({
  siteName: short,
  titleTemplate: short,
  description: z.string().max(300).optional(),
  image: mediaRef,
  favicon: mediaRef,
  xHandle: short,
  business: z
    .object({
      type: z
        .enum(['Organization', 'LocalBusiness', 'ProfessionalService', 'Store', 'Restaurant', 'Person'])
        .optional(),
      name: short,
      logo: mediaRef,
      phone: short,
      email: short,
      street: short,
      city: short,
      postalCode: short,
      region: short,
      country: short,
      hours: short,
      sameAs: z.array(z.string().trim().max(500)).max(20).optional(),
    })
    .optional(),
  blockAi: z.boolean().optional(),
  llms: z.boolean().optional(),
  feed: z.array(z.string().max(80)).max(50).optional(),
  disallow: z.array(z.string().trim().max(300)).max(100).optional(),
  google: short,
  bing: short,
})
const redirectSchema = z.object({
  from: z.string().trim().min(1).max(500),
  to: z.string().trim().min(1).max(1000),
  auto: z.boolean().optional(),
})

async function body<T>(c: Context, schema: z.ZodType<T>): Promise<T> {
  const json = await c.req.json().catch(() => {
    throw new ApiError(400, 'invalid_json', 'The request body must be JSON')
  })
  const result = schema.safeParse(json)
  if (!result.success) {
    throw new ApiError(
      422,
      'invalid_request',
      'The request is not valid',
      result.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    )
  }
  return result.data
}

/** Naive in-memory limiter: enough to slow down password guessing on a single instance. */
function createLimiter(max: number, windowMs: number) {
  const hits = new Map<string, { n: number; until: number }>()
  let swept = Date.now()
  return (key: string): boolean => {
    const now = Date.now()
    // Keys come from whoever asks (an address, a form's name): the expired ones go, or the map
    // would only grow.
    if (now - swept > windowMs) {
      swept = now
      for (const [k, v] of hits) if (v.until < now) hits.delete(k)
    }
    const entry = hits.get(key)
    if (!entry || entry.until < now) {
      hits.set(key, { n: 1, until: now + windowMs })
      return true
    }
    entry.n += 1
    return entry.n <= max
  }
}

export interface ServerContext {
  /** Returns the current config; the CLI swaps it when materialize.config.ts changes. */
  config: () => MaterializeConfig
  database: Database
  /** Folder with the built admin app, served at /admin. */
  adminDir?: string
  /** True when a site renderer answers /_materialize/preview: the admin then shows the real site on the canvas. */
  preview?: boolean
  /** Called after the live content changes (publish, unpublish, delete), e.g. to rebuild the static site. */
  onPublish?: () => void
  /** Updates from the panel, when whoever started the server can apply them (materialize start). */
  updates?: Updates
  /**
   * Asked by the installation in the browser before the first account exists, so whoever finds a
   * fresh server first cannot claim it: `materialize start` prints the link that carries it.
   */
  setupToken?: string
  /** Restoring a whole archive from the panel, when whoever started the server can apply it (materialize start). */
  restore?: Restorer
  /**
   * Lets form webhooks post to this machine or its network (an n8n beside the site). Off by
   * default, since what visitors write is sent there; MATERIALIZE_PRIVATE_WEBHOOKS=1 turns it on.
   */
  privateWebhooks?: boolean
}

/** Request bodies, at most: anyone may send one, and it is read into memory. */
const BODY_MAX = 2 * 1024 * 1024
/**
 * An element of a page as the shared sections and the components store it: the rest of its
 * properties is checked when it is drawn, but its id and its type are what the checks go by.
 */
const pageElement: z.ZodType<Record<string, unknown>> = z.lazy(() =>
  z.looseObject({
    id: z.string().min(1).max(200),
    type: z.enum(['frame', 'text', 'image', 'button', 'video', 'embed', 'scene', 'icon', 'input']),
    children: z.array(pageElement).optional(),
  }),
)
const pageComponent = z.looseObject({
  id: z.string().min(1).max(100),
  name: z.string(),
  variants: z.array(z.looseObject({ id: z.string().min(1).max(100), name: z.string(), node: pageElement })),
})

/** For the panel and its tokens: a page built on the canvas, with its components, can weigh a few MB. */
const SIGNED_IN_BODY_MAX = 10 * 1024 * 1024
/** A WordPress export file (WXR): only text, but a large blog's can be big. */
const WXR_MAX = 200 * 1024 * 1024

/** Two addresses of the same server (scheme, host and port), or both empty (the provider's own). */
const sameServer = (a: string | undefined, b: string | undefined) => {
  if (!a || !b) return !a && !b
  try {
    return new URL(a).origin === new URL(b).origin
  } catch {
    return false
  }
}

/** This computer: a Host header that can only bring a link back here, never to someone else's server. */
const isLocalHost = (hostname: string) =>
  hostname === 'localhost' ||
  hostname.endsWith('.localhost') ||
  /^127\.\d+\.\d+\.\d+$/.test(hostname) ||
  hostname === '[::1]'

export function createApp(base: ServerContext) {
  // The languages chosen in Impostazioni → Lingue win over the config's; read once, then kept current.
  let languages: unknown = null
  const ctx: ServerContext = { ...base, config: () => withLocales(base.config(), languages) }
  const content: ContentStore = createContentStore(ctx.database.db)
  const auth: AuthStore = createAuthStore(ctx.database.db)
  const mediaStore = createMediaStore(ctx.database.db)
  const settings = createSettingsStore(ctx.database.db)
  const languagesLoaded = settings.get('locales').then((v) => {
    languages = v
  })
  const submissions = createSubmissionStore(ctx.database.db)
  const comments = createCommentStore(ctx.database.db)
  const activityLog = createActivityStore(ctx.database.db)
  const schedules = createScheduleStore(ctx.database.db)
  const releases = createReleaseStore(ctx.database.db)
  const newsletter = createNewsletterStore(ctx.database.db)
  const previewLinks = createPreviewLinkStore(ctx.database.db)
  const backups = createBackups(ctx.database, () => ctx.config().media.dir)
  const backupSettings = async (): Promise<BackupSettings> => ({
    ...DEFAULT_BACKUPS,
    ...(await settings.get<Partial<BackupSettings>>('backups')),
  })
  /** Once a day, a copy of the database, made by the server itself; old copies go. */
  const autoBackup = async () => {
    const s = await backupSettings()
    if (!s.enabled || !backups.available()) return
    const last = (await backups.list())[0]
    if (last && Date.now() - last.createdAt.getTime() < 23 * 60 * 60_000) return
    const made = await backups.create('auto')
    await backups.prune(s.keep)
    await backups.mirrorMedia()
    await activityLog.record({
      userId: null,
      userName: '',
      action: 'backup.created',
      target: made.name,
      detail: { auto: true },
      ip: null,
    })
  }
  const backupFailed = (error: unknown) => console.error('Materialize: backup not made', error)

  // ---------- the copy outside the server (S3, WebDAV) ----------

  const offsiteSettings = async (): Promise<OffsiteSettings> => ({
    ...DEFAULT_OFFSITE,
    ...(await settings.get<Partial<OffsiteSettings>>('offsite')),
  })
  /**
   * The language of the people who get the site's notices (a form's messages): the account with
   * that address, else the first administrator's, else Italian.
   */
  const ownerLang = async (address: string): Promise<Lang> => {
    const users = await auth.listUsers()
    const owner =
      users.find((u) => u.email.toLowerCase() === address.toLowerCase()) ?? users.find((u) => u.role === 'admin')
    return langFor(owner?.locale)
  }
  let offsiteRunning = false
  /** One run; the outcome is kept, and administrators hear by email the first time it fails. */
  const offsiteRun = async (fresh: boolean): Promise<OffsiteStatus> => {
    if (offsiteRunning) throw new ApiError(409, 'offsite_running', 'A copy is already being made')
    offsiteRunning = true
    const before = await settings.get<OffsiteStatus>('offsite-status')
    let status: OffsiteStatus
    try {
      status = await runOffsite(await offsiteSettings(), backups, ctx.config().media.dir, fresh)
    } catch (error) {
      status = { at: new Date().toISOString(), ok: false, message: (error as Error).message }
      if (before?.ok !== false)
        for (const admin of (await auth.listUsers()).filter((u) => u.role === 'admin'))
          await withLang(langFor(admin.locale), () =>
            mailNotice(admin.email, t('Backup fuori dal server non riuscito'), [
              t('La copia dei backup di {site} fuori dal server non è riuscita: {message}', {
                site: ctx.config().site.name,
                message: status.message,
              }),
              t(
                'Controlla in Impostazioni → Sicurezza → Backup. Ti scriviamo di nuovo solo quando torna a funzionare e si ferma di nuovo.',
              ),
            ]),
          )
    } finally {
      offsiteRunning = false
    }
    await settings.set('offsite-status', status)
    await activityLog.record({
      userId: null,
      userName: '',
      action: status.ok ? 'backup.offsite' : 'backup.offsite_failed',
      target: status.database ?? '',
      detail: status.ok ? { media: status.media, fonts: status.fonts } : { message: status.message },
      ip: null,
    })
    return status
  }
  /** After the daily copy: once a day, unless the last run failed (then every hour until it works). */
  const autoOffsite = async () => {
    const s = await offsiteSettings()
    if (s.kind === 'off' || !s.key || offsiteRunning) return
    const last = await settings.get<OffsiteStatus>('offsite-status')
    if (last?.ok && Date.now() - new Date(last.at).getTime() < 23 * 60 * 60_000) return
    await offsiteRun(false)
  }
  const nightly = async () => {
    await autoBackup().catch(backupFailed)
    await autoOffsite().catch((error) => console.error('Materialize: offsite copy not made', error))
  }
  setTimeout(() => void nightly(), 60_000).unref?.()
  setInterval(() => void nightly(), 60 * 60_000).unref?.()

  const updateSettings = async (): Promise<UpdateSettings> => ({
    ...DEFAULT_UPDATES,
    ...(await settings.get<Partial<UpdateSettings>>('updates')),
  })
  /** A copy of the database (and of the media) right before an update. */
  const backupBeforeUpdate = async () => {
    if (!backups.available()) return
    await backups.create('prima-dell-aggiornamento')
    await backups.prune((await backupSettings()).keep)
    await backups.mirrorMedia()
  }
  /** Every few hours: is there a new version? Fixes install by themselves when the admin allowed it. */
  const autoUpdate = async () => {
    if (!ctx.updates) return
    const s = await ctx.updates.check()
    if (!(await updateSettings()).auto || s.unavailable || !s.latest || !isPatch(s.latest, s.current)) return
    // Not again a version that already failed to start here, or one the admin went back from.
    if (s.last && !s.last.ok && s.last.kind === 'install' && s.last.to === s.latest) return
    if (s.last?.kind === 'rollback' && s.last.from === s.latest) return
    await ctx.updates.install(s.latest, backupBeforeUpdate)
    await activityLog.record({
      userId: null,
      userName: '',
      action: 'update.install',
      target: s.latest,
      detail: { auto: true, from: s.current },
      ip: null,
    })
  }
  const updateFailed = (error: unknown) => console.error('Materialize: update check failed', error)
  // Soon after starting, so the panel knows at once (the registry answers in a moment).
  setTimeout(() => void autoUpdate().catch(updateFailed), 15_000).unref?.()
  // Often enough that the panel announces a release the same day; auto-installs still wait for one.
  setInterval(() => void autoUpdate().catch(updateFailed), 6 * 60 * 60_000).unref?.()
  /**
   * Who has a document open, in memory: each editor checks in every few seconds with the element it
   * has selected. Gone after 30 s of silence.
   */
  const presence = new Map<string, Map<string, { id: string; name: string; selected: string | null; at: number }>>()
  // A form can be sent a few times a minute from one address: enough for people, not for spam.
  const allowForm = createLimiter(5, 60_000)
  // And from one address across every form: form names are whatever the sender writes.
  const allowFormIp = createLimiter(10, 60_000)
  const allowFormIpHour = createLimiter(60, 60 * 60_000)
  // Forms the site built by hand (no form on a published page): any name goes, so fewer of them.
  const allowHandForm = createLimiter(3, 60_000)
  const privateWebhooks = base.privateWebhooks ?? process.env.MATERIALIZE_PRIVATE_WEBHOOKS === '1'
  const files = createMediaFiles(ctx.config().media.dir)
  // Fonts are cached next to the media library (.materialize/fonts by default).
  const fonts = createFonts(join(dirname(resolve(ctx.config().media.dir)), 'fonts'))
  // Files sent with the site's forms: next to the database, never served by the public site.
  const uploadsDir = join(dirname(resolve(ctx.config().media.dir)), 'uploads')
  let formCache: { at: number; forms: Map<string, FormDefinition> } | null = null
  /** Published pages that take comments, by address: built when first asked, dropped on every publish. */
  let discussionIndex: Promise<Map<string, { def: Collection; doc: StoredDocument }>> | null = null
  /** The live site changed: rebuild it, and read its forms again. */
  const sitePublished = () => {
    formCache = null
    discussionIndex = null
    ctx.onPublish?.()
  }
  const app = new Hono<Env>()

  /**
   * Custom code and where form messages go: an administrator, by hand, from the panel. Not with a
   * personal token nor through the assistant, whoever owns it: a leaked token, or an AI steered by
   * what it reads, would otherwise put scripts on the site or send the forms elsewhere.
   */
  const guardEmbeds = (c: Context<Env>, before: unknown, after: unknown) => {
    if (sameEmbeds(before, after)) return
    if (c.get('viaToken')) throw new ApiError(403, 'embed_admin_only', embedByHand())
    if (c.get('user').role !== 'admin')
      throw new ApiError(
        403,
        'embed_admin_only',
        t('Solo un amministratore può modificare il codice personalizzato e dove arrivano i messaggi dei moduli'),
      )
  }

  /** Editors who may only change contents (Persone → Redattori): words, links and images, not the layout. */
  const contentOnly = async (user: User) =>
    user.role !== 'admin' && !!(await settings.get<{ editorsContentOnly?: boolean }>('editorial'))?.editorsContentOnly
  const designLocked = () =>
    new ApiError(403, 'content_only', t('Puoi modificare testi, collegamenti e immagini, non il layout della pagina'))
  const guardDesign = async (user: User, before: unknown, after: unknown) => {
    const pages = (v: unknown) => (Array.isArray(v) ? (v as PageNode[]) : [])
    if (!sameDesign(pages(before), pages(after)) && (await contentOnly(user))) throw designLocked()
  }

  /** The same for a new page: empty, or a copy of one of the site (Duplica), not a layout of its own. */
  const guardNewDesign = async (user: User, def: Collection, lang: string, data: Record<string, unknown>) => {
    const designed = Object.entries(def.fields).filter(
      ([name, f]) => f.kind === 'page' && Array.isArray(data[name]) && (data[name] as unknown[]).length,
    )
    if (!designed.length || !(await contentOnly(user))) return
    const same = (doc: StoredDocument) =>
      designed.every(([name]) =>
        [doc.data[name], doc.publishedData?.[name]].some(
          (page) => Array.isArray(page) && sameDesign(page as PageNode[], data[name] as PageNode[]),
        ),
      )
    for (let offset = 0; ; offset += 50) {
      const { items } = await content.list(def.name, { locale: lang, limit: 50, offset })
      if (!items.length) throw designLocked()
      if ((await content.getMany(items.map((i) => i.id))).some(same)) return
    }
  }

  const collection = (name: string): Collection => {
    const found = ctx.config().collections.find((x) => x.name === name)
    if (!found) throw new ApiError(404, 'unknown_collection', `There is no collection named "${name}"`)
    return found
  }

  const locale = (value: string | undefined): string => {
    const { locales } = ctx.config()
    const chosen = value ?? locales.default
    if (!locales.available.includes(chosen))
      throw new ApiError(400, 'unknown_locale', `Locale "${chosen}" is not enabled`)
    return chosen
  }

  /**
   * Who is connecting: the socket's address, or the proxy's X-Forwarded-For when the config says
   * the site sits behind one (otherwise anyone could send that header and pretend).
   */
  const clientIp = (c: Context): string => {
    const trust = ctx.config().server.trustProxy
    if (trust) {
      // Each proxy adds the address it saw at the end: what comes before can be written by anyone.
      // So the address is read from the right, past the proxies the config trusts.
      const hops = typeof trust === 'number' ? Math.max(1, Math.floor(trust)) : 1
      const chain = (c.req.header('x-forwarded-for') ?? '')
        .split(',')
        .map((a) => a.trim())
        .filter(Boolean)
      const forwarded = chain[Math.max(0, chain.length - hops)] || c.req.header('x-real-ip')
      if (forwarded) return plainAddress(forwarded)
    }
    try {
      return plainAddress(getConnInfo(c).remote.address ?? 'local')
    } catch {
      return 'local'
    }
  }
  /** Who the limits count: the address, or the whole network of an IPv6 one. */
  const visitor = (c: Context) => networkOf(clientIp(c))

  /**
   * Notes what happened in the activity log (Impostazioni → Sicurezza). `who` defaults to the
   * signed-in person; a failure to write never stops the request.
   */
  const record = async (
    c: Context,
    action: string,
    target = '',
    detail: Record<string, unknown> | null = null,
    who?: { id: string; name: string } | null,
  ) => {
    const user = who === undefined ? (c.get('user') as User | undefined) : who
    try {
      await activityLog.record({
        userId: user?.id ?? null,
        userName: user?.name ?? '',
        action,
        target,
        detail,
        ip: clientIp(c),
      })
    } catch (error) {
      console.error('Materialize: activity not recorded', error)
    }
  }

  /**
   * Whether the browser reached the site over HTTPS: directly, through a proxy the config trusts,
   * or at a site whose address is https (not on this computer, where browsers may refuse a secure
   * cookie over plain http). The session cookie then never travels in clear.
   */
  const secureRequest = (c: Context) => {
    const url = new URL(c.req.url)
    if (url.protocol === 'https:') return true
    if (ctx.config().server.trustProxy && c.req.header('x-forwarded-proto')?.split(',')[0]?.trim() === 'https')
      return true
    return !isLocalHost(url.hostname) && !!ctx.config().site.url?.startsWith('https:')
  }

  const startSession = async (c: Context, userId: string) => {
    const { token, expiresAt } = await auth.createSession(userId, SESSION_TTL, {
      userAgent: c.req.header('user-agent'),
      ip: clientIp(c),
    })
    setCookie(c, SESSION_COOKIE, token, {
      httpOnly: true,
      sameSite: 'Lax',
      secure: secureRequest(c),
      path: '/',
      expires: expiresAt,
    })
  }

  /** The bearer token of a request, if it sends one (personal access tokens). */
  const bearerOf = (c: Context) => /^Bearer\s+(\S+)$/i.exec(c.req.header('authorization') ?? '')?.[1]

  const requireUser: MiddlewareHandler<Env> = async (c, next) => {
    const bearer = bearerOf(c)
    if (bearer) {
      const user = await auth.userForToken(bearer)
      if (!user) throw new ApiError(401, 'invalid_token', 'This access token is not valid or was revoked')
      if (!secondStep(user) && (await twoFactorRequired()))
        throw new ApiError(403, 'two_factor_required', 'Set up two-step verification to continue')
      c.set('user', user)
      c.set('viaToken', true)
      useProfileLang(user.locale)
      return next()
    }
    const token = getCookie(c, SESSION_COOKIE)
    const user = token ? await auth.userForSession(token) : null
    if (!user) throw new ApiError(401, 'unauthenticated', 'Sign in to continue')
    c.set('user', user)
    if (c.req.header(AI_HEADER)) c.set('viaToken', true)
    useProfileLang(user.locale)
    // When the site requires two-step verification, someone without it can only set it up.
    if (!secondStep(user) && !c.req.path.startsWith('/api/auth/') && (await twoFactorRequired()))
      throw new ApiError(403, 'two_factor_required', 'Set up two-step verification to continue')
    await next()
  }

  /** A second step beyond the password: a code from an app, or a passkey (the device itself asks for Face ID, Touch ID or a PIN). */
  const secondStep = (user: User) => user.twoFactor || user.passkeys > 0

  const twoFactorRequired = async () =>
    !!(await settings.get<{ requireTwoFactor?: boolean }>('security'))?.requireTwoFactor

  /** Only from the panel: a token cannot make or revoke tokens, nor change who someone is. */
  const requireSession: MiddlewareHandler<Env> = async (c, next) => {
    if (c.get('viaToken')) throw new ApiError(403, 'session_required', 'Do this from the admin panel')
    await next()
  }

  const requireAdmin: MiddlewareHandler<Env> = async (c, next) => {
    if (c.get('user').role !== 'admin') throw new ApiError(403, 'forbidden', 'Only administrators can do this')
    await next()
  }

  /** The public address of a document, with the locale prefix outside the default locale. */
  const publicUrl = (def: Collection, locale: string, data: Record<string, unknown>): string | null => {
    if (!def.url) return null
    const path = def.url(data as never)
    if (locale === ctx.config().locales.default) return path
    return `/${locale}${path === '/' ? '' : path}`
  }

  /** A document as the admin sees it, with what still needs fixing before it can be published. */
  const toJson = async (doc: StoredDocument) => {
    const def = ctx.config().collections.find((x) => x.name === doc.collection)
    const check = def ? validate(def, prepare(def, doc.data)) : null
    return {
      ...doc,
      url: def?.url ? def.url(doc.data as never) : null,
      issues: check && !check.ok ? check.issues : [],
      /** When it goes on or off the site by itself, and the last scheduled action that failed. */
      schedule: readSchedule(await schedules.forDocument(doc.id)),
      /** The release it goes out with, if any. */
      release: await releases
        .forDocument(doc.id)
        .then((r) =>
          r
            ? { id: r.id, name: r.name, runAt: r.runAt, action: r.items.find((i) => i.documentId === doc.id)?.action }
            : null,
        ),
    }
  }

  /**
   * Drafts are saved even when incomplete, so autosave never loses work: problems come back as `issues` (see toJson).
   * Only valid content can be published.
   */
  const draftData = (def: Collection, raw: Record<string, unknown>) => {
    const prepared = prepare(def, raw)
    const result = validate(def, prepared)
    const data = result.ok ? (result.data as Record<string, unknown>) : prepared
    const slugValue = def.slugField ? data[def.slugField] : undefined
    const slug = typeof slugValue === 'string' && SLUG_PATTERN.test(slugValue) ? slugValue : null
    return { data, slug, title: titleOf(def, data) }
  }

  const publishableData = (def: Collection, raw: Record<string, unknown>) => {
    const result = validate(def, prepare(def, raw))
    if (!result.ok) throw new ApiError(422, 'invalid_content', 'Some fields need attention', result.issues)
    return result.data as Record<string, unknown>
  }

  const slugGuard = async <T>(run: () => Promise<T>): Promise<T> => {
    try {
      return await run()
    } catch (error) {
      if (error instanceof SlugTakenError) throw new ApiError(409, 'slug_taken', error.message)
      throw error
    }
  }

  // Library files are the og:image of shared pages and the enclosures of the RSS feed: social previews
  // and feed readers load them from other sites. Registered before secureHeaders, so this runs after it.
  app.use('/media/*', async (c, next) => {
    await next()
    c.res.headers.set('cross-origin-resource-policy', 'cross-origin')
  })
  app.use('*', secureHeaders())
  // Every body is limited before anything reads it: the sign-in, setup and form routes are open to
  // anyone. Uploads and the WordPress export set their own limits (larger, after the sign-in check).
  const ownLimit = /^\/api\/(media|forms\/[^/]+|import\/wordpress\/analyze|backups\/restore|setup\/restore)$/
  const limitBody = (max: number) =>
    bodyLimit({
      maxSize: max,
      onError: () => {
        throw new ApiError(413, 'body_too_large', t('La richiesta è troppo grande'))
      },
    })
  const smallBody = limitBody(BODY_MAX)
  const signedInBody = limitBody(SIGNED_IN_BODY_MAX)
  const limitRequest: MiddlewareHandler = (c, next) => {
    if (c.req.method === 'POST' && ownLimit.test(c.req.path)) return next()
    // Only the larger size for a request that says who sends it; the sign-in check comes after.
    return (bearerOf(c) || getCookie(c, SESSION_COOKIE) ? signedInBody : smallBody)(c, next)
  }
  app.use('/api/*', limitRequest)
  app.use('/mcp', limitRequest)
  // Requests with a bearer token carry no cookie, so a forged form cannot ride on them.
  const checkOrigin = csrf()
  app.use('/api/*', (c, next) =>
    // Leaving the newsletter with one click from the email app comes with no Origin: the token is the proof.
    bearerOf(c) || c.req.path.startsWith('/api/newsletter/unsubscribe/') ? next() : checkOrigin(c, next),
  )
  // Every request in the language of whoever makes it (see lang.ts).
  app.use('*', requestLang)

  // Answers change with every edit: browsers must not reuse them.
  app.use('/api/*', async (c, next) => {
    await next()
    if (!c.res.headers.has('cache-control')) c.res.headers.set('cache-control', 'no-store')
  })

  app.onError((error, c) => {
    if (error instanceof HTTPException) return error.getResponse()
    console.error(error)
    return c.json({ error: { code: 'internal', message: 'Something went wrong on the server' } }, 500)
  })
  app.notFound((c) => c.json({ error: { code: 'not_found', message: 'Not found' } }, 404))

  app.get('/', async (c) => c.html(statusPage(ctx.config(), VERSION, (await auth.countUsers()) === 0)))
  app.get('/admin', (c) => c.redirect('/admin/'))
  app.get('/admin/*', (c) => serveAdmin(c, ctx.adminDir))
  app.get('/api/health', (c) => c.json({ ok: true, version: VERSION }))

  // MCP (Streamable HTTP, stateless): AI clients connect with a personal access token and act as
  // its owner through the same API, checks included.
  app.all('/mcp', requireUser, async (c) => {
    const server = createMcpServer(apiCaller(app.fetch, credentialsOf(c)), VERSION)
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    })
    await server.connect(transport)
    return transport.handleRequest(c.req.raw)
  })

  // ---------- setup & auth ----------

  /** What the installation checks before it starts: each with what to do when it is not right. */
  const setupChecks = async (c: Context) => {
    const checks: { id: string; label: string; state: 'ok' | 'warn' | 'error'; detail: string }[] = []
    const node = Number(process.versions.node.split('.')[0])
    checks.push({
      id: 'node',
      label: `Node.js ${process.versions.node}`,
      state: node >= 24 ? 'ok' : 'error',
      detail: node >= 24 ? t('Versione adatta.') : t('Serve Node 24 o più recente.'),
    })
    const mediaDir = resolve(ctx.config().media.dir)
    let writable = true
    try {
      await mkdir(mediaDir, { recursive: true })
      await access(mediaDir, constants.W_OK)
    } catch {
      writable = false
    }
    checks.push({
      id: 'files',
      label: t('Cartella dei file'),
      state: writable ? 'ok' : 'error',
      detail: writable
        ? t('Database e immagini si possono salvare.')
        : t('Il programma non può scrivere in {dir}: dagli i permessi su quella cartella.', { dir: mediaDir }),
    })
    checks.push({
      id: 'site',
      label: t('Sito'),
      state: ctx.preview ? 'ok' : 'warn',
      detail: ctx.preview
        ? t('Il sito si genera da solo a ogni pubblicazione.')
        : t('Solo il CMS: in questa cartella non c’è un sito Astro.'),
    })
    const url = new URL(c.req.url)
    const local = /^(localhost|127\.|\[::1\])/.test(url.hostname)
    const https = url.protocol === 'https:' || c.req.header('x-forwarded-proto') === 'https'
    checks.push({
      id: 'https',
      label: t('Connessione sicura'),
      state: https || local ? 'ok' : 'warn',
      detail: https
        ? t('HTTPS attivo.')
        : local
          ? t('In locale non serve HTTPS.')
          : t(
              'Senza HTTPS la password viaggia in chiaro: attivalo prima di metterlo online (guida in docs/sicurezza.md).',
            ),
    })
    const updates = await ctx.updates?.status()
    checks.push({
      id: 'updates',
      label: t('Aggiornamenti'),
      state: updates && !updates.unavailable ? 'ok' : 'warn',
      detail:
        updates && !updates.unavailable
          ? t('Si installano dal pannello, con un clic.')
          : (updates?.unavailable ?? t('Si installano da terminale.')),
    })
    return checks
  }

  /** The install code, compared in constant time. Without one (materialize dev), the installation is open. */
  const setupTokenMatches = (given: string | undefined) => {
    if (!ctx.setupToken) return true
    const a = createHash('sha256')
      .update(given ?? '')
      .digest()
    const b = createHash('sha256').update(ctx.setupToken).digest()
    return timingSafeEqual(a, b)
  }

  app.get('/api/setup', async (c) => {
    const needsSetup = (await auth.countUsers()) === 0
    if (!needsSetup) return c.json({ needsSetup })
    await languagesLoaded
    const config = ctx.config()
    const named = config.collections.find((def) => def.singleton && def.fields.siteName)
    const current = named
      ? (await content.list(named.name, { locale: config.locales.default, limit: 1 })).items[0]
      : null
    const doc = current ? await content.get(current.id) : null
    return c.json({
      needsSetup,
      needsToken: !!ctx.setupToken,
      restore: await restoreState(true),
      checks: await setupChecks(c),
      site: {
        name: (doc?.data.siteName as string | undefined) || config.site.name,
        locale: config.locales.default,
      },
    })
  })

  app.post('/api/setup', async (c) => {
    const input = await body(c, setupBody)
    if ((await auth.countUsers()) > 0) throw new ApiError(409, 'already_set_up', 'An administrator already exists')
    if (!setupTokenMatches(input.token))
      throw new ApiError(
        403,
        'setup_token',
        t('Per installare serve il link stampato all’avvio del server (materialize start), con il suo codice'),
      )
    // The site's language and name, before anything else is written in them.
    if (input.site?.locale && input.site.locale !== ctx.config().locales.default) {
      const value = { default: input.site.locale, available: [input.site.locale] }
      await settings.set('locales', value)
      languages = value
    }
    if (input.site?.name) await nameSite(input.site.name)
    const user = await auth.createUser({
      email: input.email,
      name: input.name,
      role: 'admin',
      passwordHash: await hashPassword(input.password),
    })
    await startSession(c, user.id)
    await record(c, 'user.setup', user.email, null, user)
    return c.json({ user }, 201)
  })

  /** The site's name lives in its settings document (a single document with a `siteName` field), published. */
  const nameSite = async (name: string) => {
    const config = ctx.config()
    const def = config.collections.find((d) => d.singleton && d.fields.siteName)
    if (!def) return
    const lang = config.locales.default
    const found = (await content.list(def.name, { locale: lang, limit: 1 })).items[0]
    const existing = found ? await content.get(found.id) : null
    const draft = draftData(def, { ...existing?.data, siteName: name })
    const doc = existing
      ? await content.update(existing.id, draft)
      : await content.create({ collection: def.name, locale: lang, ...draft })
    if (doc) await content.publish(doc.id)
    sitePublished()
  }

  /** The site's name as set in the panel (the settings singleton, published), else the config's. */
  const siteName = async (): Promise<string> => {
    const config = ctx.config()
    const def = config.collections.find((d) => d.singleton && d.fields.siteName)
    const found = def && (await content.list(def.name, { locale: config.locales.default, limit: 1 })).items[0]
    const name = found ? (await content.get(found.id))?.publishedData?.siteName : null
    return typeof name === 'string' && name.trim() ? name : config.site.name
  }

  /**
   * Sign-in pauses: after repeated failures an email, or an address, waits before trying again
   * (1, 2, 4… minutes). Saved in the database, so restarting the server does not reset them.
   */
  const checkLocks = async (...keys: string[]) => {
    for (const key of keys) {
      const until = await auth.lockedUntil(key)
      if (until) throw paused(until)
    }
  }
  const paused = (until: Date) => {
    const minutes = Math.max(1, Math.ceil((until.getTime() - Date.now()) / 60_000))
    return new ApiError(
      429,
      'too_many_attempts',
      t.n(minutes, 'Troppi tentativi: riprova tra un minuto', 'Troppi tentativi: riprova tra {n} minuti'),
    )
  }

  /**
   * An attempt at a password or a code, counted before it is checked: a hundred sent together are a
   * hundred attempts. `good` takes it back, and forgets the failures of the keys it names.
   */
  const attempt = async (limits: Record<string, number>) => {
    const { lockedUntil, taken } = await auth.takeAttempt(
      Object.entries(limits).map(([key, threshold]) => ({ key, threshold })),
    )
    if (lockedUntil) throw paused(lockedUntil)
    return {
      failures: (key: string) => taken.find((a) => a.key === key)?.failures ?? 0,
      good: (...forget: string[]) => auth.settleAttempt(taken, forget),
    }
  }

  /** The owner hears when someone keeps failing with their email. After the answer: how long it takes tells nothing. */
  const warnOwner = (email: string, locale?: string | null) =>
    void withLang(langFor(locale), () =>
      mailNotice(email, t('Tentativi di accesso non riusciti'), [
        t(
          'Qualcuno ha provato {n} volte di fila a entrare nel pannello del sito con il tuo indirizzo, senza la password giusta. Per sicurezza, da dove sono partiti i tentativi ora bisogna aspettare prima di riprovare.',
          { n: EMAIL_THRESHOLD },
        ),
        t(
          'Se eri tu, aspetta e riprova. Se non eri tu, la tua password è ancora al sicuro: per più protezione attiva la verifica in due passaggi dal tuo profilo.',
        ),
      ]),
    ).catch((error) => console.error('Materialize: email not sent', error))
  // While someone is paused, one line a minute in the activity log is enough.
  const noteBlocked = createLimiter(1, 60_000)

  /** Passwords accepted, codes still due: by ticket, in memory for a few minutes. */
  const challenges = new Map<string, { userId: string; until: number }>()
  const challenge = (userId: string) => {
    const now = Date.now()
    for (const [k, v] of challenges) if (v.until < now) challenges.delete(k)
    const ticket = randomBytes(24).toString('base64url')
    challenges.set(ticket, { userId, until: now + CHALLENGE_TTL })
    return ticket
  }

  /** Signs in, or asks for the second step when the account has two-step verification. */
  const signIn = async (c: Context, user: User, status: 200 | 201 = 200) => {
    if (user.twoFactor) return c.json({ twoFactor: true, ticket: challenge(user.id) }, 200)
    // With passkeys only, a password (typed, or new from a reset link) is not a second step where
    // the site asks for one: the passkey is.
    if (user.passkeys > 0 && (await twoFactorRequired()))
      throw new ApiError(403, 'passkey_required', 'Sign in with your passkey')
    await startSession(c, user.id)
    await record(c, 'login.ok', user.email, null, user)
    return c.json({ user }, status)
  }

  app.post('/api/auth/login', async (c) => {
    const input = await body(c, credentials)
    const email = input.email.trim().toLowerCase()
    const from = visitor(c)
    const here = `email-from:${from} ${email}`
    const tries = await attempt({
      [here]: EMAIL_THRESHOLD,
      [`email:${email}`]: ACCOUNT_THRESHOLD,
      [`ip:${from}`]: IP_THRESHOLD,
    }).catch(async (error) => {
      if (noteBlocked(from)) await record(c, 'login.blocked', email, null, null)
      throw error
    })
    const found = await auth.findForLogin(email)
    // A password is checked even for an unknown email: the answer takes as long either way.
    const ok = await verifyPassword(input.password, found?.passwordHash ?? (await dummyHash))
    if (!found || !ok) {
      if (found && tries.failures(`email:${email}`) === EMAIL_THRESHOLD) warnOwner(email, found.locale)
      await record(c, 'login.failed', email, { known: !!found }, found ? { id: found.id, name: found.name } : null)
      throw new ApiError(401, 'invalid_credentials', 'Email or password is not correct')
    }
    await tries.good(here, `email:${email}`)
    const { passwordHash: _, ...user } = found
    return signIn(c, user)
  })

  /** For the sign-in page: whether "Password dimenticata?" can send an email, or someone has to help. */
  app.get('/api/auth/recovery', async (c) => c.json({ mail: isConfigured(await settings.get<MailSettings>('mail')) }))

  /**
   * A forgotten password: a one-time link by email, valid an hour. The answer is the same whether
   * the email has an account or not, so nobody can learn who is registered; requests per email and
   * per address are limited, so nobody can flood an inbox.
   */
  app.post('/api/auth/forgot', async (c) => {
    const input = await body(c, z.object({ email: emailField }))
    const email = input.email.trim().toLowerCase()
    await attempt({ [`forgot:${email}`]: FORGOT_THRESHOLD, [`forgot-ip:${visitor(c)}`]: FORGOT_IP_THRESHOLD })
    const mail = isConfigured(await settings.get<MailSettings>('mail'))
    const origin = strangerOrigin(c)
    if (mail && !origin)
      console.warn('Materialize: no password link sent, because the site address (MATERIALIZE_SITE_URL) is not set')
    // After the answer: how long it takes must not tell whether the email has an account.
    if (mail && origin)
      void (async () => {
        const found = await auth.findForLogin(email)
        if (!found) return
        const { token } = await auth.createInvite({
          kind: 'reset',
          email: found.email,
          name: found.name,
          role: found.role,
          userId: found.id,
          ttlMs: FORGOT_TTL,
        })
        await withLang(langFor(found.locale), () =>
          mailLink(
            origin,
            found.email,
            t('Nuova password'),
            [
              t('Qualcuno ha chiesto una nuova password per il tuo account su {site}.', {
                site: ctx.config().site.name,
              }),
              t('Se non sei stato tu, ignora questa email: la password resta quella di prima.'),
              t('Per sceglierne una nuova, apri questo link entro un’ora:'),
            ],
            linkPath(token),
          ),
        )
        await record(c, 'password.forgot', found.email, null, { id: found.id, name: found.name })
      })().catch((error) => console.error('Materialize: password link not sent', error))
    return c.json({ ok: true, mail })
  })

  /** The second step: a code from the app, or a recovery code. */
  app.post('/api/auth/login/verify', async (c) => {
    const input = await body(
      c,
      z.object({ ticket: z.string().min(1).max(100), code: z.string().trim().min(6).max(20) }),
    )
    const pending = challenges.get(input.ticket)
    if (!pending || pending.until < Date.now()) {
      challenges.delete(input.ticket)
      throw new ApiError(401, 'challenge_expired', 'Sign in again')
    }
    const key = `2fa:${pending.userId}`
    const tries = await attempt({ [key]: EMAIL_THRESHOLD, [`ip:${visitor(c)}`]: IP_THRESHOLD })
    const state = await auth.twoFactorOf(pending.userId)
    let ok = false
    if (state?.secret) {
      const step = verifyCode(state.secret, input.code, state.lastStep)
      if (step !== null) ok = await auth.useStep(pending.userId, step)
      else if (input.code.replace(/\s/g, '').length > 6) ok = await auth.useRecoveryCode(pending.userId, input.code)
    }
    if (!ok) {
      const who = await auth.getUser(pending.userId)
      await record(c, 'login.code_failed', who?.email ?? '', null, who)
      throw new ApiError(401, 'invalid_code', 'The code is not correct')
    }
    challenges.delete(input.ticket)
    await tries.good(key)
    const user = await auth.getUser(pending.userId)
    if (!user) throw new ApiError(401, 'unauthenticated', 'Sign in to continue')
    await startSession(c, user.id)
    await record(c, 'login.ok', user.email, { twoFactor: true }, user)
    return c.json({ user })
  })

  app.post('/api/auth/logout', async (c) => {
    const token = getCookie(c, SESSION_COOKIE)
    if (token) {
      const user = await auth.userForSession(token)
      await auth.deleteSession(token)
      if (user) await record(c, 'logout', user.email, null, user)
    }
    deleteCookie(c, SESSION_COOKIE, { path: '/' })
    return c.json({ ok: true })
  })

  app.get('/api/auth/me', requireUser, async (c) =>
    c.json({
      user: c.get('user'),
      needsTwoFactor: !secondStep(c.get('user')) && (await twoFactorRequired()),
      passkeysAvailable: !!passkeySite(c),
    }),
  )

  // ---------- account security: two-step verification and devices ----------

  const checkPassword = async (userId: string, password: string, path = 'password') => {
    // Someone at a computer left open can try too: the same few attempts as at the door.
    const key = `password:${userId}`
    const tries = await attempt({ [key]: EMAIL_THRESHOLD })
    const hash = await auth.getPasswordHash(userId)
    if (!hash || !(await verifyPassword(password, hash)))
      throw new ApiError(422, 'wrong_password', 'The password is not correct', [
        {
          path,
          message: path === 'current' ? t('La password attuale non è corretta') : t('La password non è corretta'),
        },
      ])
    await tries.good(key)
  }

  app.get('/api/auth/security', requireUser, requireSession, async (c) => {
    const user = c.get('user')
    const state = await auth.twoFactorOf(user.id)
    const current = auth.sessionId(getCookie(c, SESSION_COOKIE) ?? '')
    return c.json({
      twoFactor: { enabled: !!state?.secret, recoveryLeft: state?.recoveryLeft ?? 0 },
      required: await twoFactorRequired(),
      sessions: (await auth.listSessions(user.id)).map((s) => ({ ...s, current: s.id === current })),
      passkeys: (await auth.listPasskeys(user.id)).map(({ id, name, createdAt, lastUsedAt }) => ({
        id,
        name,
        createdAt,
        lastUsedAt,
      })),
      passkeysAvailable: !!passkeySite(c),
    })
  })

  /**
   * Step one: a new secret to scan; it is used only once a code confirms it. The password again: at a
   * computer left open, someone could otherwise lock its owner out with a phone of their own.
   */
  app.post('/api/auth/2fa/setup', requireUser, requireSession, async (c) => {
    const input = await body(c, z.object({ password: z.string().min(1).max(MAX_PASSWORD) }))
    const user = c.get('user')
    if (user.twoFactor) throw new ApiError(409, 'two_factor_on', 'Two-step verification is already on')
    await checkPassword(user.id, input.password)
    const secret = newSecret()
    await auth.setPendingSecret(user.id, secret)
    return c.json({ secret, uri: otpauthUri(secret, user.email, ctx.config().site.name) })
  })

  /** Step two: the first code turns it on; the recovery codes are shown this once. */
  app.post('/api/auth/2fa/enable', requireUser, requireSession, async (c) => {
    const input = await body(c, z.object({ code: z.string().trim().min(6).max(10) }))
    const user = c.get('user')
    const state = await auth.twoFactorOf(user.id)
    if (!state?.pending) throw new ApiError(409, 'no_setup', 'Start the setup again')
    const step = verifyCode(state.pending, input.code)
    if (step === null)
      throw new ApiError(422, 'invalid_code', 'The code is not correct', [
        { path: 'code', message: t('Il codice non è corretto') },
      ])
    const codes = recoveryCodes()
    await auth.enableTwoFactor(user.id, step, codes)
    await record(c, 'twofactor.enabled', user.email)
    return c.json({ recoveryCodes: codes })
  })

  app.post('/api/auth/2fa/disable', requireUser, requireSession, async (c) => {
    const input = await body(c, z.object({ password: z.string().min(1).max(MAX_PASSWORD) }))
    if (!c.get('user').passkeys && (await twoFactorRequired()))
      throw new ApiError(409, 'two_factor_required', 'This site requires two-step verification')
    await checkPassword(c.get('user').id, input.password)
    await auth.disableTwoFactor(c.get('user').id)
    await record(c, 'twofactor.disabled', c.get('user').email)
    return c.json({ ok: true })
  })

  app.post('/api/auth/2fa/recovery', requireUser, requireSession, async (c) => {
    const input = await body(c, z.object({ password: z.string().min(1).max(MAX_PASSWORD) }))
    await checkPassword(c.get('user').id, input.password)
    if (!c.get('user').twoFactor) throw new ApiError(409, 'two_factor_off', 'Two-step verification is off')
    const codes = recoveryCodes()
    await auth.setRecoveryCodes(c.get('user').id, codes)
    await record(c, 'twofactor.recovery', c.get('user').email)
    return c.json({ recoveryCodes: codes })
  })

  // ---------- passkeys ----------

  const passkeys = createPasskeys()

  /**
   * Where passkeys work. Online, the site's own address (MATERIALIZE_SITE_URL, site.url): a passkey
   * is bound to it, so the Host header of a stranger's request is never trusted. On this computer,
   * the address in use. Null online without the site's address: passkeys need it.
   */
  const passkeySite = (c: Context): PasskeySite | null => {
    const url = new URL(c.req.url)
    const site = siteOrigin()
    const name = ctx.config().site.name
    if (site && new URL(site).hostname === url.hostname) return { origin: site, rpID: url.hostname, name }
    if (isLocalHost(url.hostname))
      return { origin: `${secureRequest(c) ? 'https' : 'http'}://${url.host}`, rpID: url.hostname, name }
    // Behind a proxy that changes the Host header: the site's address is the one the browser sees.
    return site ? { origin: site, rpID: new URL(site).hostname, name } : null
  }

  const needPasskeySite = (c: Context) => {
    const site = passkeySite(c)
    if (!site)
      throw new ApiError(
        409,
        'passkeys_unavailable',
        'Passkeys need the site address: set MATERIALIZE_SITE_URL or site.url on the server',
      )
    return site
  }

  /** Step one of a new passkey: the password again, as for every change to how someone signs in. */
  app.post('/api/auth/passkeys/options', requireUser, requireSession, async (c) => {
    const input = await body(c, z.object({ password: z.string().min(1).max(MAX_PASSWORD) }))
    const user = c.get('user')
    const site = needPasskeySite(c)
    await checkPassword(user.id, input.password)
    return c.json(await passkeys.registration(site, user, await auth.listPasskeys(user.id)))
  })

  /** Step two: the device's answer becomes a passkey of this account. */
  app.post('/api/auth/passkeys', requireUser, requireSession, async (c) => {
    const input = await body(
      c,
      z.object({
        ticket: z.string().min(1).max(100),
        response: z.record(z.string(), z.unknown()),
        name: z.string().trim().max(80).optional(),
      }),
    )
    const user = c.get('user')
    const made = await passkeys.register(needPasskeySite(c), user.id, input.ticket, input.response as never)
    if (!made) throw new ApiError(422, 'invalid_passkey', 'The passkey could not be verified: try again')
    if (await auth.passkeyByCredential(made.credentialId))
      throw new ApiError(409, 'passkey_exists', 'This passkey is already saved')
    const passkey = await auth.addPasskey({
      ...made,
      userId: user.id,
      name: input.name || t('Passkey'),
    })
    await record(c, 'passkey.added', user.email, { name: passkey.name })
    const { id, name, createdAt, lastUsedAt } = passkey
    return c.json({ passkey: { id, name, createdAt, lastUsedAt } }, 201)
  })

  app.delete('/api/auth/passkeys/:id', requireUser, requireSession, async (c) => {
    const input = await body(c, z.object({ password: z.string().min(1).max(MAX_PASSWORD) }))
    const user = c.get('user')
    // The last way past the password, where the site requires one: it is replaced first, then removed.
    if (!user.twoFactor && user.passkeys <= 1 && (await twoFactorRequired()))
      throw new ApiError(409, 'two_factor_required', 'This site requires two-step verification')
    await checkPassword(user.id, input.password)
    const passkey = (await auth.listPasskeys(user.id)).find((p) => p.id === c.req.param('id'))
    if (!passkey || !(await auth.removePasskey(user.id, passkey.id)))
      throw new ApiError(404, 'not_found', 'This passkey does not exist')
    await record(c, 'passkey.removed', user.email, { name: passkey.name })
    return c.body(null, 204)
  })

  /** Signing in with a passkey: no email, the device offers the passkeys it keeps for this site. */
  // Asked before anyone is known: a few times a minute per address is plenty for people.
  const allowPasskeyOptions = createLimiter(20, 60_000)

  app.post('/api/auth/passkey/options', async (c) => {
    const site = needPasskeySite(c)
    if (!allowPasskeyOptions(visitor(c)))
      throw new ApiError(429, 'too_many_attempts', t('Troppi tentativi: riprova tra un minuto'))
    await checkLocks(`ip:${visitor(c)}`)
    return c.json(await passkeys.authentication(site))
  })

  app.post('/api/auth/passkey', async (c) => {
    const input = await body(
      c,
      z.object({ ticket: z.string().min(1).max(100), response: z.record(z.string(), z.unknown()) }),
    )
    const site = needPasskeySite(c)
    const tries = await attempt({ [`ip:${visitor(c)}`]: IP_THRESHOLD })
    const credentialId = typeof input.response.id === 'string' ? input.response.id : ''
    const passkey = credentialId ? await auth.passkeyByCredential(credentialId) : null
    const counter = passkey ? await passkeys.authenticate(site, input.ticket, input.response as never, passkey) : null
    const user = passkey && counter !== null ? await auth.getUser(passkey.userId) : null
    if (!passkey || counter === null || !user) {
      await record(c, 'login.passkey_failed', passkey?.name ?? '', null, null)
      throw new ApiError(401, 'invalid_passkey', 'This passkey was not accepted')
    }
    await tries.good()
    await auth.usePasskey(passkey.id, counter)
    await startSession(c, user.id)
    await record(c, 'login.ok', user.email, { passkey: true }, user)
    return c.json({ user })
  })

  app.delete('/api/auth/sessions/:id', requireUser, requireSession, async (c) => {
    if (!(await auth.endSession(c.get('user').id, c.req.param('id'))))
      throw new ApiError(404, 'not_found', 'This device is not signed in')
    await record(c, 'session.ended', c.get('user').email)
    return c.json({ ok: true })
  })

  app.post('/api/auth/sessions/others', requireUser, requireSession, async (c) => {
    const ended = await auth.endOtherSessions(c.get('user').id, getCookie(c, SESSION_COOKIE))
    await record(c, 'session.ended_others', c.get('user').email, { ended })
    return c.json({ ended })
  })

  // The site's rules (Persone): two-step verification for everyone.
  app.get('/api/security', requireUser, requireAdmin, async (c) =>
    c.json({ requireTwoFactor: await twoFactorRequired() }),
  )

  /** Groups of the activity log, by the start of their action codes. */
  const ACTIVITY_GROUPS: Record<string, string[]> = {
    access: ['login.', 'logout', 'session.', 'twofactor.', 'passkey.', 'token.', 'security.', 'password.'],
    people: ['user.'],
    content: ['document.', 'release.', 'site.', 'newsletter.', 'import.', 'media.', 'message.'],
    settings: ['settings.', 'backup.', 'update.'],
  }

  app.get('/api/activity', requireUser, requireAdmin, async (c) => {
    const group = c.req.query('group')
    const before = Number(c.req.query('before'))
    const items = await activityLog.list({
      prefixes: group ? ACTIVITY_GROUPS[group] : undefined,
      before: before || undefined,
      limit: 50,
    })
    // Messages copied into the log (a release or a schedule that failed) are kept texts.
    return c.json({
      items: items.map((i) =>
        typeof i.detail?.message === 'string'
          ? { ...i, detail: { ...i.detail, message: t.read(i.detail.message) } }
          : i,
      ),
    })
  })

  /**
   * What an administrator should look at, in order: who signs in without a second step, whether
   * warnings can reach people by email, the connection, recent failed sign-ins, old tokens.
   */
  app.get('/api/security/overview', requireUser, requireAdmin, async (c) => {
    type Check = {
      id: string
      status: 'ok' | 'warn' | 'bad' | 'info'
      title: string
      detail: string
      action?: 'people' | 'profile' | 'mail' | 'backups'
    }
    const checks: Check[] = []
    const hoursAgo = (ms: number) =>
      new Intl.RelativeTimeFormat(intlLocaleOf(currentLang()), { numeric: 'auto' }).format(
        -Math.round(ms / 3_600_000),
        'hour',
      )
    const people = await auth.listUsers()
    const required = await twoFactorRequired()
    const admins = people.filter((p) => p.role === 'admin')
    const adminsWithout = admins.filter((p) => !secondStep(p))
    const without = people.filter((p) => !secondStep(p))
    checks.push(
      adminsWithout.length
        ? {
            id: 'admins-2fa',
            status: 'bad',
            title: t.n(
              adminsWithout.length,
              'Un amministratore entra con la sola password',
              '{n} amministratori entrano con la sola password',
            ),
            detail: t(
              '{names}: chi ruba quella password controlla tutto il sito. Attiva la verifica in due passaggi dal profilo → Sicurezza.',
              { names: adminsWithout.map((p) => p.name).join(', ') },
            ),
            action: adminsWithout.some((p) => p.id === c.get('user').id) ? 'profile' : 'people',
          }
        : {
            id: 'admins-2fa',
            status: 'ok',
            title: t('Gli amministratori usano la verifica in due passaggi'),
            detail: t('Per entrare servono password e codice dal telefono.'),
          },
    )
    checks.push(
      required
        ? {
            id: 'everyone-2fa',
            status: 'ok',
            title: t('Verifica in due passaggi richiesta a tutti'),
            detail: without.length
              ? t.n(
                  without.length,
                  'Una persona la attiverà al prossimo accesso.',
                  '{n} persone la attiveranno al prossimo accesso.',
                )
              : t('Tutti l’hanno attivata.'),
          }
        : {
            id: 'everyone-2fa',
            status: without.length ? 'warn' : 'ok',
            title: without.length
              ? t.n(
                  without.length,
                  'Una persona entra con la sola password',
                  '{n} persone entrano con la sola password',
                )
              : t('Tutti usano la verifica in due passaggi'),
            detail: without.length
              ? t('Puoi richiederla a tutti da Persone: chi non l’ha la attiverà al prossimo accesso.')
              : t('Puoi anche richiederla a tutti da Persone, per chi entrerà in futuro.'),
            action: without.length ? 'people' : undefined,
          },
    )
    const mail = isConfigured(await settings.get<MailSettings>('mail'))
    checks.push(
      mail
        ? {
            id: 'mail',
            status: 'ok',
            title: t('Gli avvisi arrivano per email'),
            detail: t(
              'Tentativi di accesso falliti, cambi di indirizzo e di verifica vengono segnalati a chi riguardano.',
            ),
          }
        : {
            id: 'mail',
            status: 'warn',
            title: t('L’invio delle email non è configurato'),
            detail: t(
              'Nessuno viene avvisato di tentativi di accesso falliti o di un indirizzo cambiato, e i link per una nuova password vanno mandati a mano.',
            ),
            action: 'mail',
          },
    )
    const url = new URL(c.req.url)
    const local = /^(localhost|127\.|\[::1\])/.test(url.hostname)
    const secure =
      url.protocol === 'https:' ||
      c.req.header('x-forwarded-proto') === 'https' ||
      !!ctx.config().site.url?.startsWith('https:')
    checks.push(
      local
        ? {
            id: 'https',
            status: 'info',
            title: t('Pannello aperto in locale'),
            detail: t('Online, il sito va servito in HTTPS: password e sessioni viaggiano cifrate.'),
          }
        : secure
          ? {
              id: 'https',
              status: 'ok',
              title: t('Connessione cifrata (HTTPS)'),
              detail: t('Password e sessioni viaggiano cifrate.'),
            }
          : {
              id: 'https',
              status: 'bad',
              title: t('Il pannello non usa HTTPS'),
              detail: t(
                'Password e sessioni viaggiano in chiaro: attiva HTTPS sull’hosting (Let’s Encrypt è gratuito) o metti il sito dietro Cloudflare.',
              ),
            },
    )
    // Without it, links in emails asked for from the sign-in page cannot be trusted, so none is sent.
    if (!siteOrigin() && !local)
      checks.push({
        id: 'site-url',
        status: 'warn',
        title: t('L’indirizzo del sito non è impostato'),
        detail: t(
          'Senza, “Password dimenticata?” non manda il link: la richiesta può dichiarare un indirizzo falso. Imposta {env} nell’ambiente del server, o site.url in materialize.config.ts.',
          { env: 'MATERIALIZE_SITE_URL' },
        ),
      })
    const forwarded = !!c.req.header('x-forwarded-for')
    const trust = ctx.config().server.trustProxy
    if (forwarded && !trust)
      checks.push({
        id: 'proxy',
        status: 'warn',
        title: t('Il sito è dietro un proxy, ma non lo sa'),
        detail: t(
          'Tutte le richieste sembrano arrivare dallo stesso indirizzo, quindi i limiti agli accessi per indirizzo non funzionano. Imposta server: {code} in materialize.config.ts.',
          { code: '{ trustProxy: true }' },
        ),
      })
    else if (trust && !forwarded && !local)
      checks.push({
        id: 'proxy',
        status: 'warn',
        title: t('trustProxy è acceso, ma non arriva nessun proxy'),
        detail: t(
          'Senza un proxy davanti, chiunque può dichiarare un indirizzo falso e aggirare i limiti agli accessi. Se il sito non è dietro un proxy, spegnilo in materialize.config.ts.',
        ),
      })
    const day = new Date(Date.now() - 24 * 60 * 60_000)
    const failed =
      (await activityLog.countSince('login.failed', day)) + (await activityLog.countSince('login.code_failed', day))
    const locked = (await activityLog.lockedKeys()).filter((k) => /^(ip|2fa|email|email-from):/.test(k))
    checks.push({
      id: 'failed',
      // Some failures are people mistyping; many, or a paused account, are someone trying.
      status: failed >= 20 || locked.length ? 'warn' : failed ? 'info' : 'ok',
      title: failed
        ? t.n(failed, 'Un accesso fallito nelle ultime 24 ore', '{n} accessi falliti nelle ultime 24 ore')
        : t('Nessun accesso fallito nelle ultime 24 ore'),
      detail: locked.length
        ? t('In pausa adesso: {list}. Le pause finiscono da sole.', {
            list: locked
              .map((k) =>
                k.startsWith('ip:')
                  ? t('indirizzo {ip}', { ip: k.slice(3) })
                  : k.startsWith('2fa:')
                    ? t('un codice di verifica')
                    : k.replace(/^email-from:\S+ |^email:/, ''),
              )
              .join(', '),
          })
        : t('Dopo 5 errori un’email va in pausa, dopo 20 un indirizzo: la pausa raddoppia a ogni nuovo errore.'),
    })
    if (!backups.available())
      checks.push({
        id: 'backups',
        status: 'info',
        title: t('Database ospitato da un fornitore'),
        detail: t(
          'I backup del database li fa il fornitore (Turso, libSQL): controlla che siano attivi nel suo pannello.',
        ),
      })
    else {
      const b = await backupSettings()
      const last = (await backups.list())[0]
      const age = last ? Date.now() - last.createdAt.getTime() : Number.POSITIVE_INFINITY
      const days = Math.round(age / 86_400_000)
      checks.push(
        !b.enabled
          ? {
              id: 'backups',
              status: 'warn',
              title: t('Backup automatici spenti'),
              detail: last
                ? t.n(
                    days,
                    'L’ultima copia è di un giorno fa. Riaccendili qui sotto.',
                    'L’ultima copia è di {n} giorni fa. Riaccendili qui sotto.',
                  )
                : t('Non c’è nessuna copia del database. Riaccendili qui sotto.'),
              action: 'backups',
            }
          : age > 2 * 86_400_000
            ? {
                id: 'backups',
                status: last ? 'warn' : 'info',
                title: last ? t('L’ultimo backup è vecchio') : t('Il primo backup arriva a breve'),
                detail: last
                  ? t(
                      'Il server fa una copia al giorno mentre è acceso: se resta spento a lungo, scaricane una a mano.',
                    )
                  : t('Il server fa una copia del database poco dopo l’avvio, poi una al giorno.'),
                action: 'backups',
              }
            : {
                id: 'backups',
                status: 'ok',
                title: t('Backup del database ogni giorno'),
                detail: t('Ultima copia {when}, immagini comprese; ne restano {keep}.', {
                  when: hoursAgo(age),
                  keep: b.keep,
                }),
              },
      )
    }
    {
      const o = await offsiteSettings()
      const status = await settings.get<OffsiteStatus>('offsite-status')
      checks.push(
        o.kind === 'off' || !o.key
          ? {
              id: 'offsite',
              status: 'warn',
              title: t('I backup restano sul server'),
              detail: t(
                'Se il server si rompe, si perdono anche le copie. Attiva la copia fuori dal server (S3 o WebDAV), oppure scarica ogni tanto l’archivio completo.',
              ),
              action: 'backups',
            }
          : status && !status.ok
            ? {
                id: 'offsite',
                status: 'bad',
                title: t('La copia fuori dal server non riesce'),
                detail: status.message ?? t('Controlla il collegamento.'),
                action: 'backups',
              }
            : {
                id: 'offsite',
                status: 'ok',
                title: t('Copia cifrata fuori dal server'),
                detail: status
                  ? t('Ultima copia {when}, su {where}.', {
                      when: hoursAgo(Date.now() - new Date(status.at).getTime()),
                      where: o.kind === 's3' ? 'S3' : 'WebDAV',
                    })
                  : t('La prima copia parte entro un’ora.'),
              },
      )
    }
    const tokens = await activityLog.tokens()
    const stale = tokens.filter((t) => Date.now() - (t.lastUsedAt ?? t.createdAt).getTime() > 90 * 24 * 60 * 60_000)
    if (tokens.length)
      checks.push({
        id: 'tokens',
        status: stale.length ? 'warn' : 'ok',
        title: t.n(tokens.length, 'Un token di accesso per i client AI', '{n} token di accesso per i client AI'),
        detail: stale.length
          ? t.n(
              stale.length,
              'Uno non è usato da più di 90 giorni: chi li ha creati può revocarli da Impostazioni → AI e MCP.',
              '{n} non sono usati da più di 90 giorni: chi li ha creati può revocarli da Impostazioni → AI e MCP.',
            )
          : t('Tutti usati di recente. Ognuno può revocare i propri da Impostazioni → AI e MCP.'),
      })
    return c.json({ checks })
  })

  // ---------- backups ----------

  const backupState = async () => ({
    ...(await backupSettings()),
    available: backups.available(),
    items: await backups.list(),
    media: await backups.mediaCopy(),
    restore: await restoreState(),
  })

  // ---------- restoring a whole archive from the panel ----------

  /** How large an uploaded archive may be: 10 GB, or MATERIALIZE_RESTORE_MAX (in MB). */
  const restoreMax = () => {
    const mb = Number(process.env.MATERIALIZE_RESTORE_MAX)
    return (Number.isFinite(mb) && mb > 0 ? mb : 10 * 1024) * 1024 * 1024
  }

  /**
   * Whether the panel can restore here, and how the last restore went. Before the first account
   * (`stranger`), a failure is told without its details: they are in the server's log.
   */
  const restoreState = async (stranger = false) => {
    const last = (await ctx.restore?.result().catch(() => null)) ?? null
    return {
      unavailable: ctx.restore
        ? ctx.restore.unavailable()
        : t('In sviluppo il ripristino si fa da terminale, con materialize restore.'),
      last: last && stranger && !last.ok ? { ok: false, at: last.at } : last,
    }
  }

  /** The restart that applies an archive: if it cannot start, the archive goes and the log says why. */
  const scheduleRestore = (file: string) =>
    setTimeout(() => {
      ctx.restore?.schedule(file).catch((error) => {
        console.error('Materialize: restore not started', error)
        void rm(file, { force: true })
      })
    }, 300)

  /**
   * The archive in the request body, saved to disk as it arrives and checked through to its end;
   * then `materialize start` takes it, restarts, and puts it in place before the database opens.
   */
  const takeArchive = async (c: Context) => {
    const why = ctx.restore?.unavailable() ?? (ctx.restore ? undefined : (await restoreState()).unavailable)
    if (why || !ctx.restore) throw new ApiError(409, 'restore_unavailable', why ?? '')
    const declared = Number(c.req.header('content-length'))
    if (declared > restoreMax()) throw new ApiError(413, 'file_too_large', t('L’archivio è troppo grande.'))
    const file = join(dirname(resolve(ctx.config().media.dir)), 'restore', `upload-${randomUUID()}.tar.gz`)
    try {
      await receiveArchive(c.req.raw.body, file, restoreMax())
      const summary = await checkArchive(file, {
        localDb: backups.available(),
        version: VERSION,
        max: restoreMax(),
      })
      return { file, summary }
    } catch (error) {
      await rm(file, { force: true })
      if (error instanceof ArchiveError)
        throw error.message === 'too large'
          ? new ApiError(413, 'file_too_large', t('L’archivio è troppo grande.'))
          : new ApiError(422, 'invalid_archive', error.message)
      throw error
    }
  }

  app.post('/api/backups/restore', requireUser, requireSession, requireAdmin, async (c) => {
    const { file, summary } = await takeArchive(c)
    await record(c, 'backup.restore', summary.site, { version: summary.version, media: summary.media })
    // The answer goes out first: the restart follows.
    scheduleRestore(file)
    return c.json({ ok: true, summary })
  })

  /** Before the first account: a site moved here from another installation, with the install code. */
  app.post('/api/setup/restore', async (c) => {
    if ((await auth.countUsers()) > 0) throw new ApiError(409, 'already_set_up', 'An administrator already exists')
    // In a header, not in the address: addresses end up in the logs of proxies.
    if (!setupTokenMatches(c.req.header('x-mz-setup-token')))
      throw new ApiError(
        403,
        'setup_token',
        t('Per installare serve il link stampato all’avvio del server (materialize start), con il suo codice'),
      )
    const { file, summary } = await takeArchive(c)
    // The upload may have taken minutes: someone may have installed the site meanwhile.
    if ((await auth.countUsers()) > 0) {
      await rm(file, { force: true })
      throw new ApiError(409, 'already_set_up', 'An administrator already exists')
    }
    scheduleRestore(file)
    return c.json({ ok: true, summary })
  })

  app.get('/api/backups', requireUser, requireSession, requireAdmin, async (c) => c.json(await backupState()))

  /**
   * A copy of the site holds everything: people's passwords (hashed), the messages, the keys of the
   * services. So the password is asked again, and what comes back opens one download, soon.
   */
  const downloads = new Map<string, { userId: string; until: number }>()
  app.post('/api/backups/ticket', requireUser, requireSession, requireAdmin, async (c) => {
    const input = await body(c, z.object({ password: z.string().min(1).max(MAX_PASSWORD) }))
    await checkPassword(c.get('user').id, input.password)
    const now = Date.now()
    for (const [k, v] of downloads) if (v.until < now) downloads.delete(k)
    const ticket = randomBytes(24).toString('base64url')
    downloads.set(ticket, { userId: c.get('user').id, until: now + 2 * 60_000 })
    return c.json({ ticket })
  })
  const requireTicket: MiddlewareHandler<Env> = async (c, next) => {
    // Only asking whether it is there: nothing is prepared, and the ticket stays good.
    if (c.req.method === 'HEAD') return c.body(null, 200)
    const ticket = c.req.query('ticket') ?? ''
    const held = downloads.get(ticket)
    if (!held || held.userId !== c.get('user').id || held.until < Date.now())
      throw new ApiError(403, 'password_required', t('Conferma la password per scaricare questo file'))
    downloads.delete(ticket)
    await next()
  }

  /**
   * Everything in one .tar.gz: a fresh copy of the database, the original media and the fonts,
   * written as it is downloaded. Works with a hosted database too, for the media.
   */
  app.get('/api/backups/archive', requireUser, requireSession, requireAdmin, requireTicket, async (c) => {
    const work = await mkdtemp(join(tmpdir(), 'materialize-archive-'))
    const entries: ArchiveEntry[] = []
    if (backups.available()) {
      const db = join(work, 'content.db')
      await ctx.database.client.execute({ sql: 'VACUUM INTO ?', args: [db] })
      entries.push({ name: 'content.db', path: db })
    }
    const mediaDir = resolve(ctx.config().media.dir)
    entries.push(...(await folderEntries(mediaDir, 'media')))
    entries.push(...(await folderEntries(join(dirname(mediaDir), 'fonts'), 'fonts')))
    entries.push(...(await folderEntries(uploadsDir, 'uploads')))
    const manifest = join(work, 'materialize.json')
    await writeFile(
      manifest,
      JSON.stringify(
        {
          site: ctx.config().site.name,
          version: VERSION,
          createdAt: new Date().toISOString(),
          database: backups.available(),
        },
        null,
        2,
      ),
    )
    entries.unshift({ name: 'materialize.json', path: manifest })
    const stream = tarGz(entries)
    stream.on('close', () => void rm(work, { recursive: true, force: true }))
    stream.on('error', (error) => {
      console.error('Materialize: archive not completed', error)
      void rm(work, { recursive: true, force: true })
    })
    await record(c, 'backup.archive', '', { files: entries.length })
    const d = new Date()
    const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    return c.body(Readable.toWeb(stream) as ReadableStream, 200, {
      'content-type': 'application/gzip',
      'content-disposition': `attachment; filename="materialize-${day}.tar.gz"`,
    })
  })

  app.put('/api/backups', requireUser, requireSession, requireAdmin, async (c) => {
    const input = await body(c, z.object({ enabled: z.boolean(), keep: z.number().int().min(1).max(365) }))
    await settings.set('backups', input, c.get('user').id)
    await record(c, 'settings.backups', '', input)
    return c.json(await backupState())
  })

  /** What the panel may see: no passwords, no secret key, no recovery key. */
  const offsiteState = async () => {
    const s = await offsiteSettings()
    return {
      kind: s.kind,
      keep: s.keep,
      hasKey: !!s.key,
      s3: s.s3 ? { ...s.s3, secretAccessKey: '', hasSecret: !!s.s3.secretAccessKey } : undefined,
      webdav: s.webdav ? { ...s.webdav, password: '', hasSecret: !!s.webdav.password } : undefined,
      status: (await settings.get<OffsiteStatus>('offsite-status')) ?? null,
      running: offsiteRunning,
    }
  }
  const s3Input = z.object({
    endpoint: z.url({ protocol: /^https?$/ }).max(300),
    region: z.string().trim().max(60),
    bucket: z.string().trim().min(1).max(200),
    prefix: z.string().trim().max(200).optional(),
    accessKeyId: z.string().trim().min(1).max(200),
    // Empty: keep the saved one.
    secretAccessKey: z.string().max(500),
  })
  const webdavInput = z.object({
    url: z.url({ protocol: /^https?$/ }).max(500),
    user: z.string().trim().max(200),
    password: z.string().max(500),
  })
  const offsiteInput = z.object({
    kind: z.enum(['off', 's3', 'webdav']),
    keep: z.number().int().min(1).max(365),
    s3: s3Input.optional(),
    webdav: webdavInput.optional(),
  })
  /**
   * The settings as sent, with the saved secrets where the panel left them empty — only for the
   * same server: a secret is never sent to an address it was not given for (a stolen session
   * could otherwise point the saved key to its own server and read it there).
   */
  const withSecrets = (input: z.infer<typeof offsiteInput>, saved: OffsiteSettings): OffsiteSettings => {
    if (input.kind === 's3' && !input.s3) throw new ApiError(400, 'missing_s3', 'S3 settings are missing')
    if (input.kind === 'webdav' && !input.webdav)
      throw new ApiError(400, 'missing_webdav', 'WebDAV settings are missing')
    const sameS3 = !!input.s3 && sameServer(input.s3.endpoint, saved.s3?.endpoint)
    const sameDav = !!input.webdav && sameServer(input.webdav.url, saved.webdav?.url)
    return {
      kind: input.kind,
      keep: input.keep,
      key: saved.key,
      s3: input.s3
        ? {
            ...input.s3,
            secretAccessKey: input.s3.secretAccessKey || (sameS3 ? saved.s3?.secretAccessKey : '') || '',
          }
        : saved.s3,
      webdav: input.webdav
        ? { ...input.webdav, password: input.webdav.password || (sameDav ? saved.webdav?.password : '') || '' }
        : saved.webdav,
    }
  }

  app.get('/api/backups/offsite', requireUser, requireSession, requireAdmin, async (c) => c.json(await offsiteState()))

  /** Saves where the copy goes; the first time, makes the recovery key and returns it, once. */
  app.put('/api/backups/offsite', requireUser, requireSession, requireAdmin, async (c) => {
    const next = withSecrets(await body(c, offsiteInput), await offsiteSettings())
    let shown: string | undefined
    if (next.kind !== 'off' && !next.key) next.key = shown = newRecoveryKey()
    await settings.set('offsite', next, c.get('user').id)
    await record(c, 'settings.offsite', next.kind)
    return c.json({ ...(await offsiteState()), recoveryKey: shown })
  })

  app.post('/api/backups/offsite/test', requireUser, requireSession, requireAdmin, async (c) => {
    try {
      await testOffsite(withSecrets(await body(c, offsiteInput), await offsiteSettings()))
      return c.json({ ok: true })
    } catch (error) {
      if (error instanceof ApiError) throw error
      return c.json({ ok: false, message: (error as Error).message })
    }
  })

  /** "Esegui ora": a fresh copy of the database and whatever is missing, in the background. */
  app.post('/api/backups/offsite/run', requireUser, requireSession, requireAdmin, async (c) => {
    const s = await offsiteSettings()
    if (s.kind === 'off' || !s.key) throw new ApiError(409, 'offsite_off', 'The copy outside the server is off')
    if (offsiteRunning) throw new ApiError(409, 'offsite_running', 'A copy is already being made')
    void offsiteRun(true).catch((error) => console.error('Materialize: offsite copy not made', error))
    await record(c, 'backup.offsite_started')
    return c.json(await offsiteState(), 202)
  })

  /** The recovery key again, for an administrator who confirms their password. */
  app.post('/api/backups/offsite/key', requireUser, requireSession, requireAdmin, async (c) => {
    const input = await body(c, z.object({ password: z.string().min(1).max(500) }))
    await checkPassword(c.get('user').id, input.password)
    const s = await offsiteSettings()
    if (!s.key) throw new ApiError(404, 'no_key', 'There is no recovery key yet')
    await record(c, 'backup.key_shown')
    return c.json({ recoveryKey: s.key })
  })

  app.post('/api/backups', requireUser, requireSession, requireAdmin, async (c) => {
    if (!backups.available())
      throw new ApiError(409, 'backups_unavailable', 'The database is hosted: its provider keeps the backups')
    const made = await backups.create()
    await backups.prune((await backupSettings()).keep)
    await backups.mirrorMedia()
    await record(c, 'backup.created', made.name)
    return c.json({ backup: made }, 201)
  })

  app.get('/api/backups/:name', requireUser, requireSession, requireAdmin, requireTicket, async (c) => {
    const path = await backups.path(c.req.param('name'))
    if (!path) throw new ApiError(404, 'not_found', 'There is no such backup')
    await record(c, 'backup.downloaded', c.req.param('name'))
    return c.body(await readFile(path), 200, {
      'content-type': 'application/vnd.sqlite3',
      'content-disposition': `attachment; filename="${c.req.param('name')}"`,
    })
  })

  app.delete('/api/backups/:name', requireUser, requireSession, requireAdmin, async (c) => {
    if (!(await backups.remove(c.req.param('name')))) throw new ApiError(404, 'not_found', 'There is no such backup')
    await record(c, 'backup.deleted', c.req.param('name'))
    return c.json({ ok: true })
  })

  // ---------- updates ----------

  const updateState = async () => {
    const status: UpdateStatus = ctx.updates
      ? await ctx.updates.status()
      : {
          current: VERSION,
          latest: null,
          notes: [],
          checkedAt: null,
          unavailable: t('Questo server non è avviato da materialize start: aggiorna da terminale.'),
          previous: null,
          job: { state: 'idle' },
          last: null,
        }
    return { ...status, settings: await updateSettings() }
  }

  app.get('/api/updates', requireUser, requireSession, requireAdmin, async (c) => c.json(await updateState()))

  app.post('/api/updates/check', requireUser, requireSession, requireAdmin, async (c) => {
    await ctx.updates?.check()
    return c.json(await updateState())
  })

  app.post('/api/updates/install', requireUser, requireSession, requireAdmin, async (c) => {
    const input = await body(c, z.object({ version: z.string().regex(/^\d+\.\d+\.\d+$/) }))
    if (!ctx.updates)
      throw new ApiError(409, 'updates_unavailable', t('Gli aggiornamenti dal pannello non sono disponibili qui'))
    try {
      await ctx.updates.install(input.version, backupBeforeUpdate)
    } catch (error) {
      throw new ApiError(409, 'update_refused', (error as Error).message)
    }
    await record(c, 'update.install', input.version, { from: VERSION })
    return c.json(await updateState(), 202)
  })

  app.post('/api/updates/rollback', requireUser, requireSession, requireAdmin, async (c) => {
    if (!ctx.updates)
      throw new ApiError(409, 'updates_unavailable', t('Gli aggiornamenti dal pannello non sono disponibili qui'))
    try {
      await ctx.updates.rollback()
    } catch (error) {
      throw new ApiError(409, 'update_refused', (error as Error).message)
    }
    await record(c, 'update.rollback', (await ctx.updates.status()).previous ?? '', { from: VERSION })
    return c.json(await updateState(), 202)
  })

  app.put('/api/updates/settings', requireUser, requireSession, requireAdmin, async (c) => {
    const input = await body(c, z.object({ auto: z.boolean() }))
    await settings.set('updates', input, c.get('user').id)
    await record(c, 'settings.updates', input.auto ? 'auto' : 'manual')
    return c.json(await updateState())
  })

  app.put('/api/security', requireUser, requireSession, requireAdmin, async (c) => {
    const input = await body(c, z.object({ requireTwoFactor: z.boolean() }))
    if (input.requireTwoFactor && !secondStep(c.get('user')))
      throw new ApiError(409, 'two_factor_off', 'Turn on two-step verification for yourself first')
    await settings.set('security', input, c.get('user').id)
    await record(c, input.requireTwoFactor ? 'security.require_2fa' : 'security.optional_2fa')
    return c.json(input)
  })

  // ---------- personal access tokens (MCP clients, scripts) ----------

  app.get('/api/tokens', requireUser, requireSession, async (c) =>
    c.json({ tokens: await auth.listTokens(c.get('user').id) }),
  )

  app.post('/api/tokens', requireUser, requireSession, async (c) => {
    const input = await body(c, z.object({ name: z.string().trim().min(1).max(80) }))
    const created = await auth.createToken(c.get('user').id, input.name)
    await record(c, 'token.created', input.name)
    return c.json(created, 201)
  })

  app.delete('/api/tokens/:id', requireUser, requireSession, async (c) => {
    if (!(await auth.revokeToken(c.req.param('id'), c.get('user').id)))
      throw new ApiError(404, 'not_found', 'There is no such token')
    await record(c, 'token.revoked')
    return c.json({ ok: true })
  })

  app.patch('/api/auth/me', requireUser, async (c) => {
    const input = await body(
      c,
      z.object({
        name: z.string().trim().min(1).max(80).optional(),
        /** The panel's language; null: follow the browser. */
        locale: z.enum(['it', 'en']).nullable().optional(),
      }),
    )
    return c.json({ user: await auth.updateUser(c.get('user').id, input) })
  })

  /** A changed sign-in address: the old one is told, in case it was not its owner who changed it. */
  const emailChanged = async (before: string, after: string, by: string, locale: string | null) => {
    await withLang(langFor(locale), () =>
      mailNotice(before, t('Il tuo indirizzo email è cambiato'), [
        by === 'self'
          ? t('Hai cambiato l’indirizzo con cui entri nel pannello del sito: da {before} a {after}.', { before, after })
          : t('{by} ha cambiato l’indirizzo con cui entri nel pannello del sito: da {before} a {after}.', {
              by,
              before,
              after,
            }),
        t('Se non te lo aspettavi, rispondi a questa email o avvisa un amministratore del sito.'),
      ]),
    )
  }

  // Changing one's own email needs the password: a session left open is not enough.
  app.post('/api/auth/email', requireUser, requireSession, async (c) => {
    const input = await body(c, z.object({ email: emailField, password: z.string().min(1).max(MAX_PASSWORD) }))
    const user = c.get('user')
    await checkPassword(user.id, input.password)
    try {
      const updated = await auth.updateUser(user.id, { email: input.email })
      if (updated && updated.email !== user.email) {
        await emailChanged(user.email, updated.email, 'self', user.locale)
        await record(c, 'user.email', updated.email, { from: user.email })
      }
      return c.json({ user: updated })
    } catch (error) {
      if (error instanceof EmailTakenError) throw new ApiError(409, 'email_taken', error.message)
      throw error
    }
  })

  app.post('/api/auth/password', requireUser, requireSession, async (c) => {
    const input = await body(
      c,
      z.object({ current: z.string().min(1).max(MAX_PASSWORD), next: z.string().min(10).max(MAX_PASSWORD) }),
    )
    const user = c.get('user')
    await checkPassword(user.id, input.current, 'current')
    // Other devices are signed out; this one stays in. The tokens go too: whoever changes a password
    // because someone else knew it must not leave that person a way in.
    await auth.setPassword(user.id, await hashPassword(input.next), getCookie(c, SESSION_COOKIE))
    const tokensRevoked = await auth.revokeAllTokens(user.id)
    await record(c, 'user.password', user.email, tokensRevoked ? { tokensRevoked } : null)
    return c.json({ ok: true, tokensRevoked })
  })

  // ---------- people (admins only) ----------

  const loadUser = async (id: string) => {
    const user = await auth.getUser(id)
    if (!user) throw new ApiError(404, 'not_found', 'This person does not exist')
    return user
  }

  app.get('/api/users', requireUser, requireAdmin, async (c) =>
    c.json({ users: await auth.listUsers(), invites: await auth.pendingInvites() }),
  )

  app.post('/api/users/invites', requireUser, requireSession, requireAdmin, async (c) => {
    const input = await body(
      c,
      z.object({ email: emailField, name: z.string().trim().max(80).optional(), role: roleSchema }),
    )
    try {
      const { token, invite } = await auth.createInvite({
        kind: 'invite',
        ...input,
        createdBy: c.get('user').id,
        ttlMs: INVITE_TTL,
      })
      const link = linkPath(token)
      const mailed = await mailLink(
        publicOrigin(c),
        input.email,
        t('Il tuo invito'),
        [
          t('{name} ti ha invitato a lavorare sul sito con Materialize.', { name: c.get('user').name }),
          t('Apri questo link per scegliere la tua password ed entrare:'),
        ],
        link,
      )
      await record(c, 'user.invited', input.email, { role: input.role })
      return c.json({ invite, link, mailed }, 201)
    } catch (error) {
      if (error instanceof EmailTakenError) throw new ApiError(409, 'email_taken', error.message)
      throw error
    }
  })

  app.delete('/api/users/invites/:id', requireUser, requireSession, requireAdmin, async (c) => {
    if (!(await auth.revokeInvite(c.req.param('id')))) throw new ApiError(404, 'not_found', 'Invitation not found')
    await record(c, 'user.invite_revoked')
    return c.body(null, 204)
  })

  app.patch('/api/users/:id', requireUser, requireSession, requireAdmin, async (c) => {
    const target = await loadUser(c.req.param('id'))
    const input = await body(
      c,
      z.object({
        role: roleSchema.optional(),
        name: z.string().trim().min(1).max(80).optional(),
        email: emailField.optional(),
      }),
    )
    if (target.role === 'admin' && input.role === 'editor' && (await auth.countAdmins()) === 1) {
      throw new ApiError(409, 'last_admin', 'The site needs at least one administrator')
    }
    try {
      const updated = await auth.updateUser(target.id, input)
      if (updated && updated.email !== target.email) {
        await emailChanged(target.email, updated.email, c.get('user').name, target.locale)
        await record(c, 'user.email', updated.email, { from: target.email })
      }
      if (updated && updated.role !== target.role) await record(c, 'user.role', updated.email, { role: updated.role })
      return c.json({ user: updated })
    } catch (error) {
      if (error instanceof EmailTakenError) throw new ApiError(409, 'email_taken', error.message)
      throw error
    }
  })

  app.delete('/api/users/:id', requireUser, requireSession, requireAdmin, async (c) => {
    const target = await loadUser(c.req.param('id'))
    if (target.id === c.get('user').id) throw new ApiError(409, 'remove_self', 'You cannot remove yourself')
    if (target.role === 'admin' && (await auth.countAdmins()) === 1) {
      throw new ApiError(409, 'last_admin', 'The site needs at least one administrator')
    }
    await auth.deleteUser(target.id)
    await record(c, 'user.removed', target.email)
    return c.body(null, 204)
  })

  /** For someone who lost their phone and their recovery codes: they sign in with the password alone. */
  app.delete('/api/users/:id/two-factor', requireUser, requireSession, requireAdmin, async (c) => {
    const target = await loadUser(c.req.param('id'))
    await auth.disableTwoFactor(target.id)
    // A lost phone takes its passkey with it: they go too, and the password is the way back in.
    await auth.removePasskeys(target.id)
    await withLang(langFor(target.locale), () =>
      mailNotice(target.email, t('Verifica in due passaggi disattivata'), [
        t(
          '{name} ha disattivato la verifica in due passaggi e tolto le passkey del tuo account: per entrare nel pannello ora basta la password.',
          { name: c.get('user').name },
        ),
        t('Riattivala dal tuo profilo appena puoi. Se non te lo aspettavi, avvisa un amministratore.'),
      ]),
    )
    await record(c, 'twofactor.reset', target.email)
    return c.json({ user: await auth.getUser(target.id) })
  })

  app.post('/api/users/:id/reset', requireUser, requireSession, requireAdmin, async (c) => {
    const target = await loadUser(c.req.param('id'))
    const { token, invite } = await auth.createInvite({
      kind: 'reset',
      email: target.email,
      name: target.name,
      role: target.role,
      userId: target.id,
      createdBy: c.get('user').id,
      ttlMs: RESET_TTL,
    })
    const link = linkPath(token)
    const mailed = await withLang(langFor(target.locale), () =>
      mailLink(
        publicOrigin(c),
        target.email,
        t('Nuova password'),
        [t('È stata chiesta una nuova password per il tuo account. Il link vale 24 ore:')],
        link,
      ),
    )
    await record(c, 'user.reset_link', target.email)
    return c.json({ invite, link, mailed }, 201)
  })

  // ---------- one-time links (no session needed) ----------

  const loadInvite = async (token: string) => {
    const invite = await auth.findInvite(token)
    if (!invite) throw new ApiError(404, 'invalid_link', 'This link is not valid or has expired')
    return invite
  }

  app.get('/api/invites/:token', async (c) => {
    const { kind, email, name, role, expiresAt } = await loadInvite(c.req.param('token'))
    return c.json({ kind, email, name, role, expiresAt, site: ctx.config().site.name })
  })

  app.post('/api/invites/:token/accept', async (c) => {
    const token = c.req.param('token')
    const invite = await loadInvite(token)
    const input = await body(
      c,
      z.object({ name: z.string().trim().min(1).max(80).optional(), password: z.string().min(10).max(MAX_PASSWORD) }),
    )
    if (invite.kind === 'invite' && (await auth.emailTaken(invite.email)))
      throw new ApiError(409, 'email_taken', 'This email already has an account')
    const passwordHash = await hashPassword(input.password)
    // Used up before it does anything: opened twice at the same moment, it works once.
    if (!(await auth.consumeInvite(token)))
      throw new ApiError(404, 'invalid_link', 'This link is not valid or has expired')
    let user: User | null
    if (invite.kind === 'reset' && invite.userId) {
      // Signed out everywhere (setPassword) and its tokens revoked: a reset is how an account
      // someone else got into is won back, and what they made with it must stop working too.
      await auth.setPassword(invite.userId, passwordHash)
      await auth.revokeAllTokens(invite.userId)
      user = await auth.getUser(invite.userId)
    } else {
      user = await auth.createUser({
        email: invite.email,
        name: input.name || invite.name || invite.email.split('@')[0] || invite.email,
        role: invite.role,
        passwordHash,
      })
    }
    if (!user) throw new ApiError(404, 'not_found', 'This person does not exist')
    await record(c, invite.kind === 'reset' ? 'user.password_reset' : 'user.joined', user.email, null, user)
    // A new password is not a way around the second step.
    return signIn(c, user, invite.kind === 'reset' ? 200 : 201)
  })

  // ---------- schema ----------

  app.get('/api/schema', requireUser, async (c) => {
    const config = ctx.config()
    return c.json({
      site: { ...config.site, name: await siteName() },
      preview: ctx.preview === true,
      locales: config.locales,
      collections: config.collections.map(describeCollection),
    })
  })

  // ---------- management API ----------

  // The site's design theme: colors, fonts and roundness used by pages built on the canvas.
  app.get('/api/theme', requireUser, async (c) => c.json({ theme: normalizeTheme(await settings.get('theme')) }))

  app.put('/api/theme', requireUser, requireAdmin, async (c) => {
    const input = await body(c, z.object({ theme: z.record(z.string(), z.unknown()) }))
    const theme = normalizeTheme(input.theme)
    await settings.set('theme', theme, c.get('user').id)
    sitePublished()
    await record(c, 'settings.theme')
    return c.json({ theme })
  })

  // Sections shared by several pages (menu, footer): edited once, live everywhere.
  /** Where each global section appears: the titles of the pages that use it, draft or published. */
  const globalUsage = async (): Promise<Record<string, string[]>> => {
    const out: Record<string, string[]> = {}
    const { collections, locales } = ctx.config()
    for (const def of collections) {
      const pageFields = Object.entries(def.fields).filter(([, f]) => f.kind === 'page')
      if (!pageFields.length) continue
      for (const lang of locales.available) {
        const { items } = await content.list(def.name, { locale: lang, limit: 200 })
        for (const doc of await content.getMany(items.map((i) => i.id)))
          for (const [name] of pageFields)
            for (const data of [doc.data, doc.publishedData ?? {}]) {
              const nodes = data[name]
              if (!Array.isArray(nodes)) continue
              for (const n of nodes as PageNode[]) {
                if (!n.global) continue
                const titles = out[n.global] ?? []
                if (!titles.includes(doc.title)) out[n.global] = [...titles, doc.title]
              }
            }
      }
    }
    return out
  }

  /**
   * Global sections in a language: the main language's structure and design with that language's
   * words (saved apart, under "globals:<locale>").
   */
  const globalsIn = async (lang: string | undefined): Promise<Record<string, PageNode>> => {
    const main = (await settings.get<Record<string, PageNode>>('globals')) ?? {}
    if (!lang || lang === ctx.config().locales.default) return main
    const words = (await settings.get<Record<string, PageNode>>(`globals:${lang}`)) ?? {}
    return Object.fromEntries(
      Object.entries(main).map(([id, n]) => [id, words[id] ? (mergeTranslation([n], [words[id]])[0] as PageNode) : n]),
    )
  }

  app.get('/api/globals', requireUser, async (c) => {
    await languagesLoaded
    const lang = c.req.query('locale')
    return c.json({ globals: await globalsIn(lang ? locale(lang) : undefined), usage: await globalUsage() })
  })

  app.put('/api/globals', requireUser, async (c) => {
    const input = await body(
      c,
      z.object({ globals: z.record(z.string().max(100), pageElement), locale: z.string().optional() }),
    )
    await languagesLoaded
    const lang = input.locale ? locale(input.locale) : ctx.config().locales.default
    if (lang !== ctx.config().locales.default) {
      // Another language changes only the words: structure and design stay the main language's.
      const main = (await settings.get<Record<string, PageNode>>('globals')) ?? {}
      const words = Object.fromEntries(
        Object.entries(input.globals)
          .filter(([id]) => main[id])
          .map(([id, n]) => [id, n as unknown as PageNode]),
      )
      await settings.set(`globals:${lang}`, words, c.get('user').id)
      sitePublished()
      return c.json({ globals: await globalsIn(lang) })
    }
    const before = (await settings.get<Record<string, PageNode>>('globals')) ?? {}
    guardEmbeds(c, before, input.globals)
    const removed = Object.keys(before).filter((id) => !input.globals[id])
    if (removed.length) {
      const usage = await globalUsage()
      const inUse = removed.find((id) => usage[id]?.length)
      if (inUse)
        throw new ApiError(
          409,
          'global_in_use',
          t('La sezione è ancora in {pages}: toglila prima dalle pagine', {
            pages: usage[inUse]?.map((title) => `“${title}”`).join(', '),
          }),
        )
    }
    const ids = [...new Set([...Object.keys(before), ...Object.keys(input.globals)])].sort()
    await guardDesign(
      c.get('user'),
      ids.map((id) => before[id] ?? { id, type: 'frame' }),
      ids.map((id) => (input.globals[id] as PageNode | undefined) ?? { id, type: 'frame' }),
    )
    await settings.set('globals', input.globals, c.get('user').id)
    sitePublished()
    return c.json({ globals: input.globals })
  })

  // ---------- comments and presence ----------

  app.get('/api/documents/:id/comments', requireUser, async (c) =>
    c.json({ items: await comments.list(c.req.param('id')) }),
  )

  app.post('/api/documents/:id/comments', requireUser, async (c) => {
    const input = await body(
      c,
      z.object({ nodeId: z.string().max(200).nullable(), body: z.string().trim().min(1).max(4000) }),
    )
    const user = c.get('user')
    const comment = await comments.add({
      documentId: c.req.param('id'),
      nodeId: input.nodeId,
      authorId: user.id,
      authorName: user.name,
      body: input.body,
    })
    return c.json({ comment }, 201)
  })

  app.patch('/api/comments/:id', requireUser, async (c) => {
    const input = await body(c, z.object({ resolved: z.boolean() }))
    await comments.resolve(c.req.param('id'), input.resolved)
    return c.json({ ok: true })
  })

  app.delete('/api/comments/:id', requireUser, async (c) => {
    const comment = await comments.get(c.req.param('id'))
    if (!comment) throw new ApiError(404, 'not_found', 'Comment not found')
    const user = c.get('user')
    if (comment.authorId !== user.id && user.role !== 'admin')
      throw new ApiError(403, 'forbidden', 'Only the author or an admin can delete a comment')
    await comments.remove(comment.id)
    return c.body(null, 204)
  })

  /**
   * Turns: one person at a time edits a document. The panel holds the turn while the document is
   * open (a beat every few seconds, from one browser tab); others see who is editing and can take
   * it over. A turn nobody renews ends by itself.
   */
  type Turn = { userId: string; name: string; tab: string; since: number; at: number; takenBy?: string }
  const turns = new Map<string, Turn>()
  const TURN_TTL = 45_000
  const turnOf = (docId: string) => {
    const turn = turns.get(docId)
    if (turn && Date.now() - turn.at > TURN_TTL) {
      turns.delete(docId)
      return null
    }
    return turn ?? null
  }
  const turnJson = (turn: Turn | null, user: { id: string }, tab: string) => ({
    mine: !!turn && turn.userId === user.id && turn.tab === tab,
    holder: turn ? { name: turn.name, since: new Date(turn.since).toISOString(), self: turn.userId === user.id } : null,
  })

  /** Holds the turn (or asks for it); take: true takes it from whoever has it. */
  app.post('/api/documents/:id/turn', requireUser, async (c) => {
    const input = await body(c, z.object({ tab: z.string().min(8).max(64), take: z.boolean().optional() }))
    const user = c.get('user')
    const docId = c.req.param('id')
    const now = Date.now()
    for (const [k, t] of turns) if (now - t.at > TURN_TTL * 4) turns.delete(k)
    const turn = turnOf(docId)
    if (!turn || (turn.userId === user.id && turn.tab === input.tab) || input.take) {
      if (input.take && turn && turn.tab !== input.tab) {
        // The one who had it learns who took it, at their next beat.
        turns.set(`lost:${docId}:${turn.tab}`, { ...turn, takenBy: user.name, at: now })
        const doc = await content.get(docId)
        await record(c, 'document.turn_taken', doc?.title ?? '', { id: docId, from: turn.name })
      }
      const keep = turn && turn.userId === user.id && turn.tab === input.tab
      turns.set(docId, { userId: user.id, name: user.name, tab: input.tab, since: keep ? turn.since : now, at: now })
      return c.json(turnJson(turnOf(docId), user, input.tab))
    }
    const taken = turns.get(`lost:${docId}:${input.tab}`)
    if (taken) turns.delete(`lost:${docId}:${input.tab}`)
    return c.json({ ...turnJson(turn, user, input.tab), takenBy: taken?.takenBy ?? null })
  })

  /** Leaves the turn: the document closed. */
  app.delete('/api/documents/:id/turn', requireUser, async (c) => {
    const docId = c.req.param('id')
    const turn = turnOf(docId)
    if (turn && turn.userId === c.get('user').id && turn.tab === c.req.query('tab')) turns.delete(docId)
    return c.body(null, 204)
  })

  /**
   * Changes to a document from someone who is not on turn are refused: from another person, or
   * from another tab of the same person. The API and AI tools of the person on turn pass.
   */
  const guardTurn = (c: Context, docId: string) => {
    const turn = turnOf(docId)
    if (!turn) return
    const user = c.get('user') as User
    const tab = c.req.header('x-mz-tab')
    if (turn.userId !== user.id)
      throw new ApiError(
        409,
        'not_your_turn',
        t('{name} sta modificando questo documento: le tue modifiche non sono state salvate', { name: turn.name }),
      )
    if (tab && tab !== turn.tab)
      throw new ApiError(
        409,
        'not_your_turn',
        t('Questo documento è aperto in un’altra scheda: le modifiche di qui non sono state salvate'),
      )
  }

  app.post('/api/documents/:id/presence', requireUser, async (c) => {
    const input = await body(c, z.object({ selected: z.string().max(200).nullable() }))
    const user = c.get('user')
    const docId = c.req.param('id')
    const now = Date.now()
    const here = presence.get(docId) ?? new Map()
    here.set(user.id, { id: user.id, name: user.name, selected: input.selected, at: now })
    presence.set(docId, here)
    for (const [k, p] of here) if (now - p.at > 30_000) here.delete(k)
    return c.json({ others: [...here.values()].filter((p) => p.id !== user.id).map(({ at: _, ...p }) => p) })
  })

  // ---------- email and forms ----------

  /** Sends a one-time link by email when email is set up; false when it is not (the link is shown instead). */
  /** Sends a notice by email when email is set up; false when it is not. */
  const mailNotice = async (to: string, subject: string, lines: string[]) => {
    const mail = await settings.get<MailSettings>('mail')
    if (!isConfigured(mail)) return false
    try {
      await sendMail(mail, { to, subject, text: `${lines.join('\n\n')}\n` })
      return true
    } catch (error) {
      console.error('Materialize: email not sent', error)
      return false
    }
  }

  /** The site's own address (MATERIALIZE_SITE_URL, site.url), when it is set. */
  const siteOrigin = () => {
    const site = ctx.config().site.url
    try {
      if (site) return new URL(site).origin
    } catch {}
    return null
  }

  /**
   * The address links in emails point to: the site's own (MATERIALIZE_SITE_URL, site.url) when it
   * is known. The request's Host header is used only without it, as in local development: anyone
   * can send a request with a false Host, and a link to their server would carry the token there.
   */
  const publicOrigin = (c: Context) => siteOrigin() ?? new URL(c.req.url).origin

  /**
   * The address for links in emails asked for by someone not signed in (a forgotten password):
   * never the Host header, which they choose, except on this computer during development. Null
   * when the site's address is not set: then no link is sent (Impostazioni → Sicurezza says so).
   */
  const strangerOrigin = (c: Context) => {
    const url = new URL(c.req.url)
    return siteOrigin() ?? (isLocalHost(url.hostname) ? url.origin : null)
  }

  const mailLink = async (origin: string, to: string, subject: string, lines: string[], path: string) => {
    const mail = await settings.get<MailSettings>('mail')
    if (!isConfigured(mail)) return false
    try {
      const url = new URL(path, origin).toString()
      await sendMail(mail, { to, subject, text: `${lines.join('\n')}\n\n${url}\n` })
      return true
    } catch (error) {
      console.error('Materialize: email not sent', error)
      return false
    }
  }

  app.get('/api/mail', requireUser, requireSession, requireAdmin, async (c) =>
    c.json({ mail: publicMail(await settings.get<MailSettings>('mail')) }),
  )

  app.put('/api/mail', requireUser, requireSession, requireAdmin, async (c) => {
    const input = await body(
      c,
      z.object({
        mail: z.object({
          host: z.string().max(200),
          port: z.number().int().min(1).max(65535),
          security: z.enum(['tls', 'starttls', 'none']),
          user: z.string().max(200),
          // Empty: keep the saved password. null: remove it.
          pass: z.string().max(500).nullable().optional(),
          from: z.string().max(200),
          to: z.string().max(200),
          provider: z.string().max(40).optional(),
        }),
      }),
    )
    const before = await settings.get<MailSettings>('mail')
    // The saved password goes only to the server it was given for (see withSecrets).
    const sameHost = !!before && before.host.trim().toLowerCase() === input.mail.host.trim().toLowerCase()
    const pass = input.mail.pass === null ? '' : input.mail.pass || (sameHost ? before?.pass : '') || ''
    const mail: MailSettings = { ...input.mail, pass }
    await settings.set('mail', mail, c.get('user').id)
    await record(c, 'settings.mail')
    return c.json({ mail: publicMail(mail) })
  })

  app.post('/api/mail/test', requireUser, requireSession, requireAdmin, async (c) => {
    const mail = await settings.get<MailSettings>('mail')
    if (!isConfigured(mail)) throw new ApiError(400, 'mail_not_configured', 'Email is not set up')
    const to = mail.to || c.get('user').email
    try {
      await sendMail(mail, {
        to,
        subject: t('Prova di invio da Materialize'),
        text: t('Se leggi questo messaggio, l’invio delle email dal sito funziona.'),
      })
    } catch (error) {
      // What went wrong and what to do, in words: a blocked port, a wrong password, an unverified sender…
      return c.json({ ok: false, to, ...(await explainMailError(error, mail)) })
    }
    return c.json({ ok: true, to })
  })

  /** The sender's domain as mail servers see it: SPF, DKIM, DMARC. */
  app.post('/api/mail/domain', requireUser, requireSession, requireAdmin, async (c) => {
    const input = await body(c, z.object({ from: z.string().max(200), provider: z.string().max(40).optional() }))
    const domain = senderDomain(input.from)
    if (!domain) throw new ApiError(422, 'no_domain', 'Write the sender first, for example sito@example.com')
    return c.json({ domain, checks: await checkSenderDomain(domain, input.provider) })
  })

  // A form on the site: the message is kept, and sent by email when email is set up.
  // ---------- AI: settings, text actions and the editor's assistant ----------

  const aiSettings = async () => ({ ...EMPTY_AI, ...(await settings.get<AiSettings>('ai')) })

  /** The tokens of this month, added up request by request: what the provider will bill. */
  type MonthUsage = AiUsage & { month: string }
  const thisMonth = () => new Date().toISOString().slice(0, 7)
  const monthUsage = async (): Promise<MonthUsage> => {
    const saved = await settings.get<MonthUsage>('ai-usage')
    const month = thisMonth()
    return saved?.month === month ? saved : { month, requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  }
  // One write at a time: the steps of a turn and parallel requests all count.
  let usageWrites = Promise.resolve()
  const countUsage = (u: AiUsage) => {
    usageWrites = usageWrites
      .then(async () => {
        const total = await monthUsage()
        for (const k of ['requests', 'input', 'output', 'cacheRead', 'cacheWrite'] as const) total[k] += u[k]
        await settings.set('ai-usage', total)
      })
      .catch((error) => console.error(error))
  }

  const readyAi = async () => {
    const ai = await aiSettings()
    if (!isReady(ai)) throw new ApiError(400, 'ai_not_configured', t('L’AI non è configurata: Impostazioni → AI e MCP'))
    return { ...ai, onUsage: countUsage }
  }
  const aiFailed = (error: unknown): never => {
    if (error instanceof AiError) throw new ApiError(422, 'ai_failed', error.message)
    throw error
  }
  const allowAi = createLimiter(40, 60_000)

  app.get('/api/ai', requireUser, async (c) => {
    const ai = await aiSettings()
    return c.json(
      c.get('user').role === 'admin' ? { ai: publicAi(ai), usage: await monthUsage() } : { ai: { ready: isReady(ai) } },
    )
  })

  app.put('/api/ai', requireUser, requireSession, requireAdmin, async (c) => {
    const input = await body(
      c,
      z.object({
        ai: z.object({
          provider: z.enum(['anthropic', 'openai']),
          // Empty: keep the saved key. null: remove it.
          apiKey: z.string().max(500).nullable().optional(),
          baseUrl: z.union([z.url().max(500), z.literal('')]),
          model: z.string().trim().max(120),
          fastModel: z.string().trim().max(120).default(''),
        }),
      }),
    )
    const before = await aiSettings()
    // The saved key goes only to the service it was given for (see withSecrets).
    const sameService = before.provider === input.ai.provider && sameServer(before.baseUrl, input.ai.baseUrl)
    const apiKey = input.ai.apiKey === null ? '' : input.ai.apiKey?.trim() || (sameService ? before.apiKey : '')
    const ai: AiSettings = { ...input.ai, apiKey }
    await settings.set('ai', ai, c.get('user').id)
    await record(c, 'settings.ai', ai.provider)
    return c.json({ ai: publicAi(ai) })
  })

  app.post('/api/ai/test', requireUser, requireSession, requireAdmin, async (c) => {
    const ai = await readyAi()
    const probe = { system: 'Answer with one short word.', prompt: 'Say: ok' }
    // Both models: a wrong name for the quick actions shows up here, not at the first ✨.
    const reply = await complete(ai, probe).catch(aiFailed)
    await complete(ai, { ...probe, fast: true }).catch(aiFailed)
    return c.json({ ok: true, reply })
  })

  // ---------- brand voice ----------

  /** `style` when the AI changes a text someone wrote, `full` when it writes one (see voicePrompt). */
  const voiceText = async (use: 'full' | 'style' = 'full') => voicePrompt(await settings.get<BrandVoice>('voice'), use)
  const voiceSchema = z.object({
    about: z.string().trim().max(1000).optional(),
    tones: z.array(z.enum(VOICE_TONES)).max(3).optional(),
    address: z.enum(['tu', 'voi', 'lei']).nullable().optional(),
    prefer: z.string().trim().max(1000).optional(),
    avoid: z.string().trim().max(1000).optional(),
    rules: z.string().trim().max(1500).optional(),
    example: z.string().trim().max(3000).optional(),
  })

  app.get('/api/voice', requireUser, async (c) => c.json({ voice: (await settings.get<BrandVoice>('voice')) ?? {} }))

  app.put('/api/voice', requireUser, requireAdmin, async (c) => {
    const input = await body(c, z.object({ voice: voiceSchema }))
    await settings.set('voice', input.voice, c.get('user').id)
    await record(c, 'settings.voice')
    return c.json({ voice: input.voice })
  })

  /**
   * A brand voice read from the texts already on the site, to start from: nothing is saved, the
   * panel puts it in the form to check.
   */
  app.post('/api/voice/suggest', requireUser, requireAdmin, async (c) => {
    if (!allowAi(c.get('user').id))
      throw new ApiError(429, 'too_many_requests', t('Troppe richieste: aspetta un minuto'))
    const ai = await readyAi()
    const config = ctx.config()
    const texts: string[] = []
    let size = 0
    for (const def of config.collections) {
      for (const doc of await content.published(def.name, config.locales.default)) {
        for (const slot of documentSlots(def.fields, doc.publishedData ?? {})) {
          const t = slot.text.replace(/<[^>]+>/g, '').trim()
          if (t.length < 20 || size > 14_000) continue
          texts.push(t)
          size += t.length
        }
      }
    }
    if (size < 300)
      throw new ApiError(400, 'too_little_text', t('Il sito ha ancora pochi testi pubblicati: scrivi la voce a mano'))
    const reply = await complete(ai, {
      system:
        'You describe the voice of a brand from the texts of its website, for a style guide the brand will reuse. Reply with JSON only, no code fences.',
      prompt: `Read these texts of the website "${config.site.name}" and describe how it speaks, writing in the language of the texts.
Reply with this JSON object:
{"about": "who the brand is and who it writes for, one or two sentences",
 "tones": [up to three of ${JSON.stringify(VOICE_TONES)}],
 "address": "tu" | "voi" | "lei" | null (how readers are addressed),
 "prefer": "words and phrases typical of these texts, comma separated",
 "avoid": "words that would sound wrong for this brand, comma separated",
 "rules": "two or three rules of style seen in the texts, as short sentences",
 "example": "a short paragraph of new text in this voice, about the brand"}

<texts>
${texts.join('\n---\n')}
</texts>`,
    }).catch(aiFailed)
    let raw: Record<string, unknown> | null = null
    try {
      raw = JSON.parse(reply.replace(/^\s*```(?:json)?|```\s*$/g, '').trim()) as Record<string, unknown>
    } catch {}
    const parsed = voiceSchema.safeParse(
      raw && {
        ...raw,
        tones: Array.isArray(raw.tones)
          ? raw.tones.filter((t) => (VOICE_TONES as readonly unknown[]).includes(t)).slice(0, 3)
          : [],
        address: ['tu', 'voi', 'lei'].includes(raw.address as string) ? raw.address : null,
      },
    )
    if (!parsed.success) throw new ApiError(422, 'ai_failed', t('L’AI non ha risposto come doveva: riprova'))
    return c.json({ voice: parsed.data, texts: texts.length })
  })

  // ---------- AI review before publishing ----------

  const REVIEW_KINDS = ['spelling', 'grammar', 'voice', 'consistency', 'link', 'clarity'] as const

  /** The site's pages by address, with their titles: what a link on the page points to. */
  const pageTitles = async () => {
    const out = new Map<string, string>()
    const config = ctx.config()
    for (const def of config.collections) {
      if (!def.url) continue
      for (const doc of await content.published(def.name)) {
        const url = publicUrl(def, doc.locale, doc.publishedData ?? {})
        if (url && out.size < 200) out.set(url, doc.title)
      }
    }
    return out
  }

  /**
   * The AI reads the draft as it is now (saved or not) and lists what to fix before publishing:
   * typos, grammar, sentences out of the brand voice, facts that contradict each other, links whose
   * words promise something else than where they go, unclear sentences. Each with the exact words
   * and a replacement. Nothing is changed.
   */
  app.post('/api/documents/:id/review', requireUser, async (c) => {
    const existing = await loadDocument(c.req.param('id'))
    const input = await body(c, z.object({ data: z.record(z.string(), z.unknown()).optional() }))
    if (!allowAi(c.get('user').id))
      throw new ApiError(429, 'too_many_requests', t('Troppe richieste: aspetta un minuto'))
    const ai = await readyAi()
    const def = collection(existing.collection)
    const slots = documentSlots(def.fields, structuredClone(input.data ?? existing.data))
    if (!slots.length) throw new ApiError(400, 'empty_text', t('Non c’è testo da rivedere'))
    const titles = await pageTitles()
    const linkTo = (href: string) => {
      const path = href.split('#')[0] || href
      const title = titles.get(path.replace(/\/+$/, '') || '/')
      return title ? `${href} (page "${title}")` : href
    }
    let size = 0
    const listed = slots.flatMap((s, i) => {
      if (size > 30_000) return []
      size += s.text.length
      const links = s.links?.length ? `\n  links: ${s.links.map((l, n) => `${n + 1} → ${linkTo(l)}`).join('; ')}` : ''
      return [`[${i}] ${s.text}${links}`]
    })
    const voice = await voiceText('full')
    const reply = await complete(ai, {
      system: `${voice ? `${voice}\n\n` : ''}You review a web page before it is published, as a careful editor. Reply with JSON only, no code fences.`,
      prompt: `These are the texts of the page "${existing.title}", numbered. Tags like <b>, <i> and <a1>…</a1> mark formatting and links; "links" says where each numbered link goes.

Find what really needs fixing before publishing, and nothing else:
- spelling: typos and misspelled words
- grammar: grammar, agreement, punctuation
- voice: sentences clearly out of the brand voice above (skip if there is none)
- consistency: facts on the page that contradict each other (prices, dates, names, numbers)
- link: link words that promise something different from the page they go to
- clarity: a sentence a reader would not understand

Reply with {"issues": [{"slot": number, "kind": one of ${JSON.stringify(REVIEW_KINDS)}, "find": "the exact words to change, copied from that text with its tags", "replace": "the corrected words, or \\"\\" when only a person can fix it", "note": "why, in one short sentence, in the language of the page"}]}.
At most 25 issues, the most important first. An empty list is a fine answer when the page is good. Do not report style preferences, the length of texts, or things that are fine.

<texts>
${listed.join('\n')}
</texts>`,
    }).catch(aiFailed)
    let raw: unknown
    try {
      raw = JSON.parse(reply.replace(/^\s*```(?:json)?|```\s*$/g, '').trim())
    } catch {
      throw new ApiError(422, 'ai_failed', t('L’AI non ha risposto come doveva: riprova'))
    }
    const issue = z.object({
      slot: z.number().int().min(0),
      kind: z.enum(REVIEW_KINDS),
      find: z.string().min(1).max(2000),
      replace: z.string().max(4000),
      note: z.string().max(500),
    })
    const items = Array.isArray((raw as { issues?: unknown })?.issues) ? (raw as { issues: unknown[] }).issues : []
    const issues = items.flatMap((it) => {
      const parsed = issue.safeParse(it)
      if (!parsed.success) return []
      const slot = slots[parsed.data.slot]
      // Only what is really in the text: a quote the model made up cannot be applied.
      if (!slot?.text.includes(parsed.data.find)) return []
      return [{ ...parsed.data, node: slot.node ?? null, context: slot.text.replace(/<[^>]+>/g, '').slice(0, 160) }]
    })
    await record(c, 'document.reviewed', existing.title, {
      collection: existing.collection,
      id: existing.id,
      issues: issues.length,
    })
    return c.json({ issues: issues.slice(0, 25) })
  })

  /**
   * Applies one suggestion of the review to the draft as the editor holds it, and gives it back:
   * the editor takes it as one change, which ⌘Z undoes. Nothing is saved here.
   */
  app.post('/api/documents/:id/review/apply', requireUser, async (c) => {
    const existing = await loadDocument(c.req.param('id'))
    const input = await body(
      c,
      z.object({
        data: z.record(z.string(), z.unknown()),
        slot: z.number().int().min(0),
        find: z.string().min(1).max(2000),
        replace: z.string().max(4000),
      }),
    )
    const data = structuredClone(input.data)
    const slots = documentSlots(collection(existing.collection).fields, data)
    // The same text, or the first one that still has those words (the page may have changed since).
    const slot = slots[input.slot]?.text.includes(input.find)
      ? slots[input.slot]
      : slots.find((s) => s.text.includes(input.find))
    if (!slot) throw new ApiError(409, 'changed', t('Quel testo è cambiato: rifai la revisione'))
    slot.set(slot.text.replace(input.find, input.replace))
    return c.json({ data })
  })

  const TEXT_ACTIONS: Record<string, string> = {
    rewrite: 'Rewrite it so it reads better: same meaning, similar length.',
    shorten: 'Make it shorter, keeping what matters most.',
    expand: 'Make it longer and richer, without inventing facts.',
    fix: 'Fix spelling, grammar and punctuation only; change nothing else.',
    formal: 'Make the tone more formal and professional.',
    friendly: 'Make the tone warmer and more conversational.',
    seo_title: 'Write a page title for search engines, at most 60 characters, from this page content.',
    seo_description:
      'Write a meta description for search engines, 120 to 160 characters, from this page content: what the page offers, with a reason to click.',
  }

  app.post('/api/ai/text', requireUser, async (c) => {
    const input = await body(
      c,
      z.object({
        action: z.enum(['translate', 'custom', 'alt', ...Object.keys(TEXT_ACTIONS)]),
        text: z.string().max(40_000).default(''),
        /** translate: the language to translate into. custom: what to do. */
        instruction: z.string().trim().max(500).optional(),
        /** alt: the picture (an address in the media library). */
        src: z.string().max(1000).optional(),
        /** The site's language, for texts written from scratch. */
        locale: z.string().max(20).optional(),
        /** rich: the text is rich text as lines of markup (richTextMarkup), and so is the reply. */
        format: z.enum(['plain', 'rich']).default('plain'),
        /** The most characters the field takes. */
        max: z.number().int().positive().max(100_000).optional(),
      }),
    )
    if (!allowAi(c.get('user').id))
      throw new ApiError(429, 'too_many_requests', t('Troppe richieste: aspetta un minuto'))
    const ai = await readyAi()
    // Writing from scratch takes the whole voice; changing a text, only its style.
    const voice = await voiceText(['seo_title', 'seo_description', 'custom'].includes(input.action) ? 'full' : 'style')
    const lang = input.locale ?? ctx.config().locales.default
    const system = `You edit texts for a website. Reply with the resulting text only: no quotes, no preamble, no notes. Keep the language of the text${
      input.action === 'translate' ? ' unless asked to translate' : ''
    }; when writing from scratch, write in the language with code "${lang}". Keep line breaks where they make sense; never add Markdown.${
      // Spelling fixes and alternative texts describe: they do not speak with the brand's voice.
      input.action === 'fix' || input.action === 'alt' || !voice ? '' : `\n\n${voice}`
    }`
    if (input.action === 'alt') {
      const key = /^\/media\/([^/?#@]+)/.exec(input.src ?? '')?.[1]
      const file = key ? await files.open(decodeURIComponent(key), { width: 1024, format: 'jpg' }) : null
      if (!file) throw new ApiError(400, 'no_image', t('Scegli prima un’immagine della libreria'))
      const data = (await readFile(file.path)).toString('base64')
      // The text already there may credit the photographer or the source: that part stays.
      const current = input.text.trim()
        ? `\n\nThe current alternative text is:\n<text>\n${input.text}\n</text>\nWrite in its language. If it credits a photographer, an author or a source (such as "photo by … on Unsplash"), keep that credit at the end, in the same form.`
        : ''
      const text = await complete(ai, {
        system,
        fast: true,
        prompt: `Write the alternative text (alt) for this image on a website, in the language with code "${lang}"${current ? ' unless said otherwise below' : ''}: one sentence, at most 125 characters (besides any credit), describing what matters for someone who cannot see it. No "image of".${current}`,
        image: { data, mime: 'image/jpeg' },
      }).catch(aiFailed)
      return c.json({ text })
    }
    if (!input.text.trim()) throw new ApiError(400, 'empty_text', t('Non c’è testo su cui lavorare'))
    const task =
      input.action === 'translate'
        ? `Translate it into ${input.instruction || 'English'}, naturally, as a native writer would.`
        : input.action === 'custom'
          ? (input.instruction ?? 'Improve it.')
          : TEXT_ACTIONS[input.action]
    const rich =
      input.format === 'rich'
        ? '\n\nThe text is markup, one block per line: <p>, <h2>, <h3>, <h4>, <blockquote>, <li>, with <b>, <i> and numbered links (<a1>…</a1>) inside, and <img1>, <img2>… for images. Reply in the same markup: you may change, merge, split or add blocks; keep each link around the matching words and every image line.'
        : ''
    // Shorter and longer by how much: as words, small models barely touch a short text or
    // multiply it. A length in characters (the words alone, without markup) they follow.
    const length = input.text.replace(/<[^>]+>/g, '').length
    let max = input.max
    let target = ''
    if (input.action === 'shorten') {
      target = `\n\nThe text has ${length} characters: aim for about ${Math.round(length * 0.65)}.`
      max = Math.min(max ?? Number.POSITIVE_INFINITY, Math.round(length * 0.8))
    } else if (input.action === 'expand')
      target = `\n\nThe text has ${length} characters: aim for about ${Math.round(length * 1.5)}, never more than ${length * 2}.`
    const limit = max ? `\n\nThe result must be at most ${max} characters, spaces included.` : ''
    let text = await complete(ai, {
      system,
      fast: true,
      prompt: `${task}${target}${limit}${rich}\n\n<text>\n${input.text}\n</text>`,
    }).catch(aiFailed)
    // Models count characters loosely: another pass when the result is too long, then one on the
    // main model when the quick one still does not get there (a small model may return the text as is).
    for (const fast of [true, false]) {
      if (!max || input.format !== 'plain' || text.length <= max) break
      text = await complete(ai, {
        system,
        fast,
        prompt: `Shorten this text to at most ${max} characters, spaces included (it has ${text.length}), keeping its meaning and tone.\n\n<text>\n${text}\n</text>`,
      }).catch(aiFailed)
    }
    return c.json({ text })
  })

  /** Conversations with the assistant, per person and chat, kept for two hours in memory. */
  const chats = new Map<string, { conv: Conversation; at: number; voice?: string }>()

  app.post('/api/ai/chat', requireUser, async (c) => {
    const input = await body(
      c,
      z.object({
        chatId: z.string().max(64).optional(),
        message: z.string().trim().min(1).max(8000),
        /** The page as the editor holds it (shared sections and components expanded). */
        nodes: z.array(z.record(z.string(), z.unknown())).max(400),
        page: z.object({
          title: z.string().max(300),
          collection: z.string().max(100),
          url: z.string().max(500).nullish(),
        }),
        selected: z.array(z.string().max(100)).max(50).optional(),
        /** Reference pictures (a screenshot, a mockup, a sketch), already made smaller by the panel. */
        images: z
          .array(
            z.object({
              mime: z.enum(['image/png', 'image/jpeg', 'image/webp']),
              data: z.base64().max(4_000_000),
            }),
          )
          .max(4)
          .default([]),
      }),
    )
    const user = c.get('user')
    if (!allowAi(user.id)) throw new ApiError(429, 'too_many_requests', t('Troppe richieste: aspetta un minuto'))
    const ai = await readyAi()
    const now = Date.now()
    for (const [k, v] of chats) if (now - v.at > 2 * 60 * 60 * 1000) chats.delete(k)
    const chatId = input.chatId ?? crypto.randomUUID()
    const key = `${user.id}:${chatId}`
    const entry = chats.get(key)
    const same = !!entry && entry.conv.provider === ai.provider
    const conv = same && entry ? entry.conv : { provider: ai.provider, messages: [] }
    // Fixed when the conversation starts (its instructions may not change): a voice changed
    // meanwhile applies to the next conversation.
    const voice = same && entry?.voice !== undefined ? entry.voice : await voiceText()
    chats.set(key, { conv, at: now, voice })

    const before = input.nodes as unknown as PageNode[]
    const page = { nodes: before }
    const tools = assistantTools(apiCaller(app.fetch, credentialsOf(c)), page, ctx.config().site.name, (nodes) => {
      if (!sameEmbeds(before, nodes)) throw new ToolError(embedByHand())
    })
    const limited = await contentOnly(user)
    // The instructions stay the same for the whole conversation: the model's earlier reasoning is
    // tied to them (a change is refused) and they are read from the prompt cache. What changes
    // from turn to turn, the page and what is selected, goes with each message instead.
    const system = `${voice ? `${voice}\n\n` : ''}You are the assistant inside Materialize, the visual editor of the website "${ctx.config().site.name}". The person (${user.name}) is editing a page; each of their messages starts with a <context> note on the page and on what is selected on the canvas.
Use the tools to look at the page (get_page, get_node) and change it (edit_page). Your changes go into the editor, where the person sees them at once and can undo them; they are not published.
Read the page before changing it. Make the changes asked, consistent with the design already there (theme colors and text styles, spacing, the look of nearby sections); prefer the section library for new sections. Keep ids of existing nodes.
${limited ? 'This person may change only contents (texts, links, images, alt texts), not the layout or the design: do not add, remove or move nodes, and do not change styles.\n' : ''}Pictures the person attaches are references (a site they like, a mockup, a sketch): take their layout, hierarchy and mood, and build it with this site's sections, theme and texts; never copy their brand, logos or texts, and do not put the pictures on the page.
When done, say in one or two short sentences what you changed. Reply in the person's language. If something cannot be done with the tools, say so.`
    const context = `<context>Page "${input.page.title}" (collection ${input.page.collection}${input.page.url ? `, address ${input.page.url}` : ''}). ${
      input.selected?.length
        ? `Selected on the canvas: ${input.selected.join(', ')} (what "this" refers to).`
        : 'Nothing selected on the canvas.'
    }</context>`

    return streamSSE(c, async (stream) => {
      const send = (data: unknown) => stream.writeSSE({ data: JSON.stringify(data) })
      try {
        const reply = await runTurn(ai, conv, {
          system,
          text: `${context}\n\n${input.message}`,
          images: input.images,
          tools,
          onEvent: (e) => void send(e),
        })
        chats.set(key, { conv, at: Date.now(), voice })
        if (page.nodes !== before) {
          if (limited && !sameDesign(before, page.nodes))
            await send({
              type: 'error',
              message: t('Puoi cambiare solo i contenuti: le modifiche al layout non sono state applicate.'),
            })
          else await send({ type: 'page', nodes: page.nodes })
        }
        await send({ type: 'text', text: reply })
        await send({ type: 'done', chatId })
      } catch (error) {
        if (!(error instanceof AiError)) console.error(error)
        // A failed turn leaves the conversation as it was before it.
        chats.delete(key)
        await send({ type: 'error', message: error instanceof Error ? error.message : t('Errore') })
        await send({ type: 'done', chatId })
      }
    })
  })

  // A first version of the site from a few lines about the business: new drafts only, theme and
  // voice proposed. Admins, since the proposal touches the design of the whole site.
  /** Runs of the site builder, per person, kept two hours: the person may answer the AI and go on. */
  const briefRuns = new Map<
    string,
    { conv: Conversation; system: string; result: BriefResult; askVoice: boolean; theme: boolean; at: number }
  >()

  app.post('/api/ai/site', requireUser, requireSession, requireAdmin, async (c) => {
    const input = await body(
      c,
      z
        .object({
          brief: z.string().trim().min(20, t('Scrivi qualche riga in più sull’attività')).max(6000).optional(),
          /** A reply in a run already started, with its id. */
          runId: z.string().max(64).optional(),
          message: z.string().trim().min(1).max(4000).optional(),
          theme: z.boolean().default(true),
          images: z
            .array(
              z.object({
                mime: z.enum(['image/png', 'image/jpeg', 'image/webp']),
                data: z.base64().max(4_000_000),
              }),
            )
            .max(2)
            .default([]),
        })
        .refine((v) => (v.runId ? !!v.message : !!v.brief), { message: t('Scrivi il brief') }),
    )
    const user = c.get('user')
    if (!allowAi(user.id)) throw new ApiError(429, 'too_many_requests', t('Troppe richieste: aspetta un minuto'))
    const ai = await readyAi()
    const now = Date.now()
    for (const [k, v] of briefRuns) if (now - v.at > 2 * 60 * 60 * 1000) briefRuns.delete(k)
    const runId = input.runId ?? crypto.randomUUID()
    const key = `${user.id}:${runId}`
    let run = input.runId ? briefRuns.get(key) : undefined
    if (input.runId && (!run || run.conv.provider !== ai.provider))
      throw new ApiError(409, 'run_expired', t('Questa conversazione non c’è più: parti da un nuovo brief'))

    if (!run) {
      const config = ctx.config()
      const pageCollections = config.collections.filter(
        (d) => !d.singleton && Object.values(d.fields).some((f) => f.kind === 'page'),
      )
      if (!pageCollections.length)
        throw new ApiError(400, 'no_pages', t('Il sito non ha una raccolta di pagine costruite sulla tela'))
      const locale = config.locales.default
      const existing: string[] = []
      for (const d of config.collections.filter((x) => !x.singleton)) {
        const { items } = await content.list(d.name, { locale, limit: 100 })
        for (const i of items) existing.push(`${d.name}: "${i.title}"${i.slug ? ` (slug ${i.slug})` : ''}`)
      }
      // Fixed for the whole run, like the assistant's: the model's reasoning is tied to them.
      const voice = await voiceText()
      const askVoice = !voice
      run = {
        conv: { provider: ai.provider, messages: [] },
        system: briefSystem({
          site: config.site.name,
          language: languageName(locale),
          collections: pageCollections.map((d) => `${d.name} (${d.label ?? d.name})`).join(', '),
          existing: existing.length ? existing.join('; ') : 'none: the site is empty',
          voice,
          askVoice,
          theme: input.theme,
        }),
        result: { created: [], theme: null, voice: null },
        askVoice,
        theme: input.theme,
        at: now,
      }
    }
    const current = run
    current.at = now
    briefRuns.set(key, current)

    return streamSSE(c, async (stream) => {
      const send = (data: unknown) => stream.writeSSE({ data: JSON.stringify(data) })
      const stop = new AbortController()
      stream.onAbort(() => stop.abort())
      const { tools, result } = briefTools(apiCaller(app.fetch, credentialsOf(c)), {
        askVoice: current.askVoice,
        result: current.result,
        onCreated: (doc) => void send({ type: 'created', doc }),
      })
      const before = result.created.length
      try {
        const reply = await runTurn(ai, current.conv, {
          system: current.system,
          text: input.runId ? (input.message ?? '') : `<brief>\n${input.brief}\n</brief>`,
          images: input.images,
          tools: current.theme ? tools : tools.filter((t) => t.name !== 'propose_theme'),
          onEvent: (e) => void send(e),
          maxSteps: 80,
          signal: stop.signal,
        })
        if (result.created.length > before)
          await record(c, 'site.generated', '', { pages: result.created.length - before })
        await send({ type: 'result', ...result })
        await send({ type: 'text', text: reply })
        await send({ type: 'done', runId })
      } catch (error) {
        if (!(error instanceof AiError)) console.error(error)
        // What was made before the failure stays, as drafts: the panel lists it. The run ends.
        briefRuns.delete(key)
        await send({ type: 'result', ...result })
        await send({ type: 'error', message: error instanceof Error ? error.message : t('Errore') })
        await send({ type: 'done' })
      }
    })
  })

  /** Requests from the dashboard, per person, kept two hours so the person can answer and go on. */
  const studioRuns = new Map<string, { conv: Conversation; system: string; at: number }>()

  app.post('/api/ai/studio', requireUser, async (c) => {
    const input = await body(
      c,
      z.object({
        runId: z.string().max(64).optional(),
        message: z.string().trim().min(1).max(6000),
        images: z
          .array(
            z.object({
              mime: z.enum(['image/png', 'image/jpeg', 'image/webp']),
              data: z.base64().max(4_000_000),
            }),
          )
          .max(4)
          .default([]),
      }),
    )
    const user = c.get('user')
    if (!allowAi(user.id)) throw new ApiError(429, 'too_many_requests', t('Troppe richieste: aspetta un minuto'))
    const ai = await readyAi()
    const now = Date.now()
    for (const [k, v] of studioRuns) if (now - v.at > 2 * 60 * 60 * 1000) studioRuns.delete(k)
    const runId = input.runId ?? crypto.randomUUID()
    const key = `${user.id}:${runId}`
    const found = input.runId ? studioRuns.get(key) : undefined
    const run =
      found && found.conv.provider === ai.provider
        ? found
        : {
            conv: { provider: ai.provider, messages: [] } as Conversation,
            // Fixed for the whole conversation: the model's reasoning is tied to it.
            system: studioSystem({
              site: ctx.config().site.name,
              user: user.name,
              voice: await voiceText(),
              limited: await contentOnly(user),
            }),
            at: now,
          }
    run.at = now
    studioRuns.set(key, run)
    const credentials = credentialsOf(c)

    return streamSSE(c, async (stream) => {
      const send = (data: unknown) => stream.writeSSE({ data: JSON.stringify(data) })
      const stop = new AbortController()
      stream.onAbort(() => stop.abort())
      const seen = new Set<string>()
      const tools = studioTools(apiCaller(app.fetch, credentials), (doc) => {
        if (seen.has(doc.id)) return
        seen.add(doc.id)
        void send({ type: 'touched', doc })
      })
      try {
        const reply = await runTurn(ai, run.conv, {
          system: run.system,
          text: input.message,
          images: input.images,
          tools,
          onEvent: (e) => void send(e),
          maxSteps: 40,
          signal: stop.signal,
        })
        if (seen.size) await record(c, 'site.ai_request', '', { documents: seen.size })
        await send({ type: 'text', text: reply })
        await send({ type: 'done', runId })
      } catch (error) {
        if (!(error instanceof AiError)) console.error(error)
        studioRuns.delete(key)
        await send({ type: 'error', message: error instanceof Error ? error.message : t('Errore') })
        await send({ type: 'done' })
      }
    })
  })

  // ---------- forms ----------

  /**
   * Every form on the published site, by id, as the server checks it: canvas pages with their
   * shared sections and components expanded, like the site renders them. Kept a minute.
   */
  const publishedForms = async (): Promise<Map<string, FormDefinition>> => {
    if (formCache && Date.now() - formCache.at < 60_000) return formCache.forms
    const forms = new Map<string, FormDefinition>()
    const globals = (await settings.get<Record<string, PageNode>>('globals')) ?? {}
    const components = (await settings.get<Record<string, Component>>('components')) ?? {}
    const collect = (nodes: PageNode[]) =>
      walk(expandComponents(expandGlobals(nodes, globals), components), (n) => {
        const def = formDefinition(n)
        if (!def) return
        const known = forms.get(def.id)
        // The same form on two pages: where its messages go was chosen by an administrator, so the
        // one that says it wins. A copy without it, on any page, can't take its place.
        const chosen = (f: FormDefinition) => !!(f.to || f.webhook || f.autoReply)
        if (!known || (!chosen(known) && chosen(def))) forms.set(def.id, def)
      })
    // A page that can't be read keeps its own forms out, not everyone's.
    const collectSafely = (nodes: PageNode[], where: string) => {
      try {
        collect(nodes)
      } catch (error) {
        console.error(`Materialize: the forms of ${where} could not be read`, error)
      }
    }
    for (const def of ctx.config().collections) {
      const pageFields = Object.entries(def.fields)
        .filter(([, f]) => f.kind === 'page')
        .map(([name]) => name)
      if (!pageFields.length) continue
      for (const doc of await content.published(def.name)) {
        for (const name of pageFields) {
          const nodes = doc.publishedData?.[name]
          if (Array.isArray(nodes)) collectSafely(nodes as PageNode[], `“${doc.title}”`)
        }
      }
    }
    collectSafely(Object.values(globals), 'the shared sections')
    formCache = { at: Date.now(), forms }
    return forms
  }

  const formsSettings = async (): Promise<FormsSettings> => (await settings.get<FormsSettings>('forms')) ?? {}
  /** The secret that signs webhook calls, made the first time it is needed. */
  const webhookSecret = async () => {
    const current = await formsSettings()
    if (current.webhookSecret) return current.webhookSecret
    const secret = `whsec_${randomBytes(24).toString('base64url')}`
    await settings.set('forms', { ...current, webhookSecret: secret })
    return secret
  }

  app.post(
    '/api/forms/:form',
    bodyLimit({
      maxSize: 25 * 1024 * 1024,
      onError: () => {
        throw new ApiError(413, 'file_too_large', 'Gli allegati sono troppo grandi')
      },
    }),
    async (c) => {
      const form = c.req.param('form').slice(0, 80)
      const ip = visitor(c)
      const tooMany = () => new ApiError(429, 'too_many_attempts', 'Troppi messaggi: riprova tra un minuto')
      if (!allowFormIp(ip) || !allowFormIpHour(ip) || !allowForm(`${ip}:${form}`)) throw tooMany()
      const type = c.req.header('content-type') ?? ''
      const isJson = type.includes('application/json')
      const wantsJson = isJson || (c.req.header('accept') ?? '').includes('application/json')
      const parsed: unknown = isJson ? await c.req.json().catch(() => ({})) : await c.req.parseBody()
      // Anything but an object (null, a list) is an empty message.
      const raw = (parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}) as Record<
        string,
        unknown
      >
      const page =
        typeof raw._page === 'string' ? raw._page.slice(0, 300) : (c.req.header('referer') ?? '').slice(0, 300)
      const back = (c.req.header('referer') ?? '/').split('#')[0]
      // A field people never see: bots fill it in. They get the same answer as everyone.
      if (typeof raw._gotcha === 'string' && raw._gotcha.length > 0)
        return wantsJson ? c.json({ ok: true }) : c.redirect(`${back}#inviato`, 303)

      const def = (await publishedForms()).get(form) ?? null
      if (!def && !allowHandForm(ip)) throw tooMany()
      const { data, files, issues } = await readSubmission(raw, def)
      if (issues.length) {
        if (!wantsJson) return c.redirect(`${back}#non-inviato`, 303)
        return c.json({ error: { code: 'invalid', message: 'Controlla i campi evidenziati', issues } }, 422)
      }
      if (!Object.values(data).some((v) => v.trim()) && !files.length)
        return wantsJson ? c.json({ ok: true }) : c.redirect(`${back}#inviato`, 303)

      const elapsed = typeof raw._t === 'string' && /^\d+$/.test(raw._t) ? Number(raw._t) : null
      const fingerprint = fingerprintOf(form, data)
      const spam =
        spamReason(data, elapsed) ??
        ((await submissions.seen(fingerprint, new Date(Date.now() - 86_400_000))) ? t.keep('Messaggio ripetuto') : null)
      // A signup form: no message, a subscriber waiting to confirm. Spam gets the same answer.
      if (def?.newsletter) {
        if (!spam) await signUp(c, def, data, page)
        return wantsJson ? c.json({ ok: true }) : c.redirect(`${back}#inviato`, 303)
      }
      const formName = def?.name?.trim() || def?.subject?.trim() || ''
      const saved = await submissions.add({ form, formName, page, data, spam, fingerprint })
      // Spam keeps its words, for a check, but not its files: they would only fill the disk.
      if (files.length && !spam) await submissions.setFiles(saved.id, await saveFiles(uploadsDir, saved.id, files))

      // Spam stays in the panel, recoverable, but nobody is notified.
      if (!spam) {
        const mail = await settings.get<MailSettings>('mail')
        const to = (def?.to || mail?.to || '').trim()
        const sender = Object.entries(data).find(
          ([k, v]) =>
            (def?.fields.find((f) => f.name === k)?.kind === 'email' || /mail/i.test(k)) && /^[^\s@]+@[^\s@]+$/.test(v),
        )?.[1]
        if (isConfigured(mail) && to) {
          const subject = def?.subject || (typeof raw._subject === 'string' ? raw._subject.slice(0, 120) : '')
          // The visitor's request says nothing about who reads this: it goes in the owner's language.
          const notice = withLang(await ownerLang(to), () => ({
            subject: subject ? t('Nuovo messaggio dal sito: {subject}', { subject }) : t('Nuovo messaggio dal sito'),
            text:
              submissionText(page, data) +
              (files.length
                ? `\n\n${t('Allegati ({files}): li trovi in Impostazioni → Messaggi.', { files: files.map((f) => f.name).join(', ') })}`
                : ''),
          }))
          sendMail(mail, {
            to,
            ...notice,
            replyTo: sender,
          })
            .then(() => submissions.markMailed(saved.id))
            .catch((error) => console.error('Materialize: email not sent', error))
          // An answer to whoever wrote: the site's own words only, never what was sent.
          if (sender && def?.autoReply?.text?.trim())
            sendMail(mail, {
              to: sender,
              subject: def.autoReply.subject?.trim() || 'Abbiamo ricevuto il tuo messaggio',
              text: def.autoReply.text,
              replyTo: to.split(',')[0]?.trim(),
            }).catch((error) => console.error('Materialize: automatic reply not sent', error))
        }
        if (def?.webhook) {
          const payload = {
            id: saved.id,
            form: { id: form, name: formName },
            page,
            data,
            files: files.map((f) => ({ field: f.field, name: f.name, size: f.bytes.length })),
            createdAt: saved.createdAt.toISOString(),
          }
          void webhookSecret()
            .then((secret) => sendWebhook(def.webhook as string, payload, secret, undefined, privateWebhooks))
            .then((ok) => submissions.setWebhook(saved.id, ok ? 'ok' : 'failed'))
            .catch((error) => console.error('Materialize: webhook not sent', error))
        }
      }
      // Without JavaScript the browser posted the form itself: back to the page, marked as sent.
      return wantsJson ? c.json({ ok: true }) : c.redirect(`${back}#inviato`, 303)
    },
  )

  // ---------- visitors' comments ----------

  const discussion = createVisitorCommentStore(ctx.database.db)
  // A few comments a minute from one address: enough for people, not for spam.
  const allowComment = createLimiter(3, 60_000)
  const allowCommentHour = createLimiter(20, 60 * 60_000)
  /** Longer than any page's address: what follows is not read. */
  const PATH_MAX = 1000
  const discussionSettings = async (): Promise<
    Required<Omit<DiscussionSettings, 'collections'>> & DiscussionSettings
  > => ({
    moderation: true,
    notify: true,
    ...((await settings.get<DiscussionSettings>('discussion')) ?? {}),
  })

  /** The published document at a page's address, when its collection has comments. */
  const discussedAt = async (path: string) => {
    discussionIndex ??= (async () => {
      const index = new Map<string, { def: Collection; doc: StoredDocument }>()
      const on = discussionCollections(ctx.config().collections, (await discussionSettings()).collections)
      for (const def of ctx.config().collections) {
        if (!on.includes(def.name)) continue
        for (const doc of await content.published(def.name)) {
          const url = doc.publishedData ? publicUrl(def, doc.locale, doc.publishedData) : null
          // Written as the site writes it, compared as the form sends it: /blog/x/ is /blog/x.
          if (url) index.set(normalizePath(url), { def, doc })
        }
      }
      return index
    })().catch((error) => {
      discussionIndex = null
      throw error
    })
    return (await discussionIndex).get(normalizePath(path)) ?? null
  }

  const publicComment = (c: { id: string; name: string; text: string; createdAt: Date }) => ({
    id: c.id,
    name: c.name,
    text: c.text,
    createdAt: c.createdAt,
  })

  /** What a page shows: its approved comments. Never cached: one approved a minute ago shows now. */
  app.get('/api/discussion', async (c) => {
    const found = await discussedAt((c.req.query('path') ?? '/').slice(0, PATH_MAX))
    c.header('cache-control', 'no-store')
    const comments = found ? await discussion.approved(found.doc.id, found.doc.locale) : []
    return c.json({ comments: comments.map(publicComment) })
  })

  app.post('/api/discussion', async (c) => {
    const ip = visitor(c)
    if (!allowComment(ip) || !allowCommentHour(ip))
      throw new ApiError(429, 'too_many_attempts', 'Troppi commenti: riprova tra un minuto')
    const isJson = (c.req.header('content-type') ?? '').includes('application/json')
    const wantsJson = isJson || (c.req.header('accept') ?? '').includes('application/json')
    const parsed: unknown = isJson ? await c.req.json().catch(() => ({})) : await c.req.parseBody()
    // Anything but an object (null, a list) is an empty comment, refused below.
    const raw = (parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}) as Record<
      string,
      unknown
    >
    const field = (name: string) => (typeof raw[name] === 'string' ? (raw[name] as string).trim() : '')
    const back = (c.req.header('referer') ?? '/').split('#')[0]
    // A field people never see: bots fill it in, and get the same answer as everyone.
    if (field('_gotcha')) return wantsJson ? c.json({ ok: true }, 201) : c.redirect(`${back}#commento-inviato`, 303)

    const referer = URL.canParse(back ?? '/', 'http://x') ? new URL(back ?? '/', 'http://x').pathname : '/'
    const path = normalizePath((field('path') || referer).slice(0, PATH_MAX))
    const found = await discussedAt(path)
    if (!found) throw new ApiError(404, 'not_found', 'This page does not take comments')
    const name = field('name').replace(/\s+/g, ' ')
    const email = field('email')
    const text = field('text').replace(/\r\n/g, '\n')
    const issues: { field: string; message: string }[] = []
    if (!name || name.length > DISCUSSION_LIMITS.name) issues.push({ field: 'name', message: t('Scrivi il tuo nome') })
    if (email && (email.length > DISCUSSION_LIMITS.email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)))
      issues.push({ field: 'email', message: t('Email non valida') })
    if (!text || text.length > DISCUSSION_LIMITS.text)
      issues.push({
        field: 'text',
        message: t('Scrivi un commento (al massimo {n} caratteri)', { n: DISCUSSION_LIMITS.text }),
      })
    if (issues.length)
      return wantsJson
        ? c.json({ error: { code: 'invalid', message: 'Controlla i campi evidenziati', issues } }, 422)
        : c.redirect(`${back}#commento-non-inviato`, 303)

    const elapsed = /^\d+$/.test(field('_t')) ? Number(field('_t')) : null
    const fingerprint = fingerprintOf(`discussion:${path}`, { name, text })
    const spam =
      spamReason({ name, text }, elapsed) ??
      ((await discussion.seen(fingerprint, new Date(Date.now() - 86_400_000))) ? t.keep('Commento ripetuto') : null)
    const options = await discussionSettings()
    const { def, doc } = found
    const title = String(doc.publishedData?.[def.titleField] ?? '')
    const saved = await discussion.add({
      collection: def.name,
      documentId: doc.id,
      title,
      locale: doc.locale,
      path,
      name,
      email: email || null,
      text,
      status: spam ? 'spam' : options.moderation ? 'pending' : 'approved',
      spam,
      fingerprint,
    })
    // Spam waits in its folder, recoverable, and nobody is notified.
    if (!spam && options.notify) {
      const mail = await settings.get<MailSettings>('mail')
      const to = (mail?.to || '').trim()
      if (isConfigured(mail) && to) {
        const notice = withLang(await ownerLang(to), () => ({
          subject: t('Nuovo commento su «{title}»', { title: title || path }),
          text: [
            `${name}${email ? ` <${email}>` : ''}`,
            text,
            saved.status === 'pending'
              ? t('Lo approvi in Impostazioni → Commenti: finché non lo fai, non compare sul sito.')
              : t('È già pubblicato. Lo togli da Impostazioni → Commenti.'),
          ].join('\n\n'),
        }))
        sendMail(mail, { to, ...notice, replyTo: email || undefined }).catch((error) =>
          console.error('Materialize: email not sent', error),
        )
      }
    }
    if (!wantsJson)
      return c.redirect(`${back}#${saved.status === 'approved' ? 'commento-pubblicato' : 'commento-inviato'}`, 303)
    return c.json({ ok: true, ...(saved.status === 'approved' ? { comment: publicComment(saved) } : {}) }, 201)
  })

  app.get('/api/discussion/admin', requireUser, async (c) => {
    const status = (['pending', 'approved', 'spam'] as const).find((s) => s === c.req.query('status'))
    const limit = Math.min(Math.max(Number(c.req.query('limit')) || 50, 1), 200)
    const offset = Math.max(Number(c.req.query('offset')) || 0, 0)
    const list = await discussion.list({ status, limit, offset })
    // The spam reason is saved as a kept text: read in the language of whoever looks.
    return c.json({ ...list, items: list.items.map((m) => ({ ...m, spam: m.spam && t.read(m.spam) })) })
  })

  app.patch('/api/discussion/admin/:id', requireUser, async (c) => {
    const input = await body(c, z.object({ status: z.enum(['pending', 'approved', 'spam']) }))
    const updated = await discussion.setStatus(c.req.param('id'), input.status)
    if (!updated) throw new ApiError(404, 'not_found', 'This comment does not exist')
    return c.json({ comment: updated })
  })

  app.delete('/api/discussion/admin/:id', requireUser, requireAdmin, async (c) => {
    if (!(await discussion.remove(c.req.param('id'))))
      throw new ApiError(404, 'not_found', 'This comment does not exist')
    return c.body(null, 204)
  })

  /** Impostazioni → Commenti: where comments are on, and how they go. */
  const discussionState = async () => {
    const current = await discussionSettings()
    const eligible = ctx.config().collections.filter((d) => d.url && !d.singleton)
    return {
      settings: current,
      collections: eligible.map((d) => ({ name: d.name, label: d.label })),
      on: discussionCollections(ctx.config().collections, current.collections),
    }
  }

  app.get('/api/discussion/settings', requireUser, async (c) => c.json(await discussionState()))

  app.put('/api/discussion/settings', requireUser, requireAdmin, async (c) => {
    const input = await body(
      c,
      z.object({
        collections: z.array(z.string().max(80)).max(100).optional(),
        moderation: z.boolean(),
        notify: z.boolean(),
      }),
    )
    await settings.set('discussion', input, c.get('user').id)
    // The comment form is in the static pages: they are built again with it, or without it.
    sitePublished()
    await record(c, 'settings.discussion', '')
    return c.json(await discussionState())
  })

  const filterOf = (c: Context) => ({
    form: c.req.query('form') || undefined,
    status: (['unread', 'spam'] as const).find((s) => s === c.req.query('status')),
    q: c.req.query('q')?.slice(0, 200) || undefined,
  })

  app.get('/api/submissions', requireUser, async (c) => {
    const limit = Math.min(Math.max(Number(c.req.query('limit')) || 50, 1), 200)
    const offset = Math.max(Number(c.req.query('offset')) || 0, 0)
    const list = await submissions.list(limit, offset, filterOf(c))
    return c.json({
      ...list,
      // The spam reason is saved as a kept text: read in the language of whoever looks.
      items: list.items.map((m) => ({ ...m, spam: m.spam && t.read(m.spam) })),
      forms: await submissions.forms(),
    })
  })

  /** The messages as a spreadsheet (one column per field), with the filters of the list. */
  app.get('/api/submissions/export.csv', requireUser, async (c) => {
    const { items } = await submissions.list(10_000, 0, filterOf(c))
    const fields = [...new Set(items.flatMap((m) => Object.keys(m.data)))]
    const rows = [
      [t('Data'), t('Modulo'), t('Pagina'), ...fields],
      ...items.map((m) => [
        m.createdAt.toISOString(),
        m.formName || m.form,
        m.page,
        ...fields.map((f) => m.data[f] ?? ''),
      ]),
    ]
    await record(c, 'message.exported', '', { count: items.length })
    // With the byte order mark, Excel reads accented letters right.
    return new Response(`﻿${rows.map((r) => r.map(csvCell).join(',')).join('\r\n')}\r\n`, {
      headers: {
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': `attachment; filename="messaggi-${new Date().toISOString().slice(0, 10)}.csv"`,
        'cache-control': 'no-store',
      },
    })
  })

  app.patch('/api/submissions/:id', requireUser, async (c) => {
    const input = await body(c, z.object({ read: z.boolean().optional(), spam: z.boolean().optional() }))
    const id = c.req.param('id')
    if (input.read !== undefined) await submissions.markRead(id, input.read)
    if (input.spam !== undefined) await submissions.markSpam(id, input.spam ? t.keep('Segnato a mano') : null)
    return c.json({ ok: true })
  })

  /** A file sent with a message: always downloaded, never opened in the panel's own page. */
  app.get('/api/submissions/:id/files/:n', requireUser, async (c) => {
    const message = await submissions.get(c.req.param('id'))
    const file = message?.files[Number(c.req.param('n'))]
    if (!message || !file) throw new ApiError(404, 'not_found', t('File non trovato'))
    const path = uploadPath(uploadsDir, file.path)
    const bytes = path ? await readFile(path).catch(() => null) : null
    if (!bytes) throw new ApiError(404, 'not_found', t('Il file non c’è più'))
    return new Response(bytes, {
      headers: {
        'content-type': 'application/octet-stream',
        'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`,
        'x-content-type-options': 'nosniff',
        'cache-control': 'no-store',
      },
    })
  })

  app.delete('/api/submissions/:id', requireUser, requireAdmin, async (c) => {
    const message = await submissions.get(c.req.param('id'))
    if (!message) throw new ApiError(404, 'not_found', t('Il messaggio non c’è più'))
    await submissions.remove(message.id)
    await removeFiles(uploadsDir, message.id)
    await record(c, 'message.deleted')
    return c.body(null, 204)
  })

  /** How long messages are kept, and the key to check webhook calls (admins only see the key). */
  app.get('/api/forms/settings', requireUser, async (c) => {
    const current = await formsSettings()
    const admin = c.get('user').role === 'admin'
    return c.json({
      keepMonths: current.keepMonths ?? null,
      webhookSecret: admin ? await webhookSecret() : null,
    })
  })

  app.put('/api/forms/settings', requireUser, requireAdmin, async (c) => {
    const input = await body(c, z.object({ keepMonths: z.number().int().min(1).max(120).nullable() }))
    const current = await formsSettings()
    await settings.set('forms', { ...current, keepMonths: input.keepMonths ?? undefined }, c.get('user').id)
    await record(c, 'settings.forms', '', { keepMonths: input.keepMonths })
    void pruneMessages()
    return c.json({ keepMonths: input.keepMonths })
  })

  /** Deletes the messages older than the kept months, with their files. */
  const pruneMessages = async () => {
    const months = (await formsSettings()).keepMonths
    if (!months) return 0
    const before = new Date()
    before.setMonth(before.getMonth() - months)
    const old = await submissions.olderThan(before)
    for (const m of old) {
      await submissions.remove(m.id)
      await removeFiles(uploadsDir, m.id)
    }
    return old.length
  }
  setTimeout(() => void pruneMessages().catch(() => {}), 10_000).unref?.()
  setInterval(() => void pruneMessages().catch(() => {}), 6 * 3_600_000).unref?.()

  // Who may change what: editors limited to contents, if the admins want so.
  app.get('/api/editorial', requireUser, async (c) =>
    c.json({ editorial: (await settings.get<{ editorsContentOnly?: boolean }>('editorial')) ?? {} }),
  )

  app.put('/api/editorial', requireUser, requireSession, requireAdmin, async (c) => {
    const input = await body(c, z.object({ editorial: z.object({ editorsContentOnly: z.boolean().optional() }) }))
    await settings.set('editorial', input.editorial, c.get('user').id)
    await record(c, 'settings.editorial', '', { contentOnly: !!input.editorial.editorsContentOnly })
    return c.json({ editorial: input.editorial })
  })

  // Analytics, tags and the cookie banner on the published site. Third-party code: admins only.
  app.get('/api/tracking', requireUser, requireAdmin, async (c) =>
    c.json({ tracking: (await settings.get<TrackingSettings>('tracking')) ?? {} }),
  )

  app.put('/api/tracking', requireUser, requireSession, requireAdmin, async (c) => {
    const id = (pattern: RegExp, message: string) =>
      z
        .string()
        .trim()
        .optional()
        .refine((v) => !v || pattern.test(v), message)
    const category = z.enum(['necessary', 'analytics', 'marketing'])
    const input = await body(
      c,
      z.object({
        tracking: z.object({
          ga4: id(TRACKING_PATTERNS.ga4, t('Un ID di Google Analytics 4 inizia con G-')),
          gtm: id(TRACKING_PATTERNS.gtm, t('Un ID di Tag Manager inizia con GTM-')),
          gtmCategory: category.optional(),
          metaPixel: id(TRACKING_PATTERNS.metaPixel, t('L’ID del Pixel è fatto di sole cifre')),
          plausible: id(TRACKING_PATTERNS.plausible, t('Scrivi il dominio come su Plausible, per esempio example.com')),
          plausibleSrc: id(/^https:\/\/[^"<>\s]+$/, t('Un indirizzo https://')),
          matomoUrl: id(/^https:\/\/[^"'<>\s]+$/, t('L’indirizzo di Matomo, con https://')),
          matomoSiteId: id(TRACKING_PATTERNS.matomoSiteId, t('Il numero del sito su Matomo')),
          custom: z
            .array(
              z.object({
                id: z.string().min(1).max(40),
                name: z.string().trim().min(1).max(80),
                place: z.enum(['head', 'body']),
                category,
                code: z
                  .string()
                  .max(20_000)
                  .refine((v) => !/<\/template/i.test(v), t('Il codice non può contenere </template>')),
              }),
            )
            .max(30)
            .optional(),
          banner: z
            .object({
              title: z.string().trim().max(120).optional(),
              text: z.string().trim().max(600).optional(),
              policyUrl: id(/^(https?:\/\/|\/)[^"<>\s]*$/, t('Un indirizzo che inizia con / o https://')),
              position: z.enum(['bottom', 'corner']).optional(),
              reopenButton: z.boolean().optional(),
            })
            .optional(),
        }),
      }),
    )
    await settings.set('tracking', input.tracking, c.get('user').id)
    sitePublished()
    await record(c, 'settings.tracking', '', {
      services: trackingBlocks(input.tracking).map((b) => b.name),
    })
    return c.json({ tracking: input.tracking })
  })

  // Search engines: site-wide settings and redirects from old addresses.
  app.get('/api/seo', requireUser, async (c) => c.json({ seo: (await settings.get<SiteSeo>('seo')) ?? {} }))

  app.put('/api/seo', requireUser, requireAdmin, async (c) => {
    // From Impostazioni → Sito the name comes too: one name for the site, its settings and Google.
    const input = await body(c, z.object({ seo: siteSeoSchema, name: z.string().trim().min(1).max(120).optional() }))
    if (input.name) {
      await nameSite(input.name)
      input.seo.siteName = input.name
    }
    await settings.set('seo', input.seo, c.get('user').id)
    sitePublished()
    await record(c, 'settings.seo')
    return c.json({ seo: input.seo })
  })

  // Every address on the site: published pages and old addresses that redirect, to check links.
  app.get('/api/urls', requireUser, async (c) => {
    const urls: string[] = []
    for (const def of ctx.config().collections) {
      if (!def.url) continue
      for (const doc of await content.published(def.name)) {
        const url = doc.publishedData ? publicUrl(def, doc.locale, doc.publishedData) : null
        if (url) urls.push(url)
      }
    }
    const redirects = (await settings.get<Redirect[]>('redirects')) ?? []
    return c.json({ urls: [...new Set([...urls, ...redirects.map((r) => r.from)])] })
  })

  app.get('/api/redirects', requireUser, async (c) =>
    c.json({ redirects: (await settings.get<Redirect[]>('redirects')) ?? [] }),
  )

  app.put('/api/redirects', requireUser, requireAdmin, async (c) => {
    const input = await body(c, z.object({ redirects: z.array(redirectSchema).max(2000) }))
    const redirects = input.redirects
      .map((r) => ({ ...r, from: normalizePath(r.from), to: /^https?:\/\//.test(r.to) ? r.to : normalizePath(r.to) }))
      .filter((r, i, all) => r.from !== r.to && all.findIndex((o) => o.from === r.from) === i)
    await settings.set('redirects', redirects, c.get('user').id)
    sitePublished()
    await record(c, 'settings.redirects', '', { count: redirects.length })
    return c.json({ redirects })
  })

  // Template pages: a page designed on the canvas that shows each entry of a collection.
  app.get('/api/templates', requireUser, async (c) => c.json({ templates: (await settings.get('templates')) ?? {} }))

  app.put('/api/templates', requireUser, async (c) => {
    const input = await body(c, z.object({ templates: z.record(z.string().max(100), z.string().max(100)) }))
    const before = (await settings.get('templates')) ?? {}
    if (JSON.stringify(before) !== JSON.stringify(input.templates)) {
      if (await contentOnly(c.get('user'))) throw designLocked()
      await settings.set('templates', input.templates, c.get('user').id)
      await record(c, 'settings.templates')
    }
    sitePublished()
    return c.json({ templates: input.templates })
  })

  // Reusable components with their variants.
  app.get('/api/components', requireUser, async (c) => c.json({ components: (await settings.get('components')) ?? {} }))

  app.put('/api/components', requireUser, async (c) => {
    const input = await body(c, z.object({ components: z.record(z.string().max(100), pageComponent) }))
    const inItself = componentInItself(input.components as unknown as Record<string, Component>)
    if (inItself)
      throw new ApiError(
        422,
        'component_in_itself',
        t('Il componente “{name}” contiene una copia di se stesso: toglila per poterlo salvare', {
          name: inItself.name,
        }),
      )
    const before = (await settings.get('components')) ?? {}
    guardEmbeds(c, before, input.components)
    if (JSON.stringify(before) !== JSON.stringify(input.components) && (await contentOnly(c.get('user'))))
      throw designLocked()
    await settings.set('components', input.components, c.get('user').id)
    sitePublished()
    return c.json({ components: input.components })
  })

  // Entries with their data, for lists bound to a collection on the canvas.
  app.get('/api/collections/:name/entries', requireUser, async (c) => {
    const def = collection(c.req.param('name'))
    const { items } = await content.list(def.name, {
      locale: locale(c.req.query('locale')),
      limit: Math.min(Number(c.req.query('limit')) || 24, 100),
    })
    const docs = await content.getMany(items.map((i) => i.id))
    const byId = new Map(docs.map((d) => [d.id, d]))
    // Readable values for the canvas: a choice's label, a related entry's title.
    const relationIds = docs.flatMap((d) =>
      Object.entries(def.fields).flatMap(([name, f]) => {
        if (f.kind !== 'relation') return []
        const v = d.data[name]
        return (Array.isArray(v) ? v : [v]).filter((x): x is string => typeof x === 'string')
      }),
    )
    const related = new Map((await content.getMany([...new Set(relationIds)])).map((d) => [d.id, d.title]))
    const labelsOf = (data: Record<string, unknown>) => {
      const labels: Record<string, string> = {}
      for (const [name, f] of Object.entries(def.fields)) {
        const v = data[name]
        if (f.kind === 'select' && typeof v === 'string') {
          const opts = (f.options as { options?: (string | { value: string; label?: string })[] }).options ?? []
          const hit = opts.find((o) => (typeof o === 'string' ? o : o.value) === v)
          if (hit && typeof hit !== 'string' && hit.label) labels[name] = hit.label
        }
        if (f.kind === 'relation') {
          const ids = (Array.isArray(v) ? v : [v]).filter((x): x is string => typeof x === 'string')
          const titles = ids.map((id) => related.get(id)).filter(Boolean)
          if (titles.length) labels[name] = titles.join(', ')
        }
      }
      return labels
    }
    const entryLocale = locale(c.req.query('locale'))
    return c.json({
      items: items.flatMap((i) => {
        const doc = byId.get(i.id)
        return doc
          ? [
              {
                id: doc.id,
                title: doc.title,
                url: def.url ? def.url(doc.data as never) : null,
                data: doc.data,
                labels: labelsOf(doc.data),
                locale: entryLocale,
              },
            ]
          : []
      }),
    })
  })

  app.get('/api/overview', requireUser, async (c) => {
    const known = new Set(ctx.config().collections.map((col) => col.name))
    const overview = await content.overview(locale(c.req.query('locale')))
    const people = new Map((await auth.listUsers()).map((u) => [u.id, u.name]))
    return c.json({
      counts: overview.counts.filter((row) => known.has(row.collection)),
      recent: overview.recent
        .filter((row) => known.has(row.collection))
        .map(({ updatedBy, ...row }) => ({ ...row, updatedBy: updatedBy ? (people.get(updatedBy) ?? null) : null })),
      media: (await mediaStore.list({ limit: 1 })).total,
    })
  })

  app.get('/api/collections/:name', requireUser, async (c) => {
    const def = collection(c.req.param('name'))
    const result = await content.list(def.name, {
      locale: locale(c.req.query('locale')),
      search: c.req.query('search') || undefined,
      limit: Number(c.req.query('limit') ?? 50),
      offset: Number(c.req.query('offset') ?? 0),
    })
    // The public address of each row (the home page is "/", not "/home"), when the slug is enough.
    const loc = locale(c.req.query('locale'))
    const urlOf = (slug: string | null) => {
      try {
        return publicUrl(def, loc, { slug })
      } catch {
        return null
      }
    }
    // What goes on or off the site by itself, for a label in the list.
    const pending = await schedules.pending()
    const when = (id: string, action: 'publish' | 'unpublish') =>
      pending.find((p) => p.documentId === id && p.action === action)?.runAt ?? null
    return c.json({
      ...result,
      items: result.items.map((i) => ({
        ...i,
        url: urlOf(i.slug),
        publishAt: when(i.id, 'publish'),
        unpublishAt: when(i.id, 'unpublish'),
      })),
    })
  })

  app.post('/api/collections/:name', requireUser, async (c) => {
    const def = collection(c.req.param('name'))
    const input = await body(c, documentBody)
    const lang = locale(input.locale)
    if (def.singleton && (await content.list(def.name, { locale: lang, limit: 1 })).total > 0) {
      throw new ApiError(409, 'singleton_exists', `"${def.label}" already exists; edit it instead`)
    }
    const draft = draftData(def, input.data)
    guardEmbeds(c, null, draft.data)
    await guardNewDesign(c.get('user'), def, lang, draft.data)
    const doc = await slugGuard(() =>
      content.create({ collection: def.name, locale: lang, ...draft, userId: c.get('user').id }),
    )
    await record(c, 'document.created', doc.title, { collection: def.name, id: doc.id })
    return c.json(await toJson(doc), 201)
  })

  const loadDocument = async (id: string) => {
    const doc = await content.get(id)
    if (!doc) throw new ApiError(404, 'not_found', 'This document does not exist')
    return doc
  }

  app.get('/api/documents/:id', requireUser, async (c) => c.json(await toJson(await loadDocument(c.req.param('id')))))

  app.put('/api/documents/:id', requireUser, async (c) => {
    const existing = await loadDocument(c.req.param('id'))
    guardTurn(c, existing.id)
    const input = await body(c, documentBody)
    const def = collection(existing.collection)
    const draft = draftData(def, input.data)
    guardEmbeds(c, existing.data, draft.data)
    for (const [name, f] of Object.entries(def.fields))
      if (f.kind === 'page') await guardDesign(c.get('user'), existing.data[name], draft.data[name])
    const doc = await slugGuard(() => content.update(existing.id, { ...draft, userId: c.get('user').id }))
    return c.json(await toJson(doc as StoredDocument))
  })

  /** Puts a document's draft on the site: the same steps from the button and from a schedule. */
  const publishDocument = async (existing: StoredDocument, userId: string | undefined) => {
    // Validated now, not at save time: drafts may be incomplete and the schema may have changed since.
    const def = collection(existing.collection)
    const data = publishableData(def, existing.data)
    // A published page that moves keeps its old address working: a permanent redirect to the new one.
    const before = existing.publishedData ? publicUrl(def, existing.locale, existing.publishedData) : null
    const after = publicUrl(def, existing.locale, data)
    if (after) {
      // A page now living at an old address takes it back from its redirect.
      const redirects = (await settings.get<Redirect[]>('redirects')) ?? []
      const next =
        before && before !== after
          ? addMove(redirects, before, after)
          : redirects.filter((r) => normalizePath(r.from) !== normalizePath(after))
      if (next.length !== redirects.length || next.some((r, i) => r !== redirects[i]))
        await settings.set('redirects', next, userId)
    }
    const doc = (await content.publish(existing.id, userId, data)) as StoredDocument
    sitePublished()
    return { doc, url: after }
  }

  const unpublishDocument = async (existing: StoredDocument, userId: string | undefined) => {
    const doc = (await content.unpublish(existing.id, userId)) as StoredDocument
    if (existing.publishedAt) sitePublished()
    return doc
  }

  app.post('/api/documents/:id/publish', requireUser, async (c) => {
    const existing = await loadDocument(c.req.param('id'))
    const { doc, url } = await publishDocument(existing, c.get('user').id)
    // Published by hand: a publication still waiting would only repeat it.
    await schedules.cancel(existing.id, 'publish')
    await record(c, 'document.published', doc.title, { collection: doc.collection, id: doc.id, url })
    return c.json(await toJson(doc))
  })

  app.post('/api/documents/:id/unpublish', requireUser, async (c) => {
    const existing = await loadDocument(c.req.param('id'))
    const doc = await unpublishDocument(existing, c.get('user').id)
    await schedules.cancel(existing.id, 'unpublish')
    await record(c, 'document.unpublished', doc.title, { collection: doc.collection, id: doc.id })
    return c.json(await toJson(doc))
  })

  /**
   * When a document goes on the site, or comes off it, by itself. `at` null cancels. A publication
   * is checked now too, so missing fields show up when it is set, not when it fails at night.
   */
  app.put('/api/documents/:id/schedule', requireUser, async (c) => {
    const existing = await loadDocument(c.req.param('id'))
    const input = await body(
      c,
      z.object({ action: z.enum(['publish', 'unpublish']), at: z.iso.datetime({ offset: true }).nullable() }),
    )
    const user = c.get('user')
    const label = input.action === 'publish' ? 'publish' : 'unpublish'
    if (input.at === null) {
      await schedules.cancel(existing.id, input.action)
      await record(c, `document.schedule_cancelled`, existing.title, {
        collection: existing.collection,
        id: existing.id,
        action: label,
      })
      return c.json(await toJson(existing))
    }
    const at = new Date(input.at)
    if (at.getTime() <= Date.now() + 30_000)
      throw new ApiError(400, 'past_time', t('Scegli un momento nel futuro, almeno tra un minuto'))
    const current = await schedules.forDocument(existing.id)
    if (input.action === 'publish') publishableData(collection(existing.collection), existing.data)
    else {
      if (!existing.publishedAt && !current.publish)
        throw new ApiError(409, 'not_published', t('La pagina non è sul sito: programma prima la pubblicazione'))
      if (current.publish && current.publish.runAt >= at)
        throw new ApiError(400, 'before_publish', t('La pagina verrebbe tolta prima di essere pubblicata'))
    }
    if (input.action === 'publish' && current.unpublish && current.unpublish.runAt <= at)
      throw new ApiError(
        400,
        'after_unpublish',
        t('La pubblicazione verrebbe dopo il momento in cui la pagina va tolta'),
      )
    await schedules.set({ documentId: existing.id, action: input.action, runAt: at, user })
    await record(c, 'document.scheduled', existing.title, {
      collection: existing.collection,
      id: existing.id,
      action: label,
      at: at.toISOString(),
    })
    return c.json(await toJson(existing))
  })

  /** Why a document's draft cannot go on the site now, in words; null when it can. */
  const publishProblem = (doc: StoredDocument): string | null => {
    const def = ctx.config().collections.find((x) => x.name === doc.collection)
    if (!def) return t.keep('La raccolta non esiste più')
    const check = validate(def, prepare(def, doc.data))
    if (check.ok) return null
    const fields = [...new Set(check.issues.map((i) => def.fields[i.path.split('.')[0] ?? '']?.label ?? i.path))]
    return fields.length
      ? t.keep('Alcuni campi vanno completati: {fields}', { fields: fields.join(', ') })
      : t.keep('Alcuni campi vanno completati')
  }

  /**
   * Runs the actions whose time has come, as the person who set them. A server that was off at the
   * time catches up when it starts. A publication whose fields are no longer complete fails with a
   * reason the panel shows, instead of putting a broken page online.
   */
  let schedulesRunning = false
  const runSchedules = async (now = new Date()): Promise<number> => {
    if (schedulesRunning) return 0
    schedulesRunning = true
    let ran = 0
    try {
      for (const item of await schedules.due(now)) {
        const note = (action: string, target: string, detail: Record<string, unknown>) =>
          activityLog
            .record({
              userId: item.createdBy,
              userName: item.createdByName,
              action,
              target,
              detail: { ...detail, scheduled: true },
              ip: null,
            })
            .catch((error) => console.error('Materialize: activity not recorded', error))
        const existing = await content.get(item.documentId)
        if (!existing) {
          await schedules.finish(item.id, 'failed', t.keep('La pagina non esiste più'))
          continue
        }
        try {
          if (item.action === 'publish') {
            const problem = publishProblem(existing)
            if (problem) throw new Error(problem)
            const { doc, url } = await publishDocument(existing, item.createdBy ?? undefined)
            await schedules.finish(item.id, 'done')
            await note('document.published', doc.title, { collection: doc.collection, id: doc.id, url })
          } else {
            const doc = await unpublishDocument(existing, item.createdBy ?? undefined)
            await schedules.finish(item.id, 'done')
            await note('document.unpublished', doc.title, { collection: doc.collection, id: doc.id })
          }
          ran++
        } catch (error) {
          const message = error instanceof Error && error.message ? error.message : t.keep('Errore imprevisto')
          await schedules.finish(item.id, 'failed', message)
          await note('document.schedule_failed', existing.title, {
            collection: existing.collection,
            id: existing.id,
            action: item.action,
            message,
          })
        }
      }
      for (const release of await releases.due(now)) {
        const by = release.scheduledBy ? { id: release.scheduledBy, name: release.scheduledByName } : null
        if (await releaseOut(release, by)) ran++
      }
    } catch (error) {
      console.error('Materialize: scheduled publishing failed', error)
    } finally {
      schedulesRunning = false
    }
    return ran
  }
  setTimeout(() => void runSchedules(), 5_000).unref?.()
  setInterval(() => void runSchedules(), 30_000).unref?.()

  /** What is coming: every pending publication and removal, soonest first. */
  app.get('/api/schedules', requireUser, async (c) => {
    const items = await schedules.pending()
    const docs = new Map<string, StoredDocument | null>()
    for (const i of items) if (!docs.has(i.documentId)) docs.set(i.documentId, await content.get(i.documentId))
    return c.json({
      items: items.flatMap((i) => {
        const doc = docs.get(i.documentId)
        return doc ? [{ ...i, title: doc.title, collection: doc.collection, locale: doc.locale }] : []
      }),
    })
  })

  // ---------- releases ----------

  type ReleaseProblem = { documentId: string; title: string; message: string }

  /** What stops a release from going out: every document must be ready, or none goes. */
  const releaseProblems = async (release: Release): Promise<ReleaseProblem[]> => {
    const out: ReleaseProblem[] = []
    for (const item of release.items) {
      const doc = await content.get(item.documentId)
      if (!doc) out.push({ documentId: item.documentId, title: '', message: t.keep('La pagina non esiste più') })
      else if (item.action === 'publish') {
        const message = publishProblem(doc)
        if (message) out.push({ documentId: doc.id, title: doc.title, message })
      }
    }
    if (!release.items.length) out.push({ documentId: '', title: '', message: t.keep('Il rilascio è vuoto') })
    return out
  }

  /**
   * Puts a release on the site: checked first, all or nothing. Returns whether it went out; when
   * it did not, the release is marked failed with the reason, and the panel shows it.
   */
  const releaseOut = async (release: Release, by: { id: string; name: string } | null): Promise<boolean> => {
    const note = (action: string, target: string, detail: Record<string, unknown>) =>
      activityLog
        .record({ userId: by?.id ?? null, userName: by?.name ?? '', action, target, detail, ip: null })
        .catch((error) => console.error('Materialize: activity not recorded', error))
    const problems = await releaseProblems(release)
    if (problems.length) {
      const message = t.keep('{list}', {
        list: problems.map((p) =>
          p.title ? t.keep('{title}: {message}', { title: p.title, message: p.message }) : p.message,
        ),
      })
      await releases.finish(release.id, 'failed', message)
      await note('release.failed', release.name, { id: release.id, message })
      return false
    }
    const done: string[] = []
    try {
      for (const item of release.items) {
        const doc = await content.get(item.documentId)
        if (!doc) continue
        if (item.action === 'publish') {
          await publishDocument(doc, by?.id)
          await schedules.cancel(doc.id, 'publish')
        } else if (doc.publishedAt) {
          await unpublishDocument(doc, by?.id)
          await schedules.cancel(doc.id, 'unpublish')
        }
        done.push(doc.title)
      }
    } catch (error) {
      const why = error instanceof Error && error.message ? error.message : t.keep('Errore imprevisto')
      const message = done.length ? t.keep('{why} (già uscite: {done})', { why, done: done.join(', ') }) : why
      await releases.finish(release.id, 'failed', message)
      await note('release.failed', release.name, { id: release.id, message })
      return false
    }
    await releases.finish(release.id, 'published')
    await note('release.published', release.name, { id: release.id, items: release.items.length })
    return true
  }

  /** A release as the panel shows it: each document with its title, state and what stops it. */
  const releaseJson = async (release: Release) => {
    const problems = release.status === 'published' ? [] : await releaseProblems(release)
    const items = []
    for (const item of release.items) {
      const doc = await content.get(item.documentId)
      if (!doc) continue
      items.push({
        ...item,
        title: doc.title,
        collection: doc.collection,
        locale: doc.locale,
        status: doc.status,
        problem: t.read(problems.find((p) => p.documentId === doc.id)?.message) || null,
      })
    }
    return { ...release, error: release.error && t.read(release.error), items, ready: problems.length === 0 }
  }

  const loadRelease = async (id: string) => {
    const release = await releases.get(id)
    if (!release) throw new ApiError(404, 'not_found', t('Questo rilascio non esiste'))
    return release
  }
  const openRelease = async (id: string) => {
    const release = await loadRelease(id)
    if (release.status === 'published' || release.status === 'cancelled')
      throw new ApiError(409, 'release_closed', t('Questo rilascio è già uscito o è stato annullato'))
    return release
  }

  app.get('/api/releases', requireUser, async (c) => {
    const { active, done } = await releases.list()
    return c.json({
      releases: await Promise.all(active.map(releaseJson)),
      published: await Promise.all(done.map(releaseJson)),
    })
  })

  app.post('/api/releases', requireUser, async (c) => {
    const input = await body(c, z.object({ name: z.string().trim().min(1).max(120) }))
    const release = await releases.create(input.name, c.get('user'))
    await record(c, 'release.created', release.name, { id: release.id })
    return c.json(await releaseJson(release), 201)
  })

  app.get('/api/releases/:id', requireUser, async (c) =>
    c.json(await releaseJson(await loadRelease(c.req.param('id')))),
  )

  app.patch('/api/releases/:id', requireUser, async (c) => {
    const release = await openRelease(c.req.param('id'))
    const input = await body(c, z.object({ name: z.string().trim().min(1).max(120) }))
    await releases.rename(release.id, input.name)
    return c.json(await releaseJson(await loadRelease(release.id)))
  })

  /** Cancels a release: its documents stay as they are. */
  app.delete('/api/releases/:id', requireUser, async (c) => {
    const release = await openRelease(c.req.param('id'))
    await releases.finish(release.id, 'cancelled')
    await record(c, 'release.cancelled', release.name, { id: release.id })
    return c.body(null, 204)
  })

  /** Adds a document (or changes what happens to it): it leaves any other release. */
  app.put('/api/releases/:id/items/:documentId', requireUser, async (c) => {
    const release = await openRelease(c.req.param('id'))
    const doc = await loadDocument(c.req.param('documentId'))
    const input = await body(c, z.object({ action: z.enum(['publish', 'unpublish']).default('publish') }))
    if (input.action === 'unpublish' && !doc.publishedAt)
      throw new ApiError(409, 'not_published', t('La pagina non è sul sito: non c’è niente da togliere'))
    await releases.put(release.id, doc.id, input.action)
    await record(c, 'release.item_added', doc.title, { id: release.id, release: release.name, action: input.action })
    return c.json(await releaseJson(await loadRelease(release.id)))
  })

  app.delete('/api/releases/:id/items/:documentId', requireUser, async (c) => {
    const release = await openRelease(c.req.param('id'))
    await releases.remove(release.id, c.req.param('documentId'))
    return c.json(await releaseJson(await loadRelease(release.id)))
  })

  /** Everything in the release goes on the site now, or nothing does (the reasons come back). */
  app.post('/api/releases/:id/publish', requireUser, async (c) => {
    const release = await openRelease(c.req.param('id'))
    const problems = await releaseProblems(release)
    if (problems.length)
      return c.json(
        {
          error: {
            code: 'release_not_ready',
            message: t('Alcune pagine non sono pronte: non è uscito niente'),
            problems: problems.map((p) => ({ ...p, message: t.read(p.message) })),
          },
        },
        422,
      )
    const user = c.get('user')
    const ok = await releaseOut(release, user)
    const after = await loadRelease(release.id)
    if (!ok)
      throw new ApiError(422, 'release_failed', after.error ? t.read(after.error) : t('Il rilascio non è uscito'))
    return c.json(await releaseJson(after))
  })

  /** When the release goes out by itself; at null: only by hand. Checked now, and again at that moment. */
  app.put('/api/releases/:id/schedule', requireUser, async (c) => {
    const release = await openRelease(c.req.param('id'))
    const input = await body(c, z.object({ at: z.iso.datetime({ offset: true }).nullable() }))
    const user = c.get('user')
    if (input.at === null) {
      await releases.schedule(release.id, null, null)
      await record(c, 'release.schedule_cancelled', release.name, { id: release.id })
      return c.json(await releaseJson(await loadRelease(release.id)))
    }
    const at = new Date(input.at)
    if (at.getTime() <= Date.now() + 30_000)
      throw new ApiError(400, 'past_time', t('Scegli un momento nel futuro, almeno tra un minuto'))
    if (!release.items.length) throw new ApiError(400, 'empty_release', t('Aggiungi prima qualcosa al rilascio'))
    await releases.schedule(release.id, at, user)
    await record(c, 'release.scheduled', release.name, { id: release.id, at: at.toISOString() })
    return c.json(await releaseJson(await loadRelease(release.id)))
  })

  // ---------- newsletter ----------

  const escapeHtml = (v: string) =>
    v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

  type NewsletterSettings = { footer?: string; tracking?: boolean; origin?: string }
  const newsletterSettings = async (): Promise<NewsletterSettings> =>
    (await settings.get<NewsletterSettings>('newsletter')) ?? {}
  /** The secret that signs tracked links, made the first time it is needed. */
  const newsletterSecret = async () => {
    const found = await settings.get<string>('newsletter:secret')
    if (found) return found
    const secret = randomBytes(24).toString('base64url')
    await settings.set('newsletter:secret', secret)
    return secret
  }
  /**
   * Where links in newsletters point: the site's address or, when it is not set, the one an
   * administrator last used the panel at. Never the one in anyone else's request: whoever writes a
   * request writes its Host too, and every subscriber would be sent there.
   */
  const newsletterOrigin = async (c?: Context<Env>) => {
    const site = siteOrigin()
    if (site) return site
    const current = await newsletterSettings()
    if (!c) return current.origin ?? 'http://localhost:4321'
    const url = new URL(c.req.url)
    if (c.get('user')?.role === 'admin' && !c.get('viaToken')) {
      if (current.origin !== url.origin) await settings.set('newsletter', { ...current, origin: url.origin })
      return url.origin
    }
    if (current.origin) return current.origin
    if (isLocalHost(url.hostname)) return url.origin
    throw new ApiError(
      409,
      'site_address_missing',
      t('Manca l’indirizzo del sito (MATERIALIZE_SITE_URL o site.url): chiedi a un amministratore di impostarlo'),
    )
  }
  const accentColor = async () => normalizeTheme(await settings.get('theme')).colors.light.accent
  const allowSignup = createLimiter(5, 60_000)

  /** A signup from a form: the email field, a name if there is one, and the confirmation email. */
  const signUp = async (c: Context, def: FormDefinition, data: Record<string, string>, page: string) => {
    const field = def.fields.find((f) => f.kind === 'email') ?? def.fields.find((f) => /mail/i.test(f.name))
    const email = (field ? data[field.name] : '')?.trim().toLowerCase() ?? ''
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return
    if (!allowSignup(`${visitor(c)}:newsletter`)) return
    const nameField = def.fields.find((f) => f.kind !== 'email' && /^(nome|name|first.?name)$/i.test(f.name))
    const { subscriber, confirm } = await newsletter.subscribe({
      email,
      name: nameField ? data[nameField.name] : '',
      locale: langOf(c.req.header('accept-language')),
      source: page || def.name || def.id,
    })
    if (!confirm) return
    const mail = await settings.get<MailSettings>('mail')
    if (!isConfigured(mail)) {
      console.warn('Materialize: a newsletter signup waits for confirmation, but email is not set up')
      return
    }
    const url = `${await newsletterOrigin()}/api/newsletter/confirm/${subscriber.token}`
    const message = confirmEmail({
      site: ctx.config().site.name,
      url,
      accent: await accentColor(),
      locale: subscriber.locale,
    })
    await sendMail(mail, { to: email, ...message }).catch((error) =>
      console.error('Materialize: confirmation email not sent', error),
    )
  }

  /** A small page for people coming from an email link: no panel, the site's name and a sentence. */
  const notice = (c: Context, lang: 'it' | 'en', title: string, text: string, form?: string) =>
    c.html(
      `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${escapeHtml(title)}</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f4f4f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#18181b}main{max-width:420px;margin:24px;padding:32px;background:#fff;border-radius:14px;box-shadow:0 1px 3px rgba(0,0,0,.08)}h1{margin:0 0 10px;font-size:22px}p{margin:0 0 16px;line-height:1.6;color:#52525b}button{padding:11px 18px;border:0;border-radius:8px;background:#18181b;color:#fff;font:inherit;font-weight:600;cursor:pointer}a{color:inherit}</style></head>
<body><main><p style="font-weight:700;color:#18181b">${escapeHtml(ctx.config().site.name)}</p><h1>${escapeHtml(title)}</h1><p>${escapeHtml(text)}</p>${form ?? ''}<p><a href="/">${lang === 'it' ? 'Vai al sito' : 'Go to the site'}</a></p></main></body></html>`,
    )

  app.get('/api/newsletter/confirm/:token', async (c) => {
    const lang = langOf(c.req.header('accept-language'))
    const found = await newsletter.confirm(c.req.param('token'))
    if (!found)
      return notice(
        c,
        lang,
        lang === 'it' ? 'Link non valido' : 'Link not valid',
        lang === 'it'
          ? 'Questo link non funziona più. Iscriviti di nuovo dal sito, se vuoi ricevere la newsletter.'
          : 'This link no longer works. Sign up again on the site if you want the newsletter.',
      )
    return notice(
      c,
      langOf(found.locale),
      langOf(found.locale) === 'it' ? 'Iscrizione confermata' : 'Subscription confirmed',
      langOf(found.locale) === 'it'
        ? `Da ora riceverai la newsletter di ${ctx.config().site.name} a ${found.email}. Puoi disiscriverti quando vuoi, dal link in fondo a ogni email.`
        : `From now on you will get the ${ctx.config().site.name} newsletter at ${found.email}. You can unsubscribe whenever you like, from the link at the bottom of every email.`,
    )
  })

  // A page with a button, so that link scanners opening the address do not unsubscribe anyone;
  // email apps' one-click unsubscribe posts to the same address (RFC 8058).
  app.get('/api/newsletter/unsubscribe/:token', async (c) => {
    const found = await newsletter.byToken(c.req.param('token'))
    const lang = langOf(found?.locale ?? c.req.header('accept-language'))
    if (!found)
      return notice(
        c,
        lang,
        lang === 'it' ? 'Link non valido' : 'Link not valid',
        lang === 'it' ? 'Questo link non funziona.' : 'This link does not work.',
      )
    if (found.status === 'unsubscribed')
      return notice(
        c,
        lang,
        lang === 'it' ? 'Sei già disiscritto' : 'You are already unsubscribed',
        lang === 'it'
          ? `${found.email} non riceve più la newsletter.`
          : `${found.email} no longer gets the newsletter.`,
      )
    const send = c.req.query('s') ?? ''
    return notice(
      c,
      lang,
      lang === 'it' ? 'Disiscriviti dalla newsletter' : 'Unsubscribe from the newsletter',
      lang === 'it'
        ? `${found.email} non riceverà più la newsletter di ${ctx.config().site.name}.`
        : `${found.email} will no longer get the ${ctx.config().site.name} newsletter.`,
      `<form method="post"><input type="hidden" name="s" value="${escapeHtml(send)}"><p><button type="submit">${lang === 'it' ? 'Disiscrivimi' : 'Unsubscribe me'}</button></p></form>`,
    )
  })

  app.post('/api/newsletter/unsubscribe/:token', async (c) => {
    const found = await newsletter.byToken(c.req.param('token'))
    const lang = langOf(found?.locale ?? c.req.header('accept-language'))
    if (!found) return notice(c, lang, lang === 'it' ? 'Link non valido' : 'Link not valid', '')
    const form = (await c.req.parseBody().catch(() => ({}))) as Record<string, unknown>
    const send = typeof form.s === 'string' ? form.s : (c.req.query('s') ?? '')
    if (found.status !== 'unsubscribed') {
      await newsletter.unsubscribe(found.id)
      const sent = send ? await newsletter.send(send) : null
      if (sent && sent.subscriberId === found.id) await newsletter.track(sent.id, 'unsubscribe')
    }
    return notice(
      c,
      lang,
      lang === 'it' ? 'Fatto: sei disiscritto' : 'Done: you are unsubscribed',
      lang === 'it'
        ? 'Non riceverai più la newsletter. Se cambi idea, puoi iscriverti di nuovo dal sito.'
        : 'You will not get the newsletter any more. If you change your mind, you can sign up again on the site.',
    )
  })

  /** Statistics: the picture that tells the email was opened. */
  app.get('/api/newsletter/o/:send', async (c) => {
    const id = c.req.param('send').replace(/\.gif$/, '')
    if ((await newsletterSettings()).tracking !== false && (await newsletter.send(id)))
      await newsletter.track(id, 'open')
    return c.body(new Uint8Array(PIXEL), 200, { 'content-type': 'image/gif', 'cache-control': 'no-store' })
  })

  /** Statistics: a link followed, then on to where it points (only addresses this site signed). */
  app.get('/api/newsletter/c/:send', async (c) => {
    const id = c.req.param('send')
    const url = c.req.query('u') ?? ''
    if (!/^https?:\/\//i.test(url) || !validLink(id, url, c.req.query('s') ?? '', await newsletterSecret()))
      return c.text('Link not valid', 400)
    if (await newsletter.send(id)) await newsletter.track(id, 'click')
    return c.redirect(url, 302)
  })

  // ----- panel: subscribers -----

  app.get('/api/subscribers', requireUser, async (c) => {
    const status = c.req.query('status')
    return c.json(
      await newsletter.subscribers({
        status: status === 'pending' || status === 'active' || status === 'unsubscribed' ? status : undefined,
        search: c.req.query('search') || undefined,
        limit: Math.min(200, Number(c.req.query('limit') ?? 50)),
        offset: Number(c.req.query('offset') ?? 0),
      }),
    )
  })

  /** Someone added by hand gets the confirmation email too: consent is theirs to give. */
  app.post('/api/subscribers', requireUser, requireAdmin, async (c) => {
    const input = await body(c, z.object({ email: emailField, name: z.string().trim().max(120).optional() }))
    const { subscriber, confirm } = await newsletter.subscribe({ ...input, source: 'panel', locale: null })
    let mailed = false
    if (confirm) {
      const mail = await settings.get<MailSettings>('mail')
      if (isConfigured(mail)) {
        const url = `${await newsletterOrigin(c)}/api/newsletter/confirm/${subscriber.token}`
        await sendMail(mail, {
          to: subscriber.email,
          ...confirmEmail({
            site: ctx.config().site.name,
            url,
            accent: await accentColor(),
            locale: ctx.config().locales.default,
          }),
        })
        mailed = true
      }
    }
    await record(c, 'newsletter.subscriber_added', subscriber.email)
    return c.json({ subscriber, mailed }, 201)
  })

  app.delete('/api/subscribers/:id', requireUser, requireAdmin, async (c) => {
    const found = await newsletter.subscriber(c.req.param('id'))
    if (!found) throw new ApiError(404, 'not_found', t('Questo iscritto non esiste'))
    await newsletter.removeSubscriber(found.id)
    await record(c, 'newsletter.subscriber_removed', found.email)
    return c.body(null, 204)
  })

  app.post('/api/subscribers/import', requireUser, requireAdmin, async (c) => {
    const input = await body(c, z.object({ csv: z.string().max(5_000_000) }))
    const rows = parseSubscribersCsv(input.csv)
    if (!rows.length) throw new ApiError(422, 'no_addresses', t('Nel file non ho trovato indirizzi email'))
    const result = await newsletter.importMany(rows)
    await record(c, 'newsletter.imported', '', result)
    return c.json({ found: rows.length, ...result })
  })

  app.get('/api/subscribers/export.csv', requireUser, requireAdmin, async (c) => {
    const rows = (await newsletter.allSubscribers()).map((s) =>
      [
        s.email,
        s.name,
        s.status,
        s.source,
        s.createdAt.toISOString(),
        s.confirmedAt?.toISOString() ?? '',
        s.unsubscribedAt?.toISOString() ?? '',
      ]
        .map(csvCell)
        .join(','),
    )
    const csv = `﻿email,name,status,source,created,confirmed,unsubscribed\n${rows.join('\n')}\n`
    await record(c, 'newsletter.exported', '', { subscribers: rows.length })
    return c.body(csv, 200, {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': 'attachment; filename="iscritti.csv"',
    })
  })

  app.get('/api/newsletter/settings', requireUser, async (c) => {
    const s = await newsletterSettings()
    return c.json({ footer: s.footer ?? '', tracking: s.tracking !== false })
  })

  app.put('/api/newsletter/settings', requireUser, requireAdmin, async (c) => {
    const input = await body(c, z.object({ footer: z.string().max(1000), tracking: z.boolean() }))
    await settings.set('newsletter', { ...(await newsletterSettings()), ...input })
    await record(c, 'settings.newsletter')
    return c.json(input)
  })

  // ----- panel: newsletters -----

  const newsletterJson = async (n: Newsletter) => ({
    ...n,
    error: n.error && t.read(n.error),
    stats: await newsletter.stats(n.id),
  })
  const loadNewsletter = async (id: string) => {
    const found = await newsletter.get(id)
    if (!found) throw new ApiError(404, 'not_found', t('Questa newsletter non esiste'))
    return found
  }
  const editable = (n: Newsletter) => {
    if (n.status === 'sending' || n.status === 'sent')
      throw new ApiError(409, 'newsletter_sent', t('Questa newsletter è già partita: non si può più cambiare'))
  }
  const newsletterBody = z.object({
    subject: z.string().trim().min(1).max(200),
    preheader: z.string().max(200).default(''),
    body: z.array(z.record(z.string(), z.unknown())).max(2000).default([]),
  })

  app.get('/api/newsletters', requireUser, async (c) =>
    c.json({ newsletters: await Promise.all((await newsletter.list()).map(newsletterJson)) }),
  )

  app.post('/api/newsletters', requireUser, async (c) => {
    const input = await body(c, newsletterBody)
    const created = await newsletter.create({ ...input, user: c.get('user') })
    await record(c, 'newsletter.created', created.subject)
    return c.json(await newsletterJson(created), 201)
  })

  app.get('/api/newsletters/:id', requireUser, async (c) =>
    c.json(await newsletterJson(await loadNewsletter(c.req.param('id')))),
  )

  app.put('/api/newsletters/:id', requireUser, async (c) => {
    const found = await loadNewsletter(c.req.param('id'))
    editable(found)
    const input = await body(c, newsletterBody)
    await newsletter.update(found.id, input)
    return c.json(await newsletterJson(await loadNewsletter(found.id)))
  })

  app.delete('/api/newsletters/:id', requireUser, async (c) => {
    const found = await loadNewsletter(c.req.param('id'))
    if (found.status === 'sending')
      throw new ApiError(409, 'newsletter_sending', t('La newsletter sta partendo: aspetta che finisca'))
    await newsletter.remove(found.id)
    await record(c, 'newsletter.deleted', found.subject)
    return c.body(null, 204)
  })

  /** The email for one send: links, picture and unsubscribe address made for that person. */
  const composeNewsletter = async (
    n: Newsletter,
    send: { id: string; token: string; locale: string | null } | null,
  ) => {
    const origin = await newsletterOrigin()
    const s = await newsletterSettings()
    const tracking = !!send && s.tracking !== false
    const secret = tracking ? await newsletterSecret() : ''
    const unsubscribeUrl = send
      ? `${origin}/api/newsletter/unsubscribe/${send.token}?s=${encodeURIComponent(send.id)}`
      : `${origin}/api/newsletter/unsubscribe/prova`
    const content = {
      site: ctx.config().site.name,
      siteUrl: origin,
      subject: n.subject,
      preheader: n.preheader,
      body: n.body,
      accent: await accentColor(),
      footer: s.footer ?? '',
      unsubscribeUrl,
      locale: send?.locale ?? ctx.config().locales.default,
      ...(tracking && send
        ? {
            openUrl: `${origin}/api/newsletter/o/${send.id}.gif`,
            link: (href: string) =>
              `${origin}/api/newsletter/c/${send.id}?u=${encodeURIComponent(href)}&s=${linkSignature(send.id, href, secret)}`,
          }
        : {}),
    }
    return {
      subject: n.subject,
      html: newsletterHtml(content),
      text: newsletterText(content),
      headers: (send
        ? { 'List-Unsubscribe': `<${unsubscribeUrl}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' }
        : {}) as Record<string, string>,
    }
  }

  const readyMail = async () => {
    const mail = await settings.get<MailSettings>('mail')
    if (!isConfigured(mail))
      throw new ApiError(400, 'mail_not_configured', t('Per inviare la newsletter serve l’email: Impostazioni → Email'))
    return mail
  }

  /** A try, to the person writing it (or another address): nothing is counted. */
  // Each try is an email to any address: a few an hour are plenty to check one.
  const allowNewsletterTest = createLimiter(10, 60 * 60_000)
  // Emails leave from a person in the panel: not from a program with a token, nor from the AI.
  app.post('/api/newsletters/:id/test', requireUser, requireSession, async (c) => {
    if (!allowNewsletterTest(c.get('user').id))
      throw new ApiError(429, 'too_many_attempts', t('Troppe prove: riprova tra un’ora'))
    const found = await loadNewsletter(c.req.param('id'))
    const input = await body(c, z.object({ to: emailField.optional() }))
    const mail = await readyMail()
    await newsletterOrigin(c)
    const message = await composeNewsletter(found, null)
    await sendMail(mail, {
      to: input.to ?? c.get('user').email,
      ...message,
      subject: t('[Prova] {subject}', { subject: message.subject }),
    })
    return c.json({ ok: true })
  })

  app.post('/api/newsletters/:id/send', requireUser, requireSession, async (c) => {
    const found = await loadNewsletter(c.req.param('id'))
    editable(found)
    await readyMail()
    await newsletterOrigin(c)
    const { counts } = await newsletter.subscribers({ limit: 1 })
    if (!counts.active) throw new ApiError(400, 'no_subscribers', t('Non ci sono ancora iscritti attivi'))
    await newsletter.setStatus(found.id, 'sending', { runAt: new Date(), error: null })
    await record(c, 'newsletter.sent', found.subject, { subscribers: counts.active })
    void runNewsletters()
    return c.json(await newsletterJson(await loadNewsletter(found.id)))
  })

  app.put('/api/newsletters/:id/schedule', requireUser, requireSession, async (c) => {
    const found = await loadNewsletter(c.req.param('id'))
    editable(found)
    const input = await body(c, z.object({ at: z.iso.datetime({ offset: true }).nullable() }))
    if (input.at === null) {
      await newsletter.setStatus(found.id, 'draft', { runAt: null })
      return c.json(await newsletterJson(await loadNewsletter(found.id)))
    }
    const at = new Date(input.at)
    if (at.getTime() <= Date.now() + 30_000)
      throw new ApiError(400, 'past_time', t('Scegli un momento nel futuro, almeno tra un minuto'))
    await readyMail()
    await newsletterOrigin(c)
    await newsletter.setStatus(found.id, 'scheduled', { runAt: at, error: null })
    await record(c, 'newsletter.scheduled', found.subject, { at: at.toISOString() })
    return c.json(await newsletterJson(await loadNewsletter(found.id)))
  })

  /** An article becomes a newsletter: its title, its summary, its text and a link to read it on the site. */
  app.post('/api/newsletters/from-document', requireUser, async (c) => {
    const input = await body(c, z.object({ id: z.string() }))
    const doc = await loadDocument(input.id)
    const def = collection(doc.collection)
    const data = (doc.publishedData ?? doc.data) as Record<string, unknown>
    const fieldOf = (kind: string) => Object.entries(def.fields).find(([, f]) => f.kind === kind)?.[0]
    const rich = fieldOf('richText')
    const summary = Object.entries(def.fields).find(
      ([n, f]) => f.kind === 'text' && /excerpt|summary|sommario|riassunto|descr/i.test(n),
    )?.[0]
    const seo = (fieldOf('seo') ? data[fieldOf('seo') as string] : null) as { description?: string } | null
    const preheader = (summary ? String(data[summary] ?? '') : '') || seo?.description || ''
    const blocks = rich && Array.isArray(data[rich]) ? [...(data[rich] as unknown[])] : []
    const url = (() => {
      try {
        return publicUrl(def, doc.locale, data)
      } catch {
        return null
      }
    })()
    if (!blocks.length && preheader) blocks.push({ type: 'paragraph', children: [{ text: preheader }] })
    if (url)
      blocks.push({
        type: 'paragraph',
        children: [
          { text: langOf(doc.locale) === 'it' ? 'Leggi sul sito →' : 'Read it on the site →', href: url, bold: true },
        ],
      })
    const created = await newsletter.create({
      subject: doc.title,
      preheader: preheader.slice(0, 200),
      body: blocks,
      user: c.get('user'),
    })
    await record(c, 'newsletter.created', created.subject, { from: doc.id })
    return c.json(await newsletterJson(created), 201)
  })

  /** A draft written by the AI from the latest articles, in the brand voice, with a link to each. */
  app.post('/api/ai/newsletter', requireUser, async (c) => {
    const input = await body(
      c,
      z.object({ count: z.number().int().min(1).max(10).default(3), note: z.string().max(1000).optional() }),
    )
    const user = c.get('user')
    if (!allowAi(user.id)) throw new ApiError(429, 'too_many_requests', t('Troppe richieste: aspetta un minuto'))
    const ai = await readyAi()
    const config = ctx.config()
    const lang = config.locales.default
    const items: { title: string; url: string; text: string; date: number }[] = []
    for (const name of feedCollections(config.collections)) {
      const def = collection(name)
      for (const doc of await content.published(name)) {
        if (doc.locale !== lang) continue
        const data = (doc.publishedData ?? {}) as Record<string, unknown>
        let url: string | null = null
        try {
          url = publicUrl(def, lang, data)
        } catch {}
        if (!url) continue
        const text = Object.entries(def.fields)
          .filter(([, f]) => f.kind === 'text' || f.kind === 'richText')
          .map(([n]) =>
            ((f) => (typeof f === 'string' ? f : Array.isArray(f) ? richTextHtml(f).replace(/<[^>]+>/g, ' ') : ''))(
              data[n],
            ),
          )
          .join('\n')
          .replace(/\s+/g, ' ')
          .slice(0, 2500)
        items.push({ title: doc.title, url, text, date: (doc.publishedAt ?? doc.updatedAt).getTime() })
      }
    }
    items.sort((a, b) => b.date - a.date)
    const latest = items.slice(0, input.count)
    if (!latest.length)
      throw new ApiError(400, 'no_articles', t('Non ci sono ancora articoli pubblicati da raccontare'))
    const voice = await voiceText()
    const system = `${voice ? `${voice}\n\n` : ''}You write the email newsletter of the website "${config.site.name}", in ${languageName(lang)}. You get its latest articles; write a short newsletter that makes people want to read them: a subject (at most 70 characters), a preheader (one sentence, at most 120 characters), an opening of one or two sentences, then for each article a heading with its title and two or three sentences on why it is worth reading, ending with a link to it. Use only facts from the articles. Reply with JSON only: {"subject": "...", "preheader": "...", "blocks": [{"type": "paragraph"|"heading", "text": "...", "link": {"text": "...", "href": "..."}?}]}.`
    const prompt = `${input.note ? `<note>${input.note}</note>\n` : ''}${latest.map((a) => `<article title="${a.title.replace(/"/g, "'")}" url="${a.url}">\n${a.text}\n</article>`).join('\n')}`
    const reply = await complete(ai, { system, prompt }).catch(aiFailed)
    let parsed: {
      subject?: string
      preheader?: string
      blocks?: { type?: string; text?: string; link?: { text?: string; href?: string } }[]
    }
    try {
      parsed = JSON.parse(reply.replace(/^```(?:json)?\s*|\s*```$/g, ''))
    } catch {
      throw new ApiError(422, 'ai_failed', t('La risposta dell’AI non era leggibile: riprova'))
    }
    const known = new Set(latest.map((a) => a.url))
    const blocks: unknown[] = []
    for (const b of parsed.blocks ?? []) {
      const text = (b.text ?? '').trim()
      const children: { text: string; href?: string; bold?: boolean }[] = text ? [{ text }] : []
      if (b.link?.href && known.has(b.link.href) && b.link.text)
        children.push({ text: `${text ? ' ' : ''}${b.link.text.trim()}`, href: b.link.href, bold: true })
      if (!children.length) continue
      blocks.push(b.type === 'heading' ? { type: 'heading', level: 2, children } : { type: 'paragraph', children })
    }
    const created = await newsletter.create({
      subject: (parsed.subject ?? '').trim().slice(0, 200) || latest[0]?.title || config.site.name,
      preheader: (parsed.preheader ?? '').trim().slice(0, 200),
      body: blocks,
      user,
    })
    await record(c, 'newsletter.created', created.subject, { ai: true })
    return c.json(await newsletterJson(created), 201)
  })

  /**
   * Sends what is due: scheduled newsletters whose time has come and those a stopped server left
   * halfway. One email at a time, a short pause between them, so the email service keeps up.
   */
  let newslettersRunning = false
  const runNewsletters = async (now = new Date(), pause = 120): Promise<number> => {
    if (newslettersRunning) return 0
    newslettersRunning = true
    let sent = 0
    try {
      for (const n of await newsletter.due(now)) {
        const mail = await settings.get<MailSettings>('mail')
        if (!isConfigured(mail)) {
          await newsletter.setStatus(n.id, 'failed', { error: t.keep('L’email non è configurata') })
          continue
        }
        if (n.status === 'scheduled') await newsletter.setStatus(n.id, 'sending')
        await newsletter.prepare(n.id)
        for (;;) {
          const batch = await newsletter.pending(n.id, 50)
          if (!batch.length) break
          for (const item of batch) {
            const who = await newsletter.subscriber(item.subscriberId)
            if (!who || who.status !== 'active') {
              await newsletter.markSend(item.id, 'failed', t.keep('Non più iscritto'))
              continue
            }
            try {
              const message = await composeNewsletter(n, { id: item.id, token: who.token, locale: who.locale })
              await sendMail(mail, { to: who.email, ...message })
              await newsletter.markSend(item.id, 'sent')
              sent++
            } catch (error) {
              await newsletter.markSend(
                item.id,
                'failed',
                error instanceof Error ? error.message.slice(0, 300) : t.keep('Errore'),
              )
            }
            if (pause) await new Promise((r) => setTimeout(r, pause))
          }
        }
        const stats = await newsletter.stats(n.id)
        const allFailed = stats.total > 0 && stats.sent === 0
        await newsletter.setStatus(n.id, allFailed ? 'failed' : 'sent', {
          sentAt: new Date(),
          error: allFailed ? t.keep('Nessun invio riuscito: controlla Impostazioni → Email') : null,
        })
      }
      // Signups never confirmed are dropped after a week.
      await newsletter.dropUnconfirmed(new Date(now.getTime() - 7 * 86_400_000))
    } catch (error) {
      console.error('Materialize: newsletter sending failed', error)
    } finally {
      newslettersRunning = false
    }
    return sent
  }
  setInterval(() => void runNewsletters(), 30_000).unref?.()

  // ---------- shared preview links ----------

  const previewJson = (c: Context, link: PreviewLink) => {
    const path = `/_materialize/share/${link.token}`
    return { ...link, path, url: new URL(path, publicOrigin(c)).toString() }
  }

  /** The links that still work for a document, newest first. */
  app.get('/api/documents/:id/previews', requireUser, async (c) => {
    const existing = await loadDocument(c.req.param('id'))
    return c.json({ items: (await previewLinks.forDocument(existing.id)).map((l) => previewJson(c, l)) })
  })

  /**
   * A secret address that shows the latest saved draft with the site's own design, to people
   * without an account: a client, a colleague. `days` null: until someone revokes it.
   */
  app.post('/api/documents/:id/previews', requireUser, async (c) => {
    const existing = await loadDocument(c.req.param('id'))
    const input = await body(c, z.object({ days: z.number().int().min(1).max(365).nullable() }))
    if (!ctx.preview) throw new ApiError(409, 'no_site', t('Questo sito non ha pagine da mostrare in anteprima'))
    if (!collection(existing.collection).url)
      throw new ApiError(400, 'no_page', t('Questo contenuto non ha una pagina sul sito'))
    const expiresAt = input.days === null ? null : new Date(Date.now() + input.days * 86_400_000)
    const link = await previewLinks.create({ documentId: existing.id, expiresAt, user: c.get('user') })
    await record(c, 'document.preview_shared', existing.title, {
      collection: existing.collection,
      id: existing.id,
      expiresAt: expiresAt?.toISOString() ?? null,
    })
    return c.json(previewJson(c, link), 201)
  })

  app.delete('/api/previews/:id', requireUser, async (c) => {
    const link = await previewLinks.get(c.req.param('id'))
    if (!link) throw new ApiError(404, 'not_found', t('Link non trovato'))
    const doc = await content.get(link.documentId)
    await previewLinks.revoke(link.id)
    await record(c, 'document.preview_revoked', doc?.title ?? '', { id: link.documentId })
    return c.body(null, 204)
  })
  void previewLinks.prune().catch(() => {})

  app.delete('/api/documents/:id', requireUser, requireAdmin, async (c) => {
    const existing = await loadDocument(c.req.param('id'))
    await content.remove(existing.id)
    await schedules.removeForDocument(existing.id)
    await releases.removeDocument(existing.id)
    await previewLinks.removeForDocument(existing.id)
    if (existing.publishedAt) sitePublished()
    await record(c, 'document.deleted', existing.title, { collection: existing.collection })
    return c.body(null, 204)
  })

  app.get('/api/documents/:id/revisions', requireUser, async (c) => {
    const existing = await loadDocument(c.req.param('id'))
    // Who made each version, by name; null for a person removed since (and for versions with no author).
    const names = new Map((await auth.listUsers()).map((u) => [u.id, u.name]))
    const items = (await content.revisions(existing.id)).map((r) => ({
      ...r,
      authorName: r.authorId ? (names.get(r.authorId) ?? null) : null,
    }))
    return c.json({ items })
  })

  app.post('/api/documents/:id/revisions/:revision/restore', requireUser, async (c) => {
    const existing = await loadDocument(c.req.param('id'))
    guardTurn(c, existing.id)
    // An old version is a save like any other: it may hold code or a form's address an editor
    // could not write today (an admin's version, or one from before the rules changed).
    const revision = await content.revision(existing.id, c.req.param('revision'))
    if (!revision) throw new ApiError(404, 'not_found', 'This version does not exist')
    guardEmbeds(c, existing.data, revision.data)
    for (const [name, f] of Object.entries(collection(existing.collection).fields))
      if (f.kind === 'page') await guardDesign(c.get('user'), existing.data[name], revision.data[name])
    const doc = await content.restore(existing.id, c.req.param('revision'), c.get('user').id)
    if (!doc) throw new ApiError(404, 'not_found', 'This version does not exist')
    await record(c, 'document.restored', doc.title, { collection: doc.collection, id: doc.id })
    return c.json(await toJson(doc))
  })

  // ---------- languages and translations ----------

  /** How many documents each language has: removing a language hides them from the site. */
  const countsByLocale = async (): Promise<Record<string, number>> => {
    const out: Record<string, number> = {}
    for (const def of ctx.config().collections)
      for (const lang of new Set([...ctx.config().locales.available, ...base.config().locales.available]))
        out[lang] = (out[lang] ?? 0) + (await content.list(def.name, { locale: lang, limit: 1 })).total
    return out
  }

  app.get('/api/locales', requireUser, async (c) => {
    await languagesLoaded
    return c.json({ locales: ctx.config().locales, documents: await countsByLocale() })
  })

  app.put('/api/locales', requireUser, requireSession, requireAdmin, async (c) => {
    const input = await body(
      c,
      z.object({
        default: z.string().refine(isLocaleCode, t('Codice lingua non valido')),
        available: z
          .array(z.string().refine(isLocaleCode, t('Codice lingua non valido')))
          .min(1)
          .max(30),
      }),
    )
    if (!input.available.includes(input.default))
      throw new ApiError(400, 'invalid_locales', t('La lingua principale deve essere tra quelle del sito'))
    const value = { default: input.default, available: [...new Set(input.available)] }
    await settings.set('locales', value, c.get('user').id)
    languages = value
    sitePublished()
    await record(c, 'settings.languages', value.available.join(', '))
    return c.json({ locales: ctx.config().locales, documents: await countsByLocale() })
  })

  app.get('/api/documents/:id/translations', requireUser, async (c) => {
    await languagesLoaded
    const doc = await loadDocument(c.req.param('id'))
    const translations = await content.translations(doc.id)
    const have = new Set(translations.map((t) => t.locale))
    return c.json({
      translations,
      missing: ctx.config().locales.available.filter((l) => !have.has(l)),
    })
  })

  /** The texts of a document in another language, through the AI: the copy is changed in place. */
  const translateData = async (
    def: Collection,
    data: Record<string, unknown>,
    from: string,
    to: string,
    only?: (slots: ReturnType<typeof documentSlots>) => ReturnType<typeof documentSlots>,
  ) => {
    const ai = await readyAi()
    let slots = documentSlots(def.fields, data)
    if (only) slots = only(slots)
    if (!slots.length) return
    const translated = await translateTexts(
      ai,
      slots.map((s) => s.text),
      from,
      to,
      undefined,
      await voiceText('style'),
    ).catch(aiFailed)
    for (const [i, slot] of slots.entries()) slot.set(translated[i] as string)
  }

  app.post('/api/documents/:id/translations', requireUser, async (c) => {
    const input = await body(c, z.object({ locale: z.string(), translate: z.boolean().default(false) }))
    await languagesLoaded
    const doc = await loadDocument(c.req.param('id'))
    const def = collection(doc.collection)
    const lang = locale(input.locale)
    const group = await content.translations(doc.id)
    if (group.some((t) => t.locale === lang))
      throw new ApiError(409, 'translation_exists', t('Questa lingua esiste già: aprila dall’elenco delle lingue'))
    if (def.singleton && (await content.list(def.name, { locale: lang, limit: 1 })).total > 0)
      throw new ApiError(409, 'singleton_exists', t('"{label}" esiste già in questa lingua', { label: def.label }))
    if (input.translate && !allowAi(c.get('user').id))
      throw new ApiError(429, 'too_many_requests', t('Troppe richieste: aspetta un minuto'))
    const data = structuredClone(doc.data)
    if (input.translate) {
      // The address is translated too ("chi-siamo" → "about-us"), the home page keeps its own.
      const slugField = def.slugField
      const slug = slugField && typeof data[slugField] === 'string' ? (data[slugField] as string) : ''
      const home = !slug || def.url?.({ ...data } as never) === '/'
      await translateData(def, data, doc.locale, lang)
      if (slugField && !home) {
        const [title] = await translateTexts(await readyAi(), [slug.replace(/-/g, ' ')], doc.locale, lang).catch(
          aiFailed,
        )
        const next = slugify(title ?? '')
        if (next) data[slugField] = next
      }
    }
    const draft = draftData(def, data)
    const original = group.find((t) => !t.sourceId) ?? group[0]
    const created = await slugGuard(() =>
      content.create({
        collection: def.name,
        locale: lang,
        ...draft,
        userId: c.get('user').id,
        sourceId: original?.id ?? doc.id,
      }),
    )
    await record(c, 'document.translated', created.title, { locale: lang, id: created.id, ai: input.translate })
    return c.json(await toJson(created), 201)
  })

  /**
   * Brings a translation in line with its original: the original's structure and design, with the
   * words already translated; new elements come in the original's words, or translated by the AI.
   */
  app.post('/api/documents/:id/sync', requireUser, async (c) => {
    const input = await body(c, z.object({ translate: z.boolean().default(false) }))
    const doc = await loadDocument(c.req.param('id'))
    if (!doc.sourceId) throw new ApiError(400, 'not_a_translation', t('Questa è la versione originale'))
    const original = await loadDocument(doc.sourceId)
    const def = collection(doc.collection)
    const data = structuredClone(doc.data)
    const fresh = new Set<string>()
    for (const [name, f] of Object.entries(def.fields)) {
      if (f.kind !== 'page') continue
      const from = Array.isArray(original.data[name]) ? (original.data[name] as PageNode[]) : []
      const mine = Array.isArray(data[name]) ? (data[name] as PageNode[]) : []
      for (const id of untranslatedIds(from, mine)) fresh.add(id)
      data[name] = mergeTranslation(from, mine)
    }
    if (input.translate && fresh.size) {
      if (!allowAi(c.get('user').id))
        throw new ApiError(429, 'too_many_requests', t('Troppe richieste: aspetta un minuto'))
      const ai = await readyAi()
      for (const [name, f] of Object.entries(def.fields)) {
        if (f.kind !== 'page' || !Array.isArray(data[name])) continue
        const walk = (list: PageNode[]): PageNode[] =>
          list.flatMap((n) => (fresh.has(n.id) ? [n] : walk(n.children ?? [])))
        // Only the new elements' own texts: children of a new element are new too.
        const own = nodeSlots(walk(data[name] as PageNode[]))
        if (!own.length) continue
        const translated = await translateTexts(
          ai,
          own.map((s) => s.text),
          original.locale,
          doc.locale,
          undefined,
          await voiceText('style'),
        ).catch(aiFailed)
        for (const [i, slot] of own.entries()) slot.set(translated[i] as string)
      }
    }
    for (const [name, f] of Object.entries(def.fields))
      if (f.kind === 'page') await guardDesign(c.get('user'), doc.data[name], data[name])
    const draft = draftData(def, data)
    const saved = await slugGuard(() => content.update(doc.id, { ...draft, userId: c.get('user').id }))
    return c.json({ document: await toJson(saved as StoredDocument), added: fresh.size })
  })

  // ---------- importing a WordPress site ----------

  /** Some hosts turn away requests that do not say who they are. */
  const IMPORT_AGENT = `Mozilla/5.0 (compatible; Materialize/${VERSION}; WordPress import)`
  /**
   * Sites read and waiting for their import plan, by token, for half an hour. `host` is the address
   * an administrator typed: the only one that may be on the local network. An export file can name
   * any address, so nothing in it is ever looked for there.
   */
  const wpSites = new Map<string, { site: WpSite; host?: string; at: number }>()
  const wpJobs = new Map<string, ImportProgress & { at: number }>()
  const forget = () => {
    const now = Date.now()
    for (const [k, v] of wpSites) if (now - v.at > 30 * 60_000) wpSites.delete(k)
    for (const [k, v] of wpJobs) if (now - v.at > 6 * 60 * 60_000) wpJobs.delete(k)
  }

  /** A WordPress site is read from its address (REST API) or from its export file. */
  app.post(
    '/api/import/wordpress/analyze',
    requireUser,
    requireSession,
    requireAdmin,
    bodyLimit({
      maxSize: WXR_MAX,
      onError: () => {
        throw new ApiError(413, 'file_too_large', t('Il file è troppo grande'))
      },
    }),
    async (c) => {
      forget()
      const isForm = (c.req.header('content-type') ?? '').includes('multipart/form-data')
      let site: WpSite
      let host: string | undefined
      try {
        if (isForm) {
          const form = await c.req.parseBody()
          const file = form.file
          if (!(file instanceof File))
            throw new ApiError(400, 'missing_file', 'Send the export file in the "file" field')
          site = readWxr(await file.text())
        } else {
          const input = await body(
            c,
            z.object({
              url: z.url(),
              user: z.string().trim().max(200).optional(),
              password: z.string().trim().max(200).optional(),
              limit: z.number().int().min(1).max(10_000).optional(),
            }),
          )
          // An application password (WordPress → Utenti → Profilo): drafts and private pages too.
          const headers: Record<string, string> = { accept: 'application/json', 'user-agent': IMPORT_AGENT }
          if (input.user && input.password)
            headers.authorization = `Basic ${Buffer.from(`${input.user}:${input.password.replace(/\s+/g, '')}`).toString('base64')}`
          host = new URL(input.url).host
          const fetcher: Fetcher = async (url) => {
            const res = await remoteFetch(url, { max: 50 * 1024 * 1024, headers, allowPrivate: host, timeout: 30_000 })
            return { status: res.status, headers: res.headers, text: res.bytes.toString('utf8') }
          }
          site = await readRest(input.url, fetcher, { limit: input.limit })
        }
      } catch (error) {
        if (error instanceof WordPressError) throw new ApiError(422, 'wordpress_unreadable', error.message)
        if (error instanceof RemoteError)
          throw new ApiError(
            422,
            'wordpress_unreadable',
            t('Il sito non risponde: {message}', { message: error.message }),
          )
        throw error
      }
      const token = randomBytes(16).toString('hex')
      wpSites.set(token, { site, host, at: Date.now() })
      const collections = ctx.config().collections
      const count = (kind: 'post' | 'page') => site.items.filter((i) => i.kind === kind)
      return c.json({
        token,
        site: { name: site.name, url: site.url },
        counts: {
          posts: count('post').length,
          pages: count('page').length,
          drafts: site.items.filter((i) => i.status !== 'publish').length,
        },
        samples: {
          posts: count('post')
            .slice(0, 5)
            .map((i) => i.title),
          pages: count('page')
            .slice(0, 5)
            .map((i) => i.title),
        },
        categories: [...new Set(site.items.flatMap((i) => i.categories))].sort(),
        suggestions: { posts: suggest(collections, 'post'), pages: suggest(collections, 'page') },
        // For each collection, which sources each field can take, and the choices of choice fields.
        fields: Object.fromEntries(
          collections
            .filter((def) => !def.singleton)
            .map((def) => [
              def.name,
              Object.fromEntries(
                Object.entries(def.fields)
                  .filter(([, f]) => sourcesFor(f).length)
                  .map(([name, f]) => [
                    name,
                    {
                      label: f.label ?? name,
                      kind: f.kind,
                      sources: sourcesFor(f),
                      options: f.kind === 'select' ? optionsOf(f) : undefined,
                    },
                  ]),
              ),
            ]),
        ),
      })
    },
  )

  /** The caller's credentials, for the AI's tools that go through the API as them. */
  const credentialsOf = (c: Context): Record<string, string> => {
    const authorization = c.req.header('authorization')
    const cookie = c.req.header('cookie')
    return { [AI_HEADER]: '1', ...(authorization ? { authorization } : cookie ? { cookie } : {}) }
  }

  /**
   * An imported page laid out again by the AI with the section library, in its draft. The texts
   * and images must stay the same (checked after): otherwise the page is left as it was.
   */
  const relayoutPage = async (
    ai: Awaited<ReturnType<typeof readyAi>>,
    id: string,
    user: { id: string; name: string },
    credentials: Record<string, string>,
  ): Promise<string | null> => {
    const doc = await content.get(id)
    if (!doc) return t('la pagina non c’è più')
    const def = collection(doc.collection)
    const field = Object.entries(def.fields).find(([, f]) => f.kind === 'page')?.[0]
    const before = field && Array.isArray(doc.data[field]) ? (doc.data[field] as PageNode[]) : null
    if (!field || !before?.length) return t('la pagina è vuota')
    const page = { nodes: before }
    const call = apiCaller(app.fetch, credentials)
    const getSchema = () => call<SiteSchema>('GET', '/api/schema')
    const tools = [
      ...contentTools(call, getSchema).filter((t) => ['list_library', 'get_theme'].includes(t.name)),
      ...pageTools({
        withId: false,
        brand: async () => ctx.config().site.name,
        source: async () => ({
          load: async () => page.nodes,
          save: async (nodes) => {
            page.nodes = nodes
          },
        }),
      }),
    ]
    const system = `You redesign one page of the website "${ctx.config().site.name}", just imported from WordPress into Materialize. Its content arrived as a plain column of texts, images and buttons, one section per heading. Rebuild it so it looks designed, with the section library.

How: read the page (get_page) and the library (list_library); replace the plain sections with library sections (edit_page: add_section, then fill them; remove what you replace and the library sample nodes you do not use); read the page again at the end and fix what is left.

Rules:
- Keep every text word for word: you may split it across sections, change its style (title, body, eyebrow) or turn a list into cards, but do not rewrite, shorten or translate it.
- Keep every image (same src and alt) and every button with its link.
- Add no text of your own: no new headings, slogans, labels or facts. Library sample texts and pictures you do not replace with the page's own content must be removed.
- Do not add a menu or a footer: the site has its own.
- Keep it simple: a clear opening, then sections that follow the page's order.
When done, reply with one short sentence.`
    await runTurn(
      ai,
      { provider: ai.provider, messages: [] },
      { system, text: `Lay out the page "${doc.title}".`, tools, onEvent: () => {}, maxSteps: 30 },
    )
    const problem = relayoutProblem(before, page.nodes) ?? (sameEmbeds(before, page.nodes) ? null : embedByHand())
    if (problem) return problem
    const draft = draftData(def, { ...doc.data, [field]: restoreAlts(before, page.nodes).map(plain) })
    await content.update(doc.id, { ...draft, userId: user.id })
    return null
  }

  app.post('/api/import/wordpress/run', requireUser, requireSession, requireAdmin, async (c) => {
    const target = z.object({ collection: z.string(), fields: z.record(z.string(), z.string()) }).nullable()
    const input = await body(
      c,
      z.object({
        token: z.string(),
        plan: z.object({
          posts: target,
          pages: target,
          publish: z.boolean(),
          redirects: z.boolean(),
          locale: z.string().optional(),
          categories: z.record(z.string(), z.string()).optional(),
          fallbackCategory: z.string().optional(),
          aiLayout: z.boolean().optional(),
        }),
      }),
    )
    const held = wpSites.get(input.token)
    const ai = input.plan.aiLayout ? await readyAi() : null
    if (!held) throw new ApiError(409, 'import_expired', 'Read the site again')
    const lang = locale(input.plan.locale)
    const plan = { ...input.plan, locale: lang } as ImportPlan
    for (const t of [plan.posts, plan.pages]) if (t) collection(t.collection)
    const user = c.get('user')
    const id = randomBytes(8).toString('hex')
    const job: ImportProgress & { at: number } = {
      phase: 'media',
      done: 0,
      total: 0,
      created: [],
      skipped: [],
      problems: [],
      media: { downloaded: 0, failed: 0, reasons: {} },
      redirects: 0,
      relaid: 0,
      at: Date.now(),
    }
    wpJobs.set(id, job)
    const known = (await settings.get<Record<string, Media>>('imports:media')) ?? {}
    const deps: ImportDeps = {
      collections: ctx.config().collections,
      saveImage: async (url, alt) => {
        if (known[url]) return { ...known[url], alt: alt || known[url].alt }
        let res: Awaited<ReturnType<typeof remoteFetch>>
        try {
          res = await remoteFetch(url, {
            max: MAX_UPLOAD,
            allowPrivate: held.host,
            timeout: 30_000,
            headers: { 'user-agent': IMPORT_AGENT },
          })
        } catch (error) {
          return {
            error:
              error instanceof RemoteError && error.reason === 'too_large'
                ? t('troppo grandi (oltre 25 MB)')
                : t('non raggiungibili'),
          }
        }
        if (res.status !== 200) return { error: t('non trovate sul sito ({status})', { status: res.status }) }
        if (/svg/.test(res.type) || /\.svg$/i.test(res.name))
          return { error: t('SVG: la libreria non li accetta, perché possono contenere codice') }
        try {
          const saved = await files.save(res.name, res.bytes)
          const asset = await mediaStore.create({ ...saved, filename: res.name.slice(0, 200), alt, createdBy: user.id })
          const media: Media = {
            src: mediaUrl(asset),
            alt,
            ...(asset.width ? { width: asset.width } : {}),
            ...(asset.height ? { height: asset.height } : {}),
          }
          known[url] = media
          return media
        } catch {
          return { error: t('in un formato che la libreria non legge') }
        }
      },
      fetchPage: async (url) => {
        try {
          const res = await remoteFetch(url, {
            max: 20 * 1024 * 1024,
            allowPrivate: held.host,
            timeout: 30_000,
            headers: { 'user-agent': IMPORT_AGENT, accept: 'text/html' },
          })
          return res.status === 200 ? res.bytes.toString('utf8') : null
        } catch {
          return null
        }
      },
      exists: async (name, slug) => !!(await content.getBySlug(name, slug, lang)),
      titles: async (name) => {
        const { items } = await content.list(name, { locale: lang, limit: 200 })
        return new Map(items.map((d) => [fold(d.title), d.id]))
      },
      create: async (def, data) => {
        const draft = draftData(def, data)
        const doc = await slugGuard(() =>
          content.create({ collection: def.name, locale: lang, ...draft, userId: user.id }),
        )
        return { id: doc.id, title: doc.title, url: publicUrl(def, lang, doc.data) }
      },
      publish: async (docId) => {
        const doc = await loadDocument(docId)
        await content.publish(doc.id, user.id, publishableData(collection(doc.collection), doc.data))
      },
      urlOf: (def, data) => {
        try {
          return publicUrl(def, lang, data)
        } catch {
          return null
        }
      },
      addRedirects: async (moves) => {
        let list = (await settings.get<Redirect[]>('redirects')) ?? []
        const before = list.length
        for (const m of moves) list = addMove(list, m.from, m.to)
        await settings.set('redirects', list, user.id)
        return list.length - before
      },
      onProgress: (p) => Object.assign(job, p),
      relayout: ai ? (doc) => relayoutPage(ai, doc.id, user, credentialsOf(c)) : undefined,
    }
    void runImport(held.site, plan, deps)
      .then(async (result) => {
        await settings.set('imports:media', known, user.id)
        if (result.created.some((d) => d.published) || result.redirects) sitePublished()
        await activityLog.record({
          userId: user.id,
          userName: user.name,
          action: 'import.wordpress',
          target: held.site.name,
          detail: {
            created: result.created.length,
            media: result.media.downloaded,
            redirects: result.redirects,
            ...(result.relaid ? { relaid: result.relaid } : {}),
          },
          ip: null,
        })
      })
      .catch((error) => {
        console.error('Materialize: import failed', error)
        Object.assign(job, { phase: 'failed', error: (error as Error).message })
      })
    return c.json({ job: id }, 202)
  })

  app.get('/api/import/jobs/:id', requireUser, requireAdmin, (c) => {
    const job = wpJobs.get(c.req.param('id'))
    if (!job) throw new ApiError(404, 'not_found', 'There is no such import')
    const { at: _, ...progress } = job
    return c.json(progress)
  })

  // ---------- media ----------

  const assetJson = (asset: MediaAsset) => ({ ...asset, url: mediaUrl(asset) })
  const loadAsset = async (id: string) => {
    const asset = await mediaStore.get(id)
    if (!asset) throw new ApiError(404, 'not_found', 'This file does not exist')
    return asset
  }

  app.get('/api/media', requireUser, async (c) => {
    const result = await mediaStore.list({
      search: c.req.query('search') || undefined,
      limit: Number(c.req.query('limit') ?? 60),
      offset: Number(c.req.query('offset') ?? 0),
    })
    return c.json({ total: result.total, items: result.items.map(assetJson) })
  })

  app.post(
    '/api/media',
    requireUser,
    bodyLimit({
      maxSize: MAX_UPLOAD + 64 * 1024,
      onError: () => {
        throw new ApiError(413, 'file_too_large', `Files can be at most ${MAX_UPLOAD / 1024 / 1024} MB`)
      },
    }),
    async (c) => {
      const body = await c.req.parseBody()
      const file = body.file
      if (!(file instanceof File)) throw new ApiError(400, 'missing_file', 'Send the file in the "file" field')
      let saved: Awaited<ReturnType<typeof files.save>>
      try {
        saved = await files.save(file.name, Buffer.from(await file.arrayBuffer()))
      } catch (error) {
        if (error instanceof MediaError) throw new ApiError(422, 'invalid_file', error.message)
        throw error
      }
      const asset = await mediaStore.create({
        ...saved,
        filename: file.name.slice(0, 200),
        alt: typeof body.alt === 'string' ? body.alt : '',
        createdBy: c.get('user').id,
      })
      await record(c, 'media.uploaded', asset.filename)
      return c.json(assetJson(asset), 201)
    },
  )

  // An image from the web, for AI tools: downloaded by the server, checked like an upload.
  app.post('/api/media/from-url', requireUser, async (c) => {
    const input = await body(c, z.object({ url: z.url(), alt: z.string().max(500).optional() }))
    let saved: Awaited<ReturnType<typeof files.save>>
    let name: string
    try {
      const remote = await fetchPublicFile(input.url, MAX_UPLOAD)
      name = remote.name
      saved = await files.save(name, remote.bytes)
    } catch (error) {
      if (error instanceof RemoteError || error instanceof MediaError)
        throw new ApiError(422, 'invalid_file', error.message)
      throw error
    }
    const asset = await mediaStore.create({
      ...saved,
      filename: name.slice(0, 200),
      alt: input.alt ?? '',
      createdBy: c.get('user').id,
    })
    await record(c, 'media.uploaded', asset.filename, { from: input.url })
    return c.json(assetJson(asset), 201)
  })

  app.get('/api/media/:id', requireUser, async (c) => {
    const asset = await loadAsset(c.req.param('id'))
    return c.json({ ...assetJson(asset), usage: await mediaStore.usage(asset.key) })
  })

  app.patch('/api/media/:id', requireUser, async (c) => {
    const asset = await loadAsset(c.req.param('id'))
    const input = await body(c, z.object({ alt: z.string().max(500) }))
    return c.json(assetJson((await mediaStore.update(asset.id, input)) as MediaAsset))
  })

  app.delete('/api/media/:id', requireUser, requireAdmin, async (c) => {
    const asset = await loadAsset(c.req.param('id'))
    await mediaStore.remove(asset.id)
    await files.remove(asset.key)
    await record(c, 'media.deleted', asset.filename)
    return c.body(null, 204)
  })

  // Public files: /media/<key> is the original, /media/<key>@<width>.<format> a resized copy.
  // Flat names, so a static export can hold both as plain files.
  const sendFile = async (c: Context, key: string, variant?: { width: number; format: Output }) => {
    const file = await files.open(key, variant)
    if (!file) return c.json({ error: { code: 'not_found', message: 'Not found' } }, 404)
    return c.body(fileBody(file.path), 200, {
      'content-type': file.type,
      'cache-control': 'temporary' in file ? 'no-store' : 'public, max-age=31536000, immutable',
    })
  }
  // ---------- fonts: Google Fonts served from this site ----------

  app.get('/api/fonts', requireUser, async (c) => c.json({ items: await fonts.list() }))

  /**
   * A font not here yet is downloaded from the catalog: enough for any page opened for the first
   * time, not for a stranger who asks for the whole catalog, one after another, to fill the disk.
   * People in the panel try as many as they like.
   */
  const allowFont = createLimiter(60, 10 * 60_000)
  const allowFonts = createLimiter(600, 60 * 60_000)
  const mayDownload = async (c: Context<Env>) => {
    const token = getCookie(c, SESSION_COOKIE)
    if (token && (await auth.userForSession(token))) return true
    return allowFont(visitor(c)) && allowFonts('all')
  }
  const tooManyFonts = (c: Context<Env>) =>
    c.text('Too many requests', 429, { 'cache-control': 'no-store', 'retry-after': '600' })

  app.get('/fonts/:file', async (c) => {
    const id = c.req.param('file').replace(/\.css$/, '')
    if (!c.req.param('file').endsWith('.css') || !FONT_ID.test(id)) return c.text('Not found', 404)
    if (!(await fonts.has(id)) && !(await mayDownload(c))) return tooManyFonts(c)
    try {
      return c.body(await fonts.css(id), 200, {
        'content-type': 'text/css; charset=utf-8',
        'cache-control': 'public, max-age=86400',
      })
    } catch {
      return c.text('Font not available', 404)
    }
  })

  app.get('/fonts/:id/:file', async (c) => {
    const { id, file } = c.req.param()
    if (!FONT_ID.test(id) || !FONT_FILE.test(file)) return c.text('Not found', 404)
    if (!(await fonts.has(id, file)) && !(await mayDownload(c))) return tooManyFonts(c)
    try {
      return c.body(new Uint8Array(await fonts.file(id, file)), 200, {
        'content-type': 'font/woff2',
        'cache-control': 'public, max-age=31536000, immutable',
      })
    } catch {
      return c.text('Font not available', 404)
    }
  })

  app.get('/media/:file', async (c) => {
    const file = c.req.param('file')
    const variant = /^(.+)@(\d{2,4})\.(avif|webp|jpg|png)$/.exec(file)
    if (!variant) return sendFile(c, file)
    return sendFile(c, variant[1] as string, { width: Number(variant[2]), format: variant[3] as Output })
  })

  // ---------- public delivery API: published content only ----------

  const publicDocument = (doc: StoredDocument) => {
    const def = ctx.config().collections.find((x) => x.name === doc.collection)
    const data = withoutFormSettings(doc.publishedData ?? {}) as Record<string, unknown>
    return {
      id: doc.id,
      slug: doc.slug,
      locale: doc.locale,
      publishedAt: doc.publishedAt,
      url: def?.url ? def.url(data as never) : null,
      data,
    }
  }

  app.get('/api/content/:name', async (c) => {
    const def = collection(c.req.param('name'))
    const lang = locale(c.req.query('locale'))
    const list = await content.list(def.name, {
      locale: lang,
      publishedOnly: true,
      limit: Number(c.req.query('limit') ?? 50),
      offset: Number(c.req.query('offset') ?? 0),
    })
    const docs = await Promise.all(list.items.map((item) => content.get(item.id)))
    return c.json({ total: list.total, items: docs.filter((d): d is StoredDocument => !!d).map(publicDocument) })
  })

  app.get('/api/content/:name/:slug', async (c) => {
    const def = collection(c.req.param('name'))
    const doc = await content.getBySlug(def.name, c.req.param('slug'), locale(c.req.query('locale')))
    if (!doc?.publishedData) throw new ApiError(404, 'not_found', 'This page is not published')
    return c.json(publicDocument(doc))
  })

  // runSchedules: for the tests, which cannot wait for the clock.
  return Object.assign(app, { runSchedules, runNewsletters })
}
