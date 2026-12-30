import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Check, Copy, Download, KeyRound, Laptop, Monitor, ShieldCheck, Smartphone } from 'lucide-react'
import qrcode from 'qrcode-generator'
import { type FormEvent, useMemo, useState } from 'react'
import { Button, cx, Input, Spinner, toast } from '../components/ui.tsx'
import { type AccountSecurity, ApiError, api } from '../lib/api.ts'
import { relativeTime } from '../lib/format.ts'
import { t, tn, tx } from '../lib/i18n.ts'
import { cancelled, createPasskey, passkeysSupported } from '../lib/passkey.ts'

/** The QR code an authenticator app scans, drawn as SVG on white (phones read it in dark mode too). */
function QrCode({ value, size = 168 }: { value: string; size?: number }) {
  const cells = useMemo(() => {
    const qr = qrcode(0, 'M')
    qr.addData(value)
    qr.make()
    const n = qr.getModuleCount()
    const out: string[] = []
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) out.push(`M${c} ${r}h1v1h-1z`)
    return { n, path: out.join('') }
  }, [value])
  return (
    <svg
      viewBox={`-2 -2 ${cells.n + 4} ${cells.n + 4}`}
      width={size}
      height={size}
      role="img"
      aria-label={t('Codice QR da inquadrare con l’app')}
      className="shrink-0 rounded-lg bg-white"
      shapeRendering="crispEdges"
    >
      <path d={cells.path} fill="#000" />
    </svg>
  )
}

/** Recovery codes, shown once: copy them or save them as a file. */
export function RecoveryCodes({ codes, onDone }: { codes: string[]; onDone: () => void }) {
  const text = `${t('Codici di riserva per il pannello di {host}', { host: location.host })}\n${t('Ogni codice si usa una volta sola, al posto del codice dell’app.')}\n\n${codes.join('\n')}\n`
  return (
    <div className="space-y-3">
      <p className="text-[13px] leading-relaxed text-fg2">
        {tx(
          'Se perdi il telefono, entri con uno di questi codici: ognuno vale una volta. Conservali in un posto sicuro, come un gestore di password. {never}',
          { never: <strong className="font-medium text-fg">{t('Non li vedrai più.')}</strong> },
        )}
      </p>
      <ol className="grid grid-cols-2 gap-x-6 gap-y-1 rounded-2xl bg-panel2 px-4 py-3 font-mono text-[14px]">
        {codes.map((c) => (
          <li key={c}>{c}</li>
        ))}
      </ol>
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          icon={<Copy className="size-3.5" />}
          onClick={() => navigator.clipboard?.writeText(text).then(() => toast(t('Codici copiati')))}
        >
          {t('Copia')}
        </Button>
        <Button
          size="sm"
          icon={<Download className="size-3.5" />}
          onClick={() => {
            const a = document.createElement('a')
            a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }))
            a.download = t('codici-di-riserva.txt')
            a.click()
            URL.revokeObjectURL(a.href)
          }}
        >
          {t('Scarica')}
        </Button>
        <div className="flex-1" />
        <Button size="sm" variant="primary" icon={<Check className="size-3.5" />} onClick={onDone}>
          {t('Li ho salvati')}
        </Button>
      </div>
    </div>
  )
}

/**
 * Turning two-step verification on: the password again, scan the code (or type the key), confirm
 * with the first code, save the recovery codes.
 */
export function TwoFactorSetup({ onDone, onCancel }: { onDone: () => void; onCancel?: () => void }) {
  const [setup, setSetup] = useState<{ secret: string; uri: string } | null>(null)
  const [code, setCode] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [codes, setCodes] = useState<string[] | null>(null)

  if (codes) return <RecoveryCodes codes={codes} onDone={onDone} />
  if (!setup)
    return (
      <PasswordStep
        label={t('Continua')}
        onCancel={onCancel}
        onConfirm={async (password) => setSetup(await api.setupTwoFactor(password))}
      />
    )

  const confirm = async (e: FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setError(null)
    try {
      setCodes((await api.enableTwoFactor(code)).recoveryCodes)
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <form onSubmit={confirm} className="space-y-4">
      <ol className="list-decimal space-y-1 pl-4 text-[13px] leading-relaxed text-fg2">
        <li>
          {t('Apri un’app di autenticazione: Google Authenticator, Microsoft Authenticator, 1Password, Bitwarden…')}
        </li>
        <li>{t('Inquadra il codice, oppure scrivi la chiave a mano.')}</li>
        <li>{t('Inserisci il codice di 6 cifre che l’app mostra.')}</li>
      </ol>
      <div className="flex items-center gap-4">
        <QrCode value={setup.uri} />
        <div className="min-w-0 space-y-1.5">
          <span className="block text-[12px] font-medium text-fg3">{t('Chiave')}</span>
          <code className="block font-mono text-[13px] leading-relaxed break-all text-fg2">
            {setup.secret.replace(/(.{4})/g, '$1 ').trim()}
          </code>
          <button
            type="button"
            className="text-[13px] font-medium text-accent hover:underline"
            onClick={() => navigator.clipboard?.writeText(setup.secret).then(() => toast(t('Chiave copiata')))}
          >
            {t('Copia la chiave')}
          </button>
        </div>
      </div>
      <label className="block">
        <span className="mb-1.5 block text-[13px] font-medium text-fg2">{t('Codice dall’app')}</span>
        <Input
          value={code}
          onChange={(e) => setCode(e.target.value.replace(/[^\d]/g, '').slice(0, 6))}
          inputMode="numeric"
          autoComplete="one-time-code"
          placeholder="123456"
          required
          className="font-mono tracking-[0.3em]"
        />
      </label>
      {error && <p className="text-[14px] text-danger">{error}</p>}
      <div className="flex justify-end gap-2">
        {onCancel && <Button onClick={onCancel}>{t('Annulla')}</Button>}
        <Button type="submit" variant="primary" loading={busy} disabled={code.length < 6}>
          {t('Attivala')}
        </Button>
      </div>
    </form>
  )
}

/** "Chrome su macOS", from what the browser says it is. */
export function deviceName(userAgent: string | null): { label: string; mobile: boolean } {
  const ua = userAgent ?? ''
  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /Firefox\//.test(ua)
      ? 'Firefox'
      : /Chrome\//.test(ua)
        ? 'Chrome'
        : /Safari\//.test(ua)
          ? 'Safari'
          : /node|curl|undici/i.test(ua)
            ? t('Un programma')
            : 'Browser'
  const os = /iPhone|iPad/.test(ua)
    ? 'iOS'
    : /Android/.test(ua)
      ? 'Android'
      : /Mac OS X|Macintosh/.test(ua)
        ? 'macOS'
        : /Windows/.test(ua)
          ? 'Windows'
          : /Linux/.test(ua)
            ? 'Linux'
            : ''
  return { label: os ? t('{browser} su {os}', { browser, os }) : browser, mobile: /iPhone|Android|Mobile/.test(ua) }
}

/** Asks for the password before something sensitive: whatever changes how this person signs in. */
function PasswordStep({
  label,
  danger,
  onConfirm,
  onCancel,
}: {
  label: string
  danger?: boolean
  onConfirm: (password: string) => Promise<void>
  onCancel?: () => void
}) {
  const [password, setPassword] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  return (
    <form
      className="mt-3 flex gap-2"
      onSubmit={async (e) => {
        e.preventDefault()
        setBusy(true)
        setError(null)
        try {
          await onConfirm(password)
        } catch (err) {
          setError(
            err instanceof ApiError && err.code === 'wrong_password'
              ? t('Password non corretta')
              : (err as Error).message,
          )
          setBusy(false)
        }
      }}
    >
      <div className="min-w-0 flex-1">
        <Input
          type="password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          placeholder={t('La tua password')}
          autoComplete="current-password"
          required
          autoFocus
        />
        {error && <p className="mt-1 text-[13px] text-danger">{error}</p>}
      </div>
      {onCancel && <Button onClick={onCancel}>{t('Annulla')}</Button>}
      <Button type="submit" variant={danger ? 'danger' : 'primary'} loading={busy}>
        {label}
      </Button>
    </form>
  )
}

/** The password again, then the device makes the passkey: in the profile, and where the site requires a second step. */
export function AddPasskeyStep({ onCancel, onDone }: { onCancel: () => void; onDone: () => Promise<void> | void }) {
  return (
    <PasswordStep
      label={t('Continua')}
      onCancel={onCancel}
      onConfirm={async (password) => {
        const start = await api.passkeyOptions(password)
        try {
          const response = await createPasskey(start.options)
          await api.addPasskey({ ticket: start.ticket, response, name: deviceName(navigator.userAgent).label })
        } catch (err) {
          if (!cancelled(err)) throw err
          onCancel()
          return
        }
        toast(t('Passkey aggiunta: la prossima volta entri con questa'))
        await onDone()
      }}
    />
  )
}

/**
 * Passkeys: signing in with Face ID, Touch ID or the device's PIN. Nothing to type, nothing a fake
 * site can take: the device signs only for this site's address.
 */
function Passkeys({ data, onChange }: { data: AccountSecurity; onChange: () => Promise<void> }) {
  const [adding, setAdding] = useState(false)
  const [removing, setRemoving] = useState<string | null>(null)
  const supported = passkeysSupported()
  const count = data.passkeys.length
  return (
    <section className="rounded-2xl bg-panel2 p-3.5">
      <div className="flex items-center gap-2.5">
        <KeyRound className={cx('size-4.5 shrink-0', count ? 'text-ok' : 'text-fg3')} />
        <div className="min-w-0 flex-1">
          <div className="text-[14px] font-medium">{t('Passkey')}</div>
          <div className="text-[13px] text-fg3">
            {count
              ? tn(count, 'Una passkey: entri senza password', '{n} passkey: entri senza password')
              : t(
                  'Entri con Face ID, Touch ID o il PIN del dispositivo: niente da digitare, e un sito falso non può rubarla.',
                )}
          </div>
        </div>
        {supported && data.passkeysAvailable && !adding && (
          <Button size="sm" variant={count ? 'secondary' : 'primary'} onClick={() => setAdding(true)}>
            {t('Aggiungi')}
          </Button>
        )}
      </div>
      {!supported ? (
        <p className="mt-2 text-[13px] text-fg3">{t('Questo browser non supporta le passkey.')}</p>
      ) : (
        !data.passkeysAvailable && (
          <p className="mt-2 text-[13px] text-fg3">
            {t('Le passkey richiedono l’indirizzo del sito sul server (MATERIALIZE_SITE_URL o site.url).')}
          </p>
        )
      )}
      {adding && (
        <AddPasskeyStep
          onCancel={() => setAdding(false)}
          onDone={async () => {
            setAdding(false)
            await onChange()
          }}
        />
      )}
      {count > 0 && (
        <ul className="mt-3 divide-y divide-line overflow-hidden rounded-xl border border-line">
          {data.passkeys.map((p) => (
            <li key={p.id} className="px-3 py-2">
              <div className="flex items-center gap-3">
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[13px] font-medium">{p.name}</div>
                  <div className="text-[12px] text-fg3">
                    {p.lastUsedAt
                      ? t('Usata {when}', { when: relativeTime(p.lastUsedAt) })
                      : t('Aggiunta {when}, non ancora usata', { when: relativeTime(p.createdAt) })}
                  </div>
                </div>
                {removing !== p.id && (
                  <Button size="sm" className="hover:text-danger" onClick={() => setRemoving(p.id)}>
                    {t('Togli')}
                  </Button>
                )}
              </div>
              {removing === p.id && (
                <>
                  <p className="mt-2 text-[13px] text-fg2">
                    {t('Togliere la passkey «{name}»? Su quel dispositivo non servirà più per entrare.', {
                      name: p.name,
                    })}
                  </p>
                  <PasswordStep
                    label={t('Togli')}
                    danger
                    onCancel={() => setRemoving(null)}
                    onConfirm={async (password) => {
                      await api.removePasskey(p.id, password)
                      setRemoving(null)
                      toast(t('Passkey tolta'))
                      await onChange()
                    }}
                  />
                </>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

/** Profilo → Sicurezza: two-step verification and the devices signed in. */
export function SecurityPanel() {
  const queryClient = useQueryClient()
  const query = useQuery({ queryKey: ['account-security'], queryFn: api.security })
  const [mode, setMode] = useState<'setup' | 'disable' | 'recovery' | null>(null)
  const [codes, setCodes] = useState<string[] | null>(null)
  const refresh = async () => {
    await queryClient.invalidateQueries({ queryKey: ['account-security'] })
    await queryClient.invalidateQueries({ queryKey: ['me'] })
  }

  if (!query.data) return <Spinner />
  const data: AccountSecurity = query.data
  const others = data.sessions.filter((s) => !s.current).length

  return (
    <div className="space-y-5">
      <section className="rounded-2xl bg-panel2 p-3.5">
        <div className="flex items-center gap-2.5">
          <ShieldCheck className={cx('size-4.5 shrink-0', data.twoFactor.enabled ? 'text-ok' : 'text-fg3')} />
          <div className="min-w-0 flex-1">
            <div className="text-[14px] font-medium">{t('Verifica in due passaggi')}</div>
            <div className="text-[13px] text-fg3">
              {data.twoFactor.enabled
                ? tn(
                    data.twoFactor.recoveryLeft,
                    'Attiva · un codice di riserva rimasto',
                    'Attiva · {n} codici di riserva rimasti',
                  )
                : t('Oltre alla password, un codice dall’app del telefono.')}
            </div>
          </div>
          {!data.twoFactor.enabled && mode !== 'setup' && !codes && (
            <Button size="sm" variant="primary" onClick={() => setMode('setup')}>
              {t('Attivala')}
            </Button>
          )}
        </div>
        {codes ? (
          <div className="mt-3">
            <RecoveryCodes codes={codes} onDone={() => setCodes(null)} />
          </div>
        ) : mode === 'setup' ? (
          <div className="mt-4">
            <TwoFactorSetup
              onCancel={() => setMode(null)}
              onDone={() => {
                setMode(null)
                toast(t('Verifica in due passaggi attiva'))
                void refresh()
              }}
            />
          </div>
        ) : mode === 'disable' ? (
          <PasswordStep
            label={t('Disattiva')}
            danger
            onCancel={() => setMode(null)}
            onConfirm={async (password) => {
              await api.disableTwoFactor(password)
              setMode(null)
              toast(t('Verifica in due passaggi disattivata'))
              await refresh()
            }}
          />
        ) : mode === 'recovery' ? (
          <PasswordStep
            label={t('Crea nuovi codici')}
            onCancel={() => setMode(null)}
            onConfirm={async (password) => {
              setCodes((await api.newRecoveryCodes(password)).recoveryCodes)
              setMode(null)
              await refresh()
            }}
          />
        ) : (
          data.twoFactor.enabled && (
            <div className="mt-3 flex flex-wrap gap-2">
              <Button size="sm" onClick={() => setMode('recovery')}>
                {t('Nuovi codici di riserva')}
              </Button>
              {data.required && !data.passkeys.length ? (
                <span className="self-center text-[13px] text-fg3">{t('Il sito la richiede a tutti.')}</span>
              ) : (
                <Button size="sm" className="hover:text-danger" onClick={() => setMode('disable')}>
                  {t('Disattiva')}
                </Button>
              )}
            </div>
          )
        )}
      </section>

      <Passkeys data={data} onChange={refresh} />

      <section>
        <div className="mb-2 flex items-center">
          <h3 className="flex-1 text-[13px] font-medium text-fg2">{t('Dispositivi collegati')}</h3>
          {others > 0 && (
            <button
              type="button"
              className="text-[13px] font-medium text-accent hover:underline"
              onClick={async () => {
                const { ended } = await api.endOtherSessions()
                toast(tn(ended, 'Un dispositivo disconnesso', '{n} dispositivi disconnessi'))
                await refresh()
              }}
            >
              {t('Disconnetti gli altri')}
            </button>
          )}
        </div>
        <ul className="divide-y divide-line overflow-hidden rounded-2xl bg-panel2">
          {data.sessions.map((s) => {
            const device = deviceName(s.userAgent)
            return (
              <li key={s.id} className="flex items-center gap-3 px-3 py-2">
                <span className="text-fg3 [&_svg]:size-4">
                  {device.mobile ? <Smartphone /> : s.userAgent ? <Laptop /> : <Monitor />}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[13px] font-medium">
                    {device.label}
                    {s.current && <span className="ml-1.5 font-normal text-ok">· {t('questo dispositivo')}</span>}
                  </div>
                  <div className="truncate text-[12px] text-fg3">
                    {s.ip && !/^(local|::1|127\.|::ffff:127\.)/.test(s.ip) ? `${s.ip} · ` : ''}
                    {s.current ? t('attivo ora') : t('attivo {when}', { when: relativeTime(s.lastSeenAt) })} ·{' '}
                    {t('entrato {when}', { when: relativeTime(s.createdAt) })}
                  </div>
                </div>
                {!s.current && (
                  <Button
                    size="sm"
                    onClick={async () => {
                      await api.endSession(s.id)
                      toast(t('Dispositivo disconnesso'))
                      await refresh()
                    }}
                  >
                    {t('Disconnetti')}
                  </Button>
                )}
              </li>
            )
          })}
        </ul>
        <p className="mt-1.5 text-[12px] text-fg3">{t('Un accesso inutilizzato per 14 giorni si chiude da solo.')}</p>
      </section>
    </div>
  )
}
