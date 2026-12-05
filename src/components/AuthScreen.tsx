import { useState, type FormEvent } from 'react'
import { ArrowRight, KeyRound, LockKeyhole, MessageCircleMore, ShieldCheck } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Spinner } from './Spinner'

export function AuthScreen({ onLogin }: { onLogin: (token: string) => Promise<void> }) {
  const [token, setToken] = useState('')
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const submit = async (event: FormEvent) => {
    event.preventDefault(); setPending(true); setError('')
    try { await onLogin(token) } catch (cause) { setError(cause instanceof Error ? cause.message : 'Неверный ключ') } finally { setPending(false) }
  }
  return <main className="auth-screen">
    <section className="auth-brand"><div className="brand-mark"><MessageCircleMore /></div><span className="brand-name">WAHA Desk</span><div className="auth-brand-copy"><div className="auth-eyebrow"><ShieldCheck size={16} /> Private operations console</div><h1>Все переписки.<br />Один спокойный экран.</h1><p>Серверы, сессии и сообщения WAHA Core — без передачи ключей в браузер.</p></div><small>Self-hosted · WAHA Core compatible</small></section>
    <section className="auth-form-side"><form onSubmit={submit} className="auth-form"><div className="dialog-symbol"><LockKeyhole /></div><h2>Вход в рабочее пространство</h2><p>Введите <code>APP_ACCESS_TOKEN</code> из файла <code>.env</code>.</p><label htmlFor="access-token">Ключ доступа</label><div className="input-with-icon"><KeyRound /><Input id="access-token" type="password" value={token} onChange={(e) => setToken(e.target.value)} autoFocus required autoComplete="current-password" /></div>{error && <div role="alert" className="form-error">{error}</div>}<Button type="submit" className="w-full" disabled={pending}>{pending ? <Spinner /> : <ArrowRight />}Войти</Button><small>Ключ сохраняется только до закрытия вкладки.</small></form></section>
  </main>
}
