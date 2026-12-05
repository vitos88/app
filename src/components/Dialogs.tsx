import { useEffect, useState, type FormEvent } from 'react'
import { Copy, KeyRound, Link2, MessageSquarePlus, Plus, QrCode, Server, ShieldCheck, Trash2 } from 'lucide-react'
import type { Connection, WahaSession } from '@/types'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { ProtectedImage } from './ProtectedImage'
import { Spinner } from './Spinner'

export interface ConnectionInput { label: string; baseUrl: string; apiKey: string; sessionName: string }

function DialogError({ message }: { message: string }) {
  return message ? <div role="alert" className="form-error">{message}</div> : null
}

export function ConnectDialog({ open, onOpenChange, onSubmit }: { open: boolean; onOpenChange: (open: boolean) => void; onSubmit: (input: ConnectionInput) => Promise<void> }) {
  const [form, setForm] = useState<ConnectionInput>({ label: 'Мой WAHA', baseUrl: 'http://localhost:3000', apiKey: '', sessionName: '' })
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const submit = async (event: FormEvent) => {
    event.preventDefault(); setPending(true); setError('')
    try { await onSubmit(form) } catch (cause) { setError(cause instanceof Error ? cause.message : 'Не удалось подключиться') } finally { setPending(false) }
  }
  const update = (key: keyof ConnectionInput, value: string) => setForm((current) => ({ ...current, [key]: value }))
  return <Dialog open={open} onOpenChange={(value) => !pending && onOpenChange(value)}>
    <DialogContent className="dialog-form">
      <DialogHeader><div className="dialog-symbol"><Server /></div><DialogTitle>Подключить WAHA Core</DialogTitle><DialogDescription>Адрес и API-ключ сохраняются на backend. Браузер не обращается к WAHA напрямую.</DialogDescription></DialogHeader>
      <form onSubmit={submit} className="space-y-4">
        <div><Label htmlFor="connection-label">Название сервера</Label><Input id="connection-label" value={form.label} onChange={(e) => update('label', e.target.value)} required maxLength={60} /></div>
        <div><Label htmlFor="connection-url">IP или URL сервера WAHA</Label><div className="input-with-icon"><Link2 /><Input id="connection-url" value={form.baseUrl} onChange={(e) => update('baseUrl', e.target.value)} placeholder="http://192.168.1.10:3000" required /></div><p className="field-hint">Укажите порт WAHA, обычно 3000.</p></div>
        <div><Label htmlFor="connection-key">WAHA API key <span className="font-normal text-muted-foreground">(если включён)</span></Label><div className="input-with-icon"><KeyRound /><Input id="connection-key" type="password" value={form.apiKey} onChange={(e) => update('apiKey', e.target.value)} placeholder="WHATSAPP_API_KEY" autoComplete="off" /></div></div>
        <div><Label htmlFor="connection-session">Сессия для быстрого открытия <span className="font-normal text-muted-foreground">(необязательно)</span></Label><Input id="connection-session" value={form.sessionName} onChange={(e) => update('sessionName', e.target.value)} placeholder="default" /></div>
        <DialogError message={error} />
        <Button type="submit" className="w-full" disabled={pending}>{pending ? <Spinner /> : <Plus />}Проверить и подключить</Button>
      </form>
    </DialogContent>
  </Dialog>
}

export function CreateSessionDialog({ open, initialName, onOpenChange, onSubmit }: { open: boolean; initialName: string; onOpenChange: (open: boolean) => void; onSubmit: (name: string) => Promise<void> }) {
  const [name, setName] = useState(initialName)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => { if (open) { setName(initialName); setError('') } }, [open, initialName])
  const submit = async (event: FormEvent) => {
    event.preventDefault(); setPending(true); setError('')
    try { await onSubmit(name) } catch (cause) { setError(cause instanceof Error ? cause.message : 'Ошибка создания') } finally { setPending(false) }
  }
  return <Dialog open={open} onOpenChange={onOpenChange}><DialogContent className="dialog-form"><DialogHeader><div className="dialog-symbol"><MessageSquarePlus /></div><DialogTitle>Новая сессия</DialogTitle><DialogDescription>WAHA создаст и запустит сессию. После этого отсканируйте QR в WhatsApp.</DialogDescription></DialogHeader><form onSubmit={submit} className="space-y-4"><div><Label htmlFor="new-session-name">Название сессии</Label><Input id="new-session-name" value={name} onChange={(e) => setName(e.target.value)} pattern="[a-zA-Z0-9_\-]{1,64}" placeholder="sales_01" required /><p className="field-hint">Латиница, цифры, дефис и подчёркивание.</p></div><DialogError message={error} /><Button className="w-full" disabled={pending}>{pending ? <Spinner /> : <Plus />}Создать и показать QR</Button></form></DialogContent></Dialog>
}

export function NewChatDialog({ open, onOpenChange, onSubmit }: { open: boolean; onOpenChange: (open: boolean) => void; onSubmit: (phone: string, text: string) => Promise<void> }) {
  const [phone, setPhone] = useState('')
  const [text, setText] = useState('')
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const submit = async (event: FormEvent) => {
    event.preventDefault(); setPending(true); setError('')
    try { await onSubmit(phone, text); setPhone(''); setText('') } catch (cause) { setError(cause instanceof Error ? cause.message : 'Не удалось отправить') } finally { setPending(false) }
  }
  return <Dialog open={open} onOpenChange={onOpenChange}><DialogContent className="dialog-form"><DialogHeader><div className="dialog-symbol"><MessageSquarePlus /></div><DialogTitle>Новый чат</DialogTitle><DialogDescription>Номер в международном формате. Первое сообщение создаст чат в WhatsApp.</DialogDescription></DialogHeader><form onSubmit={submit} className="space-y-4"><div><Label htmlFor="new-chat-phone">Номер телефона</Label><Input id="new-chat-phone" value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="+79001234567" required /></div><div><Label htmlFor="new-chat-text">Первое сообщение</Label><textarea id="new-chat-text" className="dialog-textarea" value={text} onChange={(e) => setText(e.target.value)} placeholder="Здравствуйте!" required maxLength={16000} /></div><DialogError message={error} /><Button className="w-full" disabled={pending}>{pending ? <Spinner /> : <MessageSquarePlus />}Отправить и открыть чат</Button></form></DialogContent></Dialog>
}

export function QrDialog({ open, session, connectionId, onOpenChange, onPairingCode }: { open: boolean; session: WahaSession | null; connectionId: string | null; onOpenChange: (open: boolean) => void; onPairingCode: (phone: string) => Promise<string> }) {
  const [revision, setRevision] = useState(0)
  const [phone, setPhone] = useState('')
  const [code, setCode] = useState('')
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)
  useEffect(() => { if (!open || session?.status !== 'SCAN_QR_CODE') return; const timer = setInterval(() => setRevision((value) => value + 1), 15_000); return () => clearInterval(timer) }, [open, session?.status])
  useEffect(() => { if (open) { setCode(''); setError(''); setRevision(0) } }, [open, session?.name])
  const source = session && connectionId ? `/api/connections/${connectionId}/sessions/${encodeURIComponent(session.name)}/qr?revision=${revision}` : null
  const pairing = async (event: FormEvent) => {
    event.preventDefault(); setPending(true); setError(''); setCode('')
    try { setCode(await onPairingCode(phone.replace(/\D/g, ''))) } catch (cause) { setError(cause instanceof Error ? cause.message : 'Код недоступен') } finally { setPending(false) }
  }
  return <Dialog open={open} onOpenChange={onOpenChange}><DialogContent className="qr-dialog"><DialogHeader><DialogTitle>Привязка {session?.name}</DialogTitle><DialogDescription>WhatsApp → Связанные устройства → Привязка устройства.</DialogDescription></DialogHeader>
    {session?.status === 'WORKING' ? <div className="qr-working"><ShieldCheck size={38} /><strong>Сессия уже привязана</strong><span>{session.me?.pushName} {session.me?.id}</span></div>
      : <><div className="qr-frame">{source && <ProtectedImage key={source} src={source} name="QR" className="qr-image" />}<div className="qr-corner"><QrCode /></div></div><p className="qr-note">QR обновляется каждые 15 секунд. Не отправляйте его другим людям.</p><div className="pairing-divider"><span>или привязка по номеру</span></div><form onSubmit={pairing} className="flex gap-2"><Input value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="79001234567" aria-label="Номер для кода привязки" required /><Button type="submit" disabled={pending}>{pending ? <Spinner /> : 'Получить код'}</Button></form>{code && <div className="pairing-code" role="status">{code}</div>}<DialogError message={error} /></>}
    </DialogContent></Dialog>
}

export function SettingsDialog({ open, connection, webhookUrl, onOpenChange, onRemove }: { open: boolean; connection: Connection | null; webhookUrl: string | null; onOpenChange: (open: boolean) => void; onRemove: () => Promise<void> }) {
  const [confirming, setConfirming] = useState(false)
  const [copied, setCopied] = useState(false)
  const endpoint = webhookUrl && connection ? `${webhookUrl}/api/webhooks/waha/${connection.id}` : null
  const copy = async () => { if (!endpoint) return; await navigator.clipboard.writeText(endpoint); setCopied(true); setTimeout(() => setCopied(false), 1500) }
  return <Dialog open={open} onOpenChange={(value) => { if (!value) setConfirming(false); onOpenChange(value) }}><DialogContent className="dialog-form"><DialogHeader><DialogTitle>Настройки подключения</DialogTitle><DialogDescription>Параметры backend и доставки событий.</DialogDescription></DialogHeader>
    {connection ? <div className="settings-details"><div><span>Сервер</span><strong>{connection.label}</strong></div><div><span>Адрес WAHA</span><code>{connection.baseUrl}</code></div><div><span>Webhook для новых сессий</span><strong className={webhookUrl ? 'text-emerald-700' : 'text-amber-700'}>{webhookUrl ? 'Настроен' : 'Не настроен'}</strong></div>{endpoint && <div><span>Per-session webhook для этого подключения</span><div className="copy-field"><code>{endpoint}</code><Button size="icon" variant="ghost" onClick={copy} aria-label="Скопировать webhook"><Copy size={16} /></Button></div>{copied && <small className="text-emerald-700">Скопировано</small>}</div>}<p className="settings-note">Для одного сервера можно задать общий WHATSAPP_HOOK_URL={webhookUrl}/api/webhooks/waha, WHATSAPP_HOOK_EVENTS=message,message.any,message.ack,session.status и WHATSAPP_HOOK_HMAC_KEY. При нескольких серверах используйте показанный per-session URL с ID подключения.</p>
      {!confirming ? <Button variant="outline" className="text-red-600" onClick={() => setConfirming(true)}><Trash2 />Удалить подключение из WAHA Desk</Button> : <div className="remove-confirm"><p>Удалить только сохранённый адрес и ключ? Сессии в WAHA не будут удалены.</p><div className="flex gap-2"><Button variant="outline" onClick={() => setConfirming(false)}>Отмена</Button><Button variant="destructive" onClick={onRemove}>Да, удалить</Button></div></div>}
    </div> : <p className="text-sm text-muted-foreground">Сначала добавьте подключение.</p>}
  </DialogContent></Dialog>
}
