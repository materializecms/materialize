import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { and, asc, count, eq, gt, isNull, lt, lte, ne, or, sql } from 'drizzle-orm'
import type { Db } from './database.ts'
import { apiTokens, invites, loginAttempts, passkeys, sessions, users } from './tables.ts'

/** A session left unused this long ends, whatever its expiry. */
const SESSION_IDLE = 14 * 24 * 60 * 60 * 1000

export type Role = 'admin' | 'editor'

export interface User {
  id: string
  email: string
  name: string
  role: Role
  /** Signs in with a code from an authenticator app too. */
  twoFactor: boolean
  /** How many passkeys: each one is a sign-in that needs no password and no code. */
  passkeys: number
  /** The panel's language ("it", "en"); null: the browser's. */
  locale: string | null
}

/** How many attempts a key (an email, an address) allows before it is locked. */
export interface AttemptLimit {
  key: string
  threshold: number
}
export interface Attempt {
  key: string
  /** Attempts so far, this one included. */
  failures: number
  /** Until when this attempt locked the key, if it did. */
  lockedUntil: Date | null
}

/** A signed-in device, as listed in Profilo → Sicurezza. */
export interface DeviceSession {
  /** The hash of the session token: safe to show, useless to sign in. */
  id: string
  userAgent: string | null
  ip: string | null
  createdAt: Date
  lastSeenAt: Date
}

type UserRow = typeof users.$inferSelect
const toUser = (row: UserRow): User => ({
  id: row.id,
  email: row.email,
  name: row.name,
  role: row.role,
  twoFactor: !!row.totpSecret,
  passkeys: row.passkeyCount ?? 0,
  locale: row.locale ?? null,
})

export interface Member extends User {
  createdAt: Date
  /** Most recent sign-in, if any. */
  lastSeenAt: Date | null
}

export interface Invite {
  id: string
  kind: 'invite' | 'reset'
  email: string
  name: string
  role: Role
  userId: string | null
  createdAt: Date
  expiresAt: Date
}

/** A personal access token as listed: the secret itself is shown only once, when created. */
export interface ApiToken {
  id: string
  name: string
  /** The last characters of the secret, to tell tokens apart. */
  hint: string
  createdAt: Date
  lastUsedAt: Date | null
}

/** A passkey as listed in Profilo → Sicurezza, and what signing in with it needs. */
export interface Passkey {
  id: string
  userId: string
  credentialId: string
  publicKey: string
  counter: number
  transports: string[] | null
  name: string
  createdAt: Date
  lastUsedAt: Date | null
}

/** Prefix of every personal access token, so they are easy to recognise (and to scan for if leaked). */
export const TOKEN_PREFIX = 'mzp_'

/** Raised when an email already belongs to someone. */
export class EmailTakenError extends Error {
  constructor(email: string) {
    super(`${email} already has an account`)
    this.name = 'EmailTakenError'
  }
}

const hashToken = (token: string) => createHash('sha256').update(token).digest('base64url')
/** Recovery codes are compared without dashes, spaces or case. */
const hashCode = (code: string) => hashToken(code.replace(/[\s-]/g, '').toLowerCase())

export function createAuthStore(db: Db) {
  let attempts = 0
  const recountPasskeys = async (userId: string) => {
    const [row] = await db.select({ n: count() }).from(passkeys).where(eq(passkeys.userId, userId))
    await db
      .update(users)
      .set({ passkeyCount: row?.n ?? 0 })
      .where(eq(users.id, userId))
  }

  return {
    async countUsers(): Promise<number> {
      const [row] = await db.select({ n: count() }).from(users)
      return row?.n ?? 0
    },

    async createUser(input: { email: string; name: string; role: Role; passwordHash: string }): Promise<User> {
      const user = {
        id: randomUUID(),
        email: input.email.trim().toLowerCase(),
        name: input.name.trim(),
        role: input.role,
      }
      await db.insert(users).values({ ...user, passwordHash: input.passwordHash, createdAt: new Date() })
      return { ...user, twoFactor: false, passkeys: 0, locale: null }
    },

    async findForLogin(email: string): Promise<(User & { passwordHash: string }) | null> {
      const row = await db.query.users.findFirst({ where: eq(users.email, email.trim().toLowerCase()) })
      return row ? { ...toUser(row), passwordHash: row.passwordHash } : null
    },

    /** Returns the raw token for the cookie; only its hash is stored. */
    async createSession(
      userId: string,
      ttlMs: number,
      device: { userAgent?: string | null; ip?: string | null } = {},
    ): Promise<{ token: string; expiresAt: Date }> {
      const token = randomBytes(32).toString('base64url')
      const expiresAt = new Date(Date.now() + ttlMs)
      const now = new Date()
      await db.insert(sessions).values({
        id: hashToken(token),
        userId,
        expiresAt,
        createdAt: now,
        lastSeenAt: now,
        userAgent: device.userAgent?.slice(0, 300) ?? null,
        ip: device.ip ?? null,
      })
      await db.update(users).set({ lastSeenAt: now }).where(eq(users.id, userId))
      return { token, expiresAt }
    },

    /**
     * Who a session belongs to. It ends when it expires or when it has not been used for
     * `idleMs`; use is noted at most every few minutes.
     */
    async userForSession(token: string, idleMs = SESSION_IDLE): Promise<User | null> {
      const session = await db.query.sessions.findFirst({ where: eq(sessions.id, hashToken(token)) })
      if (!session) return null
      const now = Date.now()
      const seen = (session.lastSeenAt ?? session.createdAt).getTime()
      if (session.expiresAt.getTime() < now || now - seen > idleMs) {
        await db.delete(sessions).where(eq(sessions.id, session.id))
        return null
      }
      if (now - seen > 5 * 60_000)
        await db
          .update(sessions)
          .set({ lastSeenAt: new Date(now) })
          .where(eq(sessions.id, session.id))
      const user = await db.query.users.findFirst({ where: eq(users.id, session.userId) })
      return user ? toUser(user) : null
    },

    /** The id under which a session is listed. */
    sessionId: (token: string) => hashToken(token),

    async listSessions(userId: string): Promise<DeviceSession[]> {
      const rows = await db.query.sessions.findMany({
        where: and(eq(sessions.userId, userId), gt(sessions.expiresAt, new Date())),
      })
      return rows
        .map((r) => ({
          id: r.id,
          userAgent: r.userAgent ?? null,
          ip: r.ip ?? null,
          createdAt: r.createdAt,
          lastSeenAt: r.lastSeenAt ?? r.createdAt,
        }))
        .sort((a, b) => b.lastSeenAt.getTime() - a.lastSeenAt.getTime())
    },

    /** Signs one device out; only its owner can. */
    async endSession(userId: string, id: string): Promise<boolean> {
      const res = await db.delete(sessions).where(and(eq(sessions.id, id), eq(sessions.userId, userId)))
      return res.rowsAffected > 0
    },

    /** Signs every device out, except the session given. */
    async endOtherSessions(userId: string, keepToken?: string): Promise<number> {
      const res = await db
        .delete(sessions)
        .where(and(eq(sessions.userId, userId), keepToken ? ne(sessions.id, hashToken(keepToken)) : undefined))
      return res.rowsAffected
    },

    // ---------- two-step verification ----------

    async twoFactorOf(userId: string) {
      const row = await db.query.users.findFirst({ where: eq(users.id, userId) })
      return row
        ? {
            secret: row.totpSecret ?? null,
            pending: row.totpPending ?? null,
            lastStep: row.totpLastStep ?? null,
            recoveryLeft: row.recoveryCodes?.length ?? 0,
          }
        : null
    },

    /** A new secret during setup, not in use until a first code confirms it. */
    async setPendingSecret(userId: string, secret: string | null): Promise<void> {
      await db.update(users).set({ totpPending: secret }).where(eq(users.id, userId))
    },

    /** The pending secret becomes the one in use, with fresh recovery codes (stored as hashes). */
    async enableTwoFactor(userId: string, step: number, recoveryCodes: string[]): Promise<void> {
      const row = await db.query.users.findFirst({ where: eq(users.id, userId) })
      if (!row?.totpPending) return
      await db
        .update(users)
        .set({
          totpSecret: row.totpPending,
          totpPending: null,
          totpLastStep: step,
          recoveryCodes: recoveryCodes.map(hashCode),
        })
        .where(eq(users.id, userId))
    },

    async disableTwoFactor(userId: string): Promise<void> {
      await db
        .update(users)
        .set({ totpSecret: null, totpPending: null, totpLastStep: null, recoveryCodes: null })
        .where(eq(users.id, userId))
    },

    /**
     * Notes the time step of an accepted code, so the same code cannot be used again: false when
     * another request got there first with it.
     */
    async useStep(userId: string, step: number): Promise<boolean> {
      const res = await db
        .update(users)
        .set({ totpLastStep: step })
        .where(and(eq(users.id, userId), or(isNull(users.totpLastStep), lt(users.totpLastStep, step))))
      return res.rowsAffected > 0
    },

    async setRecoveryCodes(userId: string, codes: string[]): Promise<void> {
      await db
        .update(users)
        .set({ recoveryCodes: codes.map(hashCode) })
        .where(eq(users.id, userId))
    },

    /** A recovery code works once: true when it was valid (and is now spent). */
    async useRecoveryCode(userId: string, code: string): Promise<boolean> {
      const row = await db.query.users.findFirst({ where: eq(users.id, userId) })
      const hash = hashCode(code)
      if (!row?.recoveryCodes?.includes(hash)) return false
      // Only if the codes are still the ones just read: sent twice at once, it works once.
      const res = await db
        .update(users)
        .set({ recoveryCodes: row.recoveryCodes.filter((h) => h !== hash) })
        .where(and(eq(users.id, userId), eq(users.recoveryCodes, row.recoveryCodes)))
      return res.rowsAffected > 0
    },

    // ---------- failed sign-ins ----------

    /** Until when a key (an email, an address) is locked, if it is. */
    async lockedUntil(key: string): Promise<Date | null> {
      const row = await db.query.loginAttempts.findFirst({ where: eq(loginAttempts.key, key) })
      return row?.lockedUntil && row.lockedUntil.getTime() > Date.now() ? row.lockedUntil : null
    },

    /**
     * Counts an attempt before it is checked, as if it had failed: passwords sent all at once are
     * counted one by one, in the database, and past the limit they are not even looked at. When it
     * turns out good, settleAttempt takes it back.
     *
     * From `threshold` attempts on, the key is locked for a time that doubles with each further one
     * (1, 2, 4… minutes, at most an hour). They are forgotten after a day without any.
     */
    async takeAttempt(limits: AttemptLimit[]): Promise<{ lockedUntil: Date | null; taken: Attempt[] }> {
      const now = Date.now()
      const dayAgo = now - 24 * 60 * 60_000
      const taken: Attempt[] = []
      if (++attempts % 200 === 1)
        await db
          .delete(loginAttempts)
          .where(
            and(
              lt(loginAttempts.updatedAt, new Date(dayAgo)),
              or(isNull(loginAttempts.lockedUntil), lt(loginAttempts.lockedUntil, new Date(now))),
            ),
          )
      for (const { key, threshold } of limits) {
        const failures = sql`CASE WHEN ${loginAttempts.updatedAt} < ${dayAgo} THEN 1 ELSE ${loginAttempts.failures} + 1 END`
        const [row] = await db
          .insert(loginAttempts)
          .values({
            key,
            failures: 1,
            lockedUntil: threshold <= 1 ? new Date(now + 60_000) : null,
            updatedAt: new Date(now),
          })
          .onConflictDoUpdate({
            target: loginAttempts.key,
            set: {
              failures,
              lockedUntil: sql`CASE WHEN ${failures} >= ${threshold} THEN ${now} + min(60, 1 << min(${failures} - ${threshold}, 6)) * 60000 END`,
              updatedAt: new Date(now),
            },
            // A locked key is left as it is: nothing comes back, and the attempt is refused.
            setWhere: or(isNull(loginAttempts.lockedUntil), lte(loginAttempts.lockedUntil, new Date(now))),
          })
          .returning()
        if (!row) {
          await this.settleAttempt(taken)
          return { lockedUntil: (await this.lockedUntil(key)) ?? new Date(now + 1000), taken: [] }
        }
        taken.push({ key, failures: row.failures, lockedUntil: row.lockedUntil })
      }
      return { lockedUntil: null, taken }
    },

    /** The attempt was good (or never made): it no longer counts, nor does the lock it caused. */
    async settleAttempt(taken: Attempt[], forget: string[] = []): Promise<void> {
      for (const { key, lockedUntil } of taken) {
        if (forget.includes(key)) await db.delete(loginAttempts).where(eq(loginAttempts.key, key))
        else
          await db
            .update(loginAttempts)
            .set({
              failures: sql`max(0, ${loginAttempts.failures} - 1)`,
              ...(lockedUntil
                ? {
                    lockedUntil: sql`CASE WHEN ${loginAttempts.lockedUntil} = ${lockedUntil.getTime()} THEN NULL ELSE ${loginAttempts.lockedUntil} END`,
                  }
                : {}),
            })
            .where(eq(loginAttempts.key, key))
      }
    },

    /** A new personal access token for someone: returns the secret, which is never stored. */
    async createToken(userId: string, name: string): Promise<{ token: string; record: ApiToken }> {
      const token = `${TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`
      const record = {
        id: randomUUID(),
        name: name.trim(),
        hint: token.slice(-4),
        createdAt: new Date(),
        lastUsedAt: null,
      }
      await db.insert(apiTokens).values({ ...record, userId, tokenHash: hashToken(token) })
      return { token, record }
    },

    async listTokens(userId: string): Promise<ApiToken[]> {
      const rows = await db.query.apiTokens.findMany({
        where: eq(apiTokens.userId, userId),
        orderBy: asc(apiTokens.createdAt),
      })
      return rows.map(({ id, name, hint, createdAt, lastUsedAt }) => ({ id, name, hint, createdAt, lastUsedAt }))
    },

    /** Only the owner can revoke a token. */
    async revokeToken(id: string, userId: string): Promise<boolean> {
      const res = await db.delete(apiTokens).where(and(eq(apiTokens.id, id), eq(apiTokens.userId, userId)))
      return res.rowsAffected > 0
    },

    /**
     * Every token of someone, when their password changes or is reset: that is how a taken account is
     * won back, and a token made by whoever took it must stop working with the old password.
     */
    async revokeAllTokens(userId: string): Promise<number> {
      const res = await db.delete(apiTokens).where(eq(apiTokens.userId, userId))
      return res.rowsAffected
    },

    /** Who a token belongs to; notes when it was last used (at most once a minute). */
    async userForToken(token: string): Promise<User | null> {
      if (!token.startsWith(TOKEN_PREFIX)) return null
      const row = await db.query.apiTokens.findFirst({ where: eq(apiTokens.tokenHash, hashToken(token)) })
      if (!row) return null
      const user = await db.query.users.findFirst({ where: eq(users.id, row.userId) })
      if (!user) return null
      const now = Date.now()
      if (!row.lastUsedAt || now - row.lastUsedAt.getTime() > 60_000)
        await db
          .update(apiTokens)
          .set({ lastUsedAt: new Date(now) })
          .where(eq(apiTokens.id, row.id))
      return toUser(user)
    },

    // ---------- passkeys ----------

    async listPasskeys(userId: string): Promise<Passkey[]> {
      return db.query.passkeys.findMany({ where: eq(passkeys.userId, userId), orderBy: asc(passkeys.createdAt) })
    },

    async passkeyByCredential(credentialId: string): Promise<Passkey | null> {
      return (await db.query.passkeys.findFirst({ where: eq(passkeys.credentialId, credentialId) })) ?? null
    },

    async addPasskey(input: Omit<Passkey, 'id' | 'createdAt' | 'lastUsedAt'>): Promise<Passkey> {
      const record: Passkey = { ...input, id: randomUUID(), createdAt: new Date(), lastUsedAt: null }
      await db.insert(passkeys).values(record)
      await recountPasskeys(input.userId)
      return record
    },

    /** After a sign-in: the new counter, and when. */
    async usePasskey(id: string, counter: number): Promise<void> {
      await db.update(passkeys).set({ counter, lastUsedAt: new Date() }).where(eq(passkeys.id, id))
    },

    /** Only the owner removes a passkey from their profile. */
    async removePasskey(userId: string, id: string): Promise<boolean> {
      const res = await db.delete(passkeys).where(and(eq(passkeys.id, id), eq(passkeys.userId, userId)))
      await recountPasskeys(userId)
      return res.rowsAffected > 0
    },

    /** Every passkey of someone: an administrator's reset, for a lost device. */
    async removePasskeys(userId: string): Promise<number> {
      const res = await db.delete(passkeys).where(eq(passkeys.userId, userId))
      await recountPasskeys(userId)
      return res.rowsAffected
    },

    async deleteSession(token: string): Promise<void> {
      await db.delete(sessions).where(eq(sessions.id, hashToken(token)))
    },

    async purgeExpiredSessions(): Promise<void> {
      await db.delete(sessions).where(lt(sessions.expiresAt, new Date()))
    },

    // ---------- people ----------

    async listUsers(): Promise<Member[]> {
      const rows = await db.select().from(users).orderBy(asc(users.createdAt), asc(sql`rowid`))
      return rows.map((r) => ({ ...toUser(r), createdAt: r.createdAt, lastSeenAt: r.lastSeenAt ?? null }))
    },

    async getUser(id: string): Promise<User | null> {
      const row = await db.query.users.findFirst({ where: eq(users.id, id) })
      return row ? toUser(row) : null
    },

    async getPasswordHash(id: string): Promise<string | null> {
      return (await db.query.users.findFirst({ where: eq(users.id, id) }))?.passwordHash ?? null
    },

    async countAdmins(): Promise<number> {
      const [row] = await db.select({ n: count() }).from(users).where(eq(users.role, 'admin'))
      return row?.n ?? 0
    },

    /** Changes name, role or email; an email someone else already uses raises EmailTakenError. */
    async updateUser(
      id: string,
      input: { name?: string; role?: Role; email?: string; locale?: string | null },
    ): Promise<User | null> {
      const change: { name?: string; role?: Role; email?: string; locale?: string | null } = {}
      if (input.name !== undefined) change.name = input.name.trim()
      if (input.locale !== undefined) change.locale = input.locale
      if (input.role !== undefined) change.role = input.role
      if (input.email !== undefined) {
        const email = input.email.trim().toLowerCase()
        const owner = await db.query.users.findFirst({ where: eq(users.email, email) })
        if (owner && owner.id !== id) throw new EmailTakenError(email)
        change.email = email
      }
      const before = change.email || change.role ? await this.getUser(id) : null
      if (Object.keys(change).length) await db.update(users).set(change).where(eq(users.id, id))
      // A link sent to the old address must not open the account any more.
      if (before && change.email && change.email !== before.email) await this.dropResetLinks(id)
      if (before?.role === 'admin' && change.role === 'editor') await this.dropInvitesBy(id)
      return this.getUser(id)
    },

    /** The links for a new password still waiting for someone: what they were for is over. */
    async dropResetLinks(userId: string): Promise<void> {
      await db.delete(invites).where(and(eq(invites.userId, userId), eq(invites.kind, 'reset')))
    },

    /** The invitations an administrator made and nobody used: they go when the administrator does. */
    async dropInvitesBy(userId: string): Promise<void> {
      await db.delete(invites).where(and(eq(invites.createdBy, userId), eq(invites.kind, 'invite')))
    },

    async deleteUser(id: string): Promise<boolean> {
      await this.dropInvitesBy(id)
      return (await db.delete(users).where(eq(users.id, id))).rowsAffected > 0
    },

    /**
     * Sets a new password and signs the user out everywhere, except the session given. The links to
     * choose another one stop working too: one of them may be why the password is being changed.
     */
    async setPassword(id: string, passwordHash: string, keepSession?: string): Promise<void> {
      await db.update(users).set({ passwordHash }).where(eq(users.id, id))
      await this.dropResetLinks(id)
      await db
        .delete(sessions)
        .where(and(eq(sessions.userId, id), keepSession ? ne(sessions.id, hashToken(keepSession)) : undefined))
    },

    async emailTaken(email: string): Promise<boolean> {
      return !!(await db.query.users.findFirst({ where: eq(users.email, email.trim().toLowerCase()) }))
    },

    // ---------- invitations and resets ----------

    /** Returns the raw token for the link; only its hash is stored. Replaces earlier links of the same kind. */
    async createInvite(input: {
      kind: Invite['kind']
      email: string
      name?: string
      role: Role
      userId?: string
      createdBy?: string
      ttlMs: number
    }): Promise<{ token: string; invite: Invite }> {
      const email = input.email.trim().toLowerCase()
      if (input.kind === 'invite' && (await this.emailTaken(email))) throw new EmailTakenError(email)
      await db.delete(invites).where(and(eq(invites.email, email), eq(invites.kind, input.kind)))
      const token = randomBytes(32).toString('base64url')
      const invite = {
        id: hashToken(token),
        kind: input.kind,
        email,
        name: input.name?.trim() ?? '',
        role: input.role,
        userId: input.userId ?? null,
        createdBy: input.createdBy ?? null,
        createdAt: new Date(),
        expiresAt: new Date(Date.now() + input.ttlMs),
      }
      await db.insert(invites).values(invite)
      const { createdBy: _, ...publicInvite } = invite
      return { token, invite: publicInvite }
    },

    async pendingInvites(): Promise<Invite[]> {
      const rows = await db
        .select()
        .from(invites)
        .where(and(eq(invites.kind, 'invite'), gt(invites.expiresAt, new Date())))
        .orderBy(asc(invites.createdAt))
      return rows.map(({ createdBy: _, ...r }) => r)
    },

    async findInvite(token: string): Promise<Invite | null> {
      const row = await db.query.invites.findFirst({ where: eq(invites.id, hashToken(token)) })
      if (!row || row.expiresAt.getTime() < Date.now()) return null
      const { createdBy: _, ...invite } = row
      return invite
    },

    async revokeInvite(id: string): Promise<boolean> {
      return (await db.delete(invites).where(eq(invites.id, id))).rowsAffected > 0
    },

    /** A link works once: false when it was already used, even a moment ago. */
    async consumeInvite(token: string): Promise<boolean> {
      return (await db.delete(invites).where(eq(invites.id, hashToken(token)))).rowsAffected > 0
    },
  }
}

export type AuthStore = ReturnType<typeof createAuthStore>
