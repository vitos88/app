import { useEffect, useMemo, useRef, useState, type ClipboardEvent, type DragEvent, type KeyboardEvent } from 'react'
import { ArrowLeft, BarChart3, CalendarDays, Check, CheckCheck, Clock3, Download, ExternalLink, File, Image as ImageIcon, MapPin, MessageCircle, Paperclip, Phone, RefreshCw, Reply, Search, Send, Smile, SmilePlus, UserRound, Users, X } from 'lucide-react'
import type { Chat, ChatPresence, Message, WahaSession } from '@/types'
import { apiBlob } from '@/lib/api'
import { formatDay, formatPresence, formatTime, phoneFromId } from '@/lib/format'
import { cn } from '@/lib/utils'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { EmojiPicker } from './EmojiPicker'
import { ProtectedImage } from './ProtectedImage'
import { Spinner } from './Spinner'

interface SendInput { text: string; file: File | null; replyTo?: string }
interface Props {
  chat: Chat | null
  session: WahaSession | null
  presence: ChatPresence | null
  messages: Message[]
  loading: boolean
  loadingMore: boolean
  hasMore: boolean
  sending: boolean
  onBack: () => void
  onLoadMore: () => void
  onRefresh: () => void
  onSend: (input: SendInput) => Promise<void>
  onReact: (messageId: string, reaction: string) => Promise<void>
}

function LocationView({ location }: { location: NonNullable<Message['location']> }) {
  const coordinates = `${location.latitude},${location.longitude}`
  const href = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(coordinates)}`
  return <a className="location-message" href={href} target="_blank" rel="noreferrer" aria-label={`Открыть геолокацию ${location.title || location.description || coordinates} на карте`}>
    <span className="location-map" aria-hidden="true"><MapPin size={28} /></span>
    <span className="special-message-content">
      <strong>{location.title || location.description || 'Геолокация'}</strong>
      {location.title && location.description && <small>{location.description}</small>}
      <small>{location.latitude.toFixed(6)}, {location.longitude.toFixed(6)}</small>
      <span className="special-message-link">Открыть на карте <ExternalLink size={13} /></span>
    </span>
  </a>
}

function ContactsView({ contacts }: { contacts: Message['contacts'] }) {
  return <div className="contact-list">{contacts.map((contact, index) => {
    const phoneHref = contact.phone?.replace(/[^+\d]/g, '')
    return <div className="contact-message" key={`${contact.name}-${contact.phone || index}`}>
      <span className="contact-icon" aria-hidden="true"><UserRound size={23} /></span>
      <span className="special-message-content">
        <strong>{contact.name}</strong>
        {contact.organization && <small>{contact.organization}</small>}
        {contact.phone && (phoneHref ? <a className="contact-phone" href={`tel:${phoneHref}`}><Phone size={13} />{contact.phone}</a> : <small>{contact.phone}</small>)}
      </span>
    </div>
  })}</div>
}

function PollView({ poll }: { poll: NonNullable<Message['poll']> }) {
  return <section className="poll-message" aria-label={`Опрос: ${poll.question}`}>
    <div className="special-message-heading">
      <BarChart3 size={20} aria-hidden="true" />
      <div><strong>{poll.question}</strong><small>{poll.multipleAnswers ? 'Можно выбрать несколько вариантов' : 'Выберите один вариант'}</small></div>
    </div>
    <ul className="poll-options">{poll.options.map((option, index) => <li key={`${option.name}-${index}`}>
      <span className="poll-option-marker" aria-hidden="true" />
      <span>{option.name}</span>
      {option.votes !== undefined && <span className="poll-votes" aria-label={`Голосов: ${option.votes}`}>{option.votes}</span>}
    </li>)}</ul>
    {poll.endTime && <small className="poll-deadline">Завершение: {formatEventDate(poll.endTime)}</small>}
  </section>
}

function formatEventDate(timestamp: number) {
  return new Intl.DateTimeFormat('ru', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' }).format(new Date(timestamp * 1000))
}

function eventRange(event: NonNullable<Message['event']>) {
  if (!event.startTime) return 'Время не указано'
  const start = formatEventDate(event.startTime)
  if (!event.endTime) return start
  const startDate = new Date(event.startTime * 1000)
  const endDate = new Date(event.endTime * 1000)
  return startDate.toDateString() === endDate.toDateString()
    ? `${start} – ${formatTime(event.endTime)}`
    : `${start} – ${formatEventDate(event.endTime)}`
}

function EventView({ event }: { event: NonNullable<Message['event']> }) {
  return <section className="event-message" aria-label={`Мероприятие: ${event.name}`}>
    <div className="special-message-heading">
      <CalendarDays size={21} aria-hidden="true" />
      <div><strong>{event.name}</strong><small>{eventRange(event)}</small></div>
    </div>
    {event.isCanceled && <span className="event-canceled">Отменено</span>}
    {event.description && <p className="event-description">{event.description}</p>}
    <div className="event-details">
      {event.location && <span><MapPin size={14} aria-hidden="true" />{event.location}</span>}
      {event.goingCount !== undefined && <span><Users size={14} aria-hidden="true" />Идут: {event.goingCount}</span>}
      {event.extraGuestsAllowed && <span><Users size={14} aria-hidden="true" />Можно прийти с гостями</span>}
    </div>
  </section>
}

function messageLabel(message: Message) {
  if (message.body) return message.body
  if (message.location) return `Геолокация: ${message.location.title || message.location.description || 'открыть на карте'}`
  if (message.contacts.length) return `Контакт: ${message.contacts.map((contact) => contact.name).join(', ')}`
  if (message.poll) return `Опрос: ${message.poll.question} ${message.poll.options.map((option) => option.name).join(' ')}`
  if (message.event) return `Мероприятие: ${message.event.name} ${message.event.description ?? ''} ${message.event.location ?? ''}`
  return message.hasMedia ? 'Вложение' : 'Сообщение'
}

// URL медиа, которые уже не удалось скачать: не дёргаем сеть повторно
// при каждом открытии чата, сразу показываем «Файл недоступен».
// Клик по кнопке повторяет попытку — сервер или сеть могли починиться.
const failedMediaUrls = new Set<string>()

function MediaView({ message }: { message: Message }) {
  const media = message.media
  const source = media?.url
  const skipFetch = !source || Boolean(media.error) || failedMediaUrls.has(source)
  const [url, setUrl] = useState('')
  const [loading, setLoading] = useState(() => !skipFetch)
  const [previewOpen, setPreviewOpen] = useState(false)
  const [loadError, setLoadError] = useState(() => skipFetch && Boolean(source) && !media?.error)
  const [playbackError, setPlaybackError] = useState(false)

  useEffect(() => {
    if (skipFetch) return
    let active = true
    let objectUrl = ''
    apiBlob(source).then((blob) => {
      if (!active) return
      objectUrl = URL.createObjectURL(blob)
      setUrl(objectUrl)
    }).catch((error) => {
      failedMediaUrls.add(source)
      // Причина сбоя — только в консоль браузера: интерфейс показывает
      // нейтральную кнопку, без сырых ошибок WAHA в переписке.
      console.warn('waha-desk: не удалось скачать медиа', source, error)
      if (active) setLoadError(true)
    }).finally(() => active && setLoading(false))
    return () => { active = false; if (objectUrl) URL.revokeObjectURL(objectUrl) }
  }, [source, skipFetch])

  if (!media) return null
  const filename = media.filename || `waha-${message.id.slice(-12)}`
  const retry = () => {
    if (!source || loading) return
    failedMediaUrls.delete(source)
    setUrl('')
    setLoadError(false)
    setPlaybackError(false)
    setLoading(true)
  }
  const download = async () => {
    if (!source) return
    try {
      const blob = await apiBlob(source)
      const href = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = href
      anchor.download = filename
      anchor.click()
      setTimeout(() => URL.revokeObjectURL(href), 1000)
    } catch {
      toast.error('Не удалось скачать вложение')
    }
  }
  const downloadButton = <button type="button" className="media-download" onClick={() => void download()} aria-label={`Скачать ${filename}`} title="Скачать файл"><Download size={16} /><span>Скачать</span></button>
  const mediaStatus = <div className="media-status" role={loadError || playbackError ? 'alert' : undefined}>{loadError ? 'Не удалось загрузить вложение' : playbackError ? 'Браузер не поддерживает этот формат. Скачайте файл, чтобы открыть его.' : <Spinner />}</div>

  if (!source || media.error || failedMediaUrls.has(source)) {
    const label = !source ? 'Медиа не скачано WAHA' : (media.error || 'Файл недоступен')
    // Повторить загрузку можно только после сбоя скачивания: если файла нет
    // на стороне WAHA (media.error или пустой url) — кнопка остаётся неактивной.
    return <button type="button" className="media-unavailable" disabled={!source || Boolean(media.error)} onClick={retry} title={!source || media.error ? label : 'Файл недоступен — нажмите, чтобы повторить'}><File size={18} />{label}</button>
  }
  if (media.mimetype?.startsWith('image/')) return <div className="image-message-wrap">
    <button type="button" className="image-message" onClick={() => setPreviewOpen(true)} disabled={!url || loadError} title="Открыть изображение" aria-label="Открыть изображение">
      {url ? <img src={url} alt={filename} /> : mediaStatus}
    </button>
    {loadError && downloadButton}
    <Dialog open={previewOpen && Boolean(url)} onOpenChange={setPreviewOpen}>
      <DialogContent className="media-preview-dialog">
        <DialogHeader><DialogTitle>{filename}</DialogTitle><DialogDescription>Нажмите Escape или крестик, чтобы закрыть просмотр.</DialogDescription></DialogHeader>
        <div className="media-preview-stage">{url && <img src={url} alt={filename} />}</div>
        <DialogFooter><Button type="button" variant="outline" onClick={() => void download()}><Download size={17} />Скачать изображение</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  </div>
  if (media.mimetype?.startsWith('audio/')) return <div className="audio-message">
    {url && !loadError && !playbackError ? <audio controls preload="metadata" src={url} onError={() => setPlaybackError(true)}>Ваш браузер не поддерживает аудиоплеер.</audio> : mediaStatus}
    {downloadButton}
  </div>
  if (media.mimetype?.startsWith('video/')) return <div className="video-message">
    {url && !loadError && !playbackError ? <video controls playsInline preload="metadata" src={url} onError={() => setPlaybackError(true)}>Ваш браузер не поддерживает видеоплеер.</video> : mediaStatus}
    {downloadButton}
  </div>
  return <button type="button" className="file-message" onClick={() => void download()}><span><File size={22} /></span><span className="min-w-0 text-left"><strong>{filename}</strong><small>{media.mimetype || 'Файл'}{loading ? ' · загрузка' : ''}</small></span><Download size={17} /></button>
}

function Ack({ message }: { message: Message }) {
  if (!message.fromMe) return null
  if (message.ack < 0) return <span className="ack-error">Ошибка</span>
  if (message.ack === 0) return <Clock3 size={13} />
  if (message.ack === 1) return <Check size={14} />
  return <CheckCheck size={14} className={cn(message.ack >= 3 && 'text-sky-500')} />
}

const quickReactions = ['👍', '❤️', '😂', '😮', '😢', '🙏']

function ReactionPicker({ message, disabled, onReact }: { message: Message; disabled: boolean; onReact: Props['onReact'] }) {
  const [open, setOpen] = useState(false)
  const [pending, setPending] = useState(false)
  const choose = async (emoji: string) => {
    if (pending) return
    setPending(true)
    try {
      const ownReaction = message.reactions?.find((reaction) => reaction.fromMe)
      await onReact(message.id, ownReaction?.text === emoji ? '' : emoji)
      setOpen(false)
    } catch {
      // Ошибка уже показана в уведомлении; оставляем выбор открытым для повтора.
    } finally {
      setPending(false)
    }
  }
  return <Popover open={open} onOpenChange={setOpen}>
    <PopoverTrigger asChild><button type="button" className="reaction-button" disabled={disabled || pending} aria-label="Поставить реакцию" title="Поставить реакцию"><SmilePlus size={15} /></button></PopoverTrigger>
    <PopoverContent side="top" align="end" className="emoji-popover">
      <div className="quick-reactions" aria-label="Быстрые реакции">{quickReactions.map((emoji) => <button type="button" key={emoji} disabled={pending} onClick={() => void choose(emoji)} aria-label={`Поставить реакцию ${emoji}`}>{emoji}</button>)}</div>
      <EmojiPicker onSelect={(emoji) => void choose(emoji)} />
    </PopoverContent>
  </Popover>
}

function ReactionList({ message, disabled, onReact }: { message: Message; disabled: boolean; onReact: Props['onReact'] }) {
  const groups = useMemo(() => {
    const result = new Map<string, { text: string; count: number; mine: boolean; authors: string[] }>()
    for (const reaction of message.reactions ?? []) {
      if (!reaction.text) continue
      const group = result.get(reaction.text) ?? { text: reaction.text, count: 0, mine: false, authors: [] }
      group.count += 1
      group.mine ||= reaction.fromMe
      group.authors.push(reaction.fromMe ? 'Вы' : phoneFromId(reaction.senderId ?? '') || 'Участник')
      result.set(reaction.text, group)
    }
    return [...result.values()]
  }, [message.reactions])
  if (!groups.length) return null
  return <div className="message-reactions" aria-label="Реакции на сообщение">{groups.map((group) => <button
    type="button"
    key={group.text}
    className={cn('reaction-chip', group.mine && 'mine')}
    disabled={disabled}
    title={group.authors.join(', ')}
    aria-label={`${group.mine ? 'Убрать' : 'Поставить'} реакцию ${group.text}, ${group.count}`}
    onClick={() => void onReact(message.id, group.mine ? '' : group.text).catch(() => undefined)}
  ><span aria-hidden="true">{group.text}</span><span>{group.count}</span></button>)}</div>
}

export function Conversation(props: Props) {
  const [text, setText] = useState('')
  const [file, setFile] = useState<File | null>(null)
  const [reply, setReply] = useState<Message | null>(null)
  const [searchOpen, setSearchOpen] = useState(false)
  const [search, setSearch] = useState('')
  const [dragging, setDragging] = useState(false)
  const [emojiOpen, setEmojiOpen] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const messages = useMemo(() => props.messages.filter((message) => !search || messageLabel(message).toLowerCase().includes(search.toLowerCase())).sort((a, b) => a.timestamp - b.timestamp), [props.messages, search])

  useEffect(() => {
    const element = scrollRef.current
    if (element && !search) element.scrollTo({ top: element.scrollHeight, behavior: 'smooth' })
  }, [props.chat?.id, props.messages.length, search])

  const chooseFile = (selected?: File) => {
    if (!selected) return
    if (selected.size > 15 * 1024 * 1024) { toast.error('Файл больше 15 МБ. Лимит меняется в MAX_UPLOAD_MB.'); return }
    setFile(selected)
    textareaRef.current?.focus()
  }
  const insertEmoji = (emoji: string) => {
    const input = textareaRef.current
    const start = input?.selectionStart ?? text.length
    const end = input?.selectionEnd ?? text.length
    setText(`${text.slice(0, start)}${emoji}${text.slice(end)}`)
    setEmojiOpen(false)
    requestAnimationFrame(() => {
      if (!input) return
      input.focus()
      input.setSelectionRange(start + emoji.length, start + emoji.length)
      input.style.height = 'auto'
      input.style.height = `${Math.min(input.scrollHeight, 132)}px`
    })
  }
  const send = async () => {
    if ((!text.trim() && !file) || props.sending || props.session?.status !== 'WORKING') return
    await props.onSend({ text: text.trim(), file, replyTo: reply?.id })
    setText('')
    setFile(null)
    setReply(null)
    if (textareaRef.current) textareaRef.current.style.height = 'auto'
  }
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); void send() }
  }
  const onDrop = (event: DragEvent) => {
    event.preventDefault(); setDragging(false); chooseFile(event.dataTransfer.files[0])
  }

  if (!props.chat) return <main className="conversation-panel"><div className="conversation-empty"><div className="empty-icon"><MessageCircle size={34} /></div><h2>Ваша рабочая переписка</h2><p>Выберите чат или начните новый. Сообщения приходят через защищённые webhook-события WAHA.</p></div></main>

  let previousDay = ''
  return (
    <main className={cn('conversation-panel', dragging && 'dragging')} onDragOver={(event) => { event.preventDefault(); setDragging(true) }} onDragLeave={() => setDragging(false)} onDrop={onDrop}>
      <header className="conversation-header">
        <Button variant="ghost" size="icon" className="mobile-back" onClick={props.onBack} aria-label="К списку чатов"><ArrowLeft /></Button>
        <ProtectedImage src={props.chat.picture} name={props.chat.name} className="conversation-avatar" />
        <div className="min-w-0 flex-1"><h2>{props.chat.name}</h2><p>{phoneFromId(props.chat.id)}{props.chat.id.includes('@g.us') ? ' · группа' : ''}{!props.chat.id.includes('@g.us') && formatPresence(props.presence, props.chat.id) && <span className="presence-label" aria-live="polite"> · {formatPresence(props.presence, props.chat.id)}</span>}</p></div>
        {searchOpen && <div className="message-search"><Search size={15} /><input autoFocus value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Поиск в переписке" aria-label="Поиск сообщений" /><button onClick={() => { setSearchOpen(false); setSearch('') }} aria-label="Закрыть поиск"><X size={15} /></button></div>}
        {!searchOpen && <Button variant="ghost" size="icon" onClick={() => setSearchOpen(true)} aria-label="Поиск в переписке"><Search size={19} /></Button>}
        <Button variant="ghost" size="icon" onClick={props.onRefresh} aria-label="Обновить сообщения"><RefreshCw size={18} /></Button>
      </header>
      {props.session?.status !== 'WORKING' && <div className="session-warning">Сессия {props.session?.status}: отправка сообщений недоступна.</div>}
      <div className="messages-scroll" ref={scrollRef}>
        <div className="messages-inner">
          {props.hasMore && !search && <div className="older-messages"><Button variant="outline" size="sm" onClick={props.onLoadMore} disabled={props.loadingMore}>{props.loadingMore ? <Spinner /> : <RefreshCw size={14} />}Загрузить предыдущие</Button></div>}
          {props.loading ? <div className="list-state"><Spinner /><span>Загружаем сообщения</span></div>
            : messages.length ? messages.map((message) => {
              const day = formatDay(message.timestamp)
              const showDay = day !== previousDay
              previousDay = day
              return <div key={message.id}>
                {showDay && <div className="date-separator"><span>{day}</span></div>}
                <div className={cn('message-line', message.fromMe ? 'outgoing' : 'incoming')}>
                  <article className="message-bubble">
                    {message.participant && props.chat?.id.includes('@g.us') && !message.fromMe && <div className="message-author">{phoneFromId(message.participant)}</div>}
                    {message.replyTo && <div className="quoted-message"><strong>Ответ на сообщение</strong><span>{message.replyTo.body || 'Вложение'}</span></div>}
                    {/* key: при смене URL медиа после рефетча (WAHA отдала новый
                        адрес или докачала файл) состояние загрузки стартует заново —
                        иначе старый loadError навсегда блокирует кнопку открытия. */}
                    {message.hasMedia && <MediaView key={`${message.id}:${message.media?.url ?? 'none'}`} message={message} />}
                    {message.location && <LocationView location={message.location} />}
                    {message.contacts.length > 0 && <ContactsView contacts={message.contacts} />}
                    {message.poll && <PollView poll={message.poll} />}
                    {message.event && <EventView event={message.event} />}
                    {message.body && <p className="message-text">{message.body}</p>}
                    {!message.body && !message.hasMedia && !message.location && !message.contacts.length && !message.poll && !message.event && <p className="message-text unsupported-message">{message.type ? `Сообщение типа «${message.type}» пока не поддерживается` : 'Пустое сообщение'}</p>}
                    <div className="message-meta"><span>{formatTime(message.timestamp)}</span><Ack message={message} /></div>
                    <ReactionList message={message} disabled={props.session?.status !== 'WORKING'} onReact={props.onReact} />
                    <div className="message-actions">
                      <ReactionPicker message={message} disabled={props.session?.status !== 'WORKING'} onReact={props.onReact} />
                      <button type="button" className="reply-button" onClick={() => { setReply(message); textareaRef.current?.focus() }} aria-label="Ответить" title="Ответить"><Reply size={15} /></button>
                    </div>
                  </article>
                </div>
              </div>
            }) : <div className="list-state"><ImageIcon size={28} /><strong>{search ? 'Совпадений нет' : 'Сообщений пока нет'}</strong><span>{search ? 'Измените поисковый запрос' : 'Напишите первое сообщение'}</span></div>}
        </div>
      </div>
      {dragging && <div className="drop-overlay"><Paperclip size={28} />Отпустите файл, чтобы прикрепить</div>}
      <footer className="composer-wrap">
        {reply && <div className="reply-preview"><Reply size={17} /><div><strong>Ответ</strong><span>{messageLabel(reply)}</span></div><button onClick={() => setReply(null)} aria-label="Отменить ответ"><X size={17} /></button></div>}
        {file && <div className="attachment-preview"><Paperclip size={16} /><span>{file.name}</span><small>{(file.size / 1024 / 1024).toFixed(1)} МБ</small><button onClick={() => setFile(null)} aria-label="Удалить вложение"><X size={16} /></button></div>}
        <div className="composer">
          <input ref={fileRef} type="file" className="hidden" onChange={(event) => { chooseFile(event.target.files?.[0]); event.target.value = '' }} />
          <Button variant="ghost" size="icon" onClick={() => fileRef.current?.click()} disabled={props.session?.status !== 'WORKING'} aria-label="Прикрепить файл"><Paperclip size={21} /></Button>
          <Popover open={emojiOpen} onOpenChange={setEmojiOpen}>
            <PopoverTrigger asChild><Button variant="ghost" size="icon" disabled={props.session?.status !== 'WORKING'} aria-label="Добавить эмодзи"><Smile size={21} /></Button></PopoverTrigger>
            <PopoverContent side="top" align="start" className="emoji-popover"><EmojiPicker onSelect={insertEmoji} /></PopoverContent>
          </Popover>
          <textarea ref={textareaRef} rows={1} value={text} onChange={(event) => { setText(event.target.value); event.target.style.height = 'auto'; event.target.style.height = `${Math.min(event.target.scrollHeight, 132)}px` }} onKeyDown={onKeyDown} onPaste={(event: ClipboardEvent) => chooseFile(event.clipboardData.files[0])} placeholder={file ? 'Подпись к файлу' : 'Сообщение'} aria-label="Текст сообщения" disabled={props.session?.status !== 'WORKING'} />
          <span className="enter-hint">Enter — отправить</span>
          <Button size="icon" className="send-button" onClick={() => void send()} disabled={(!text.trim() && !file) || props.sending || props.session?.status !== 'WORKING'} aria-label="Отправить">{props.sending ? <Spinner /> : <Send size={19} />}</Button>
        </div>
      </footer>
    </main>
  )
}
