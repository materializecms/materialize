import { type FormEvent, useState } from 'react'
import { t } from '../lib/i18n.ts'
import { Button, Dialog, Input } from './ui.tsx'

/** Asks for the password again before something that must not happen at a computer left open. */
export function PasswordDialog({
  open,
  title,
  text,
  label,
  onClose,
  onConfirm,
}: {
  open: boolean
  title: string
  text?: string
  label: string
  onClose: () => void
  onConfirm: (password: string) => Promise<void>
}) {
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const submit = async (e: FormEvent) => {
    e.preventDefault()
    e.stopPropagation()
    setBusy(true)
    setError(null)
    try {
      await onConfirm(password)
      setPassword('')
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Dialog open={open} onClose={onClose} title={title}>
      <form onSubmit={submit}>
        <p className="mb-3 text-[14px] text-fg2">{text ?? t('Per sicurezza, conferma la tua password.')}</p>
        <Input
          type="password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          autoComplete="current-password"
          aria-label={t('Password')}
          autoFocus
          required
        />
        {error && (
          <p role="alert" className="mt-2 text-[13px] text-danger">
            {error}
          </p>
        )}
        <div className="mt-5 flex justify-end gap-2">
          <Button onClick={onClose}>{t('Annulla')}</Button>
          <Button type="submit" variant="primary" loading={busy}>
            {label}
          </Button>
        </div>
      </form>
    </Dialog>
  )
}
