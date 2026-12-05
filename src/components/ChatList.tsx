import { useEffect, useMemo, useRef, useState } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { ArrowLeft, CheckCheck, File, Image, MessageSquarePlus, Mic, RefreshCw, Search } from 'lucide-react'
import type { Chat, WahaSession } from '@/types'
import { formatChatTime } from '@/lib/format'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { ProtectedImage } from './ProtectedImage'
import { Spinner } from './Spinner'

interface Props {
  session: WahaSession | null
  chats: Chat[]
  selectedChatId: string | null
  loading: boolean
  loadingMore: boolean
  hasMore: boolean
  error: string | null
  onChat: (id: string) => void
  onLoadMore: () => void
  onRefresh: () => void
  onNewChat: () => void
  onBack: () => void
}

function preview(chat: Chat) {
  const message = chat.lastMessage
  if (!message) return 'Нет сообщений'
  if (message.body) return message.body
  if (message.location) return `Геолокация: ${message.location.title || message.location.description || 'открыть на карте'}`
  if (message.contacts?.length) return `Контакт: ${message.contacts.map((contact) => contact.name).join(', ')}`
  if (message.poll) return `Опрос: ${message.poll.question}`
  if (message.event) return `Мероприятие: ${message.event.name}`
  if (message.media?.mimetype?.startsWith('image/')) return 'Изображение'
  if (message.media?.mimetype?.startsWith('audio/')) return 'Голосовое сообщение'
  if (message.hasMedia) return message.media?.filename || 'Вложение'
  return 'Сообщение'
}

export function ChatList(props: Props) {
  const [search, setSearch] = useState('')
  const [unreadOnly, setUnreadOnly] = useState(false)
  const scrollRef = useRef<HTMLDivElement>(null)
  const previousSelected = useRef<string | null>(null)
  const filtered = useMemo(() => props.chats.filter((chat) => {
    if (unreadOnly && !chat.unreadCount) return false
    return `${chat.name} ${chat.id} ${chat.lastMessage?.body ?? ''}`.toLowerCase().includes(search.toLowerCase())
  }), [props.chats, search, unreadOnly])
  const count = filtered.length + (props.hasMore && !search && !unreadOnly ? 1 : 0)
  const virtualizer = useVirtualizer({ count, getScrollElement: () => scrollRef.current, estimateSize: () => 77, overscan: 10 })

  useEffect(() => {
    if (previousSelected.current === props.selectedChatId) return
    previousSelected.current = props.selectedChatId
    const index = filtered.findIndex((chat) => chat.id === props.selectedChatId)
    if (index >= 0) virtualizer.scrollToIndex(index, { align: 'auto' })
  }, [filtered, props.selectedChatId, virtualizer])

  return (
    <section className="chat-list-panel" aria-label="Список чатов">
      <div className="chat-list-header">
        <Button variant="ghost" size="icon" className="mobile-back" onClick={props.onBack} aria-label="К списку сессий"><ArrowLeft /></Button>
        <div className="min-w-0 flex-1"><h1>Чаты</h1><p>{props.session ? `${props.session.name} · ${props.session.me?.pushName || 'WAHA Core'}` : 'Выберите сессию'}</p></div>
        <Button variant="ghost" size="icon" onClick={props.onRefresh} disabled={!props.session} aria-label="Обновить чаты"><RefreshCw size={18} /></Button>
        <Button variant="default" size="icon" className="new-chat-button" onClick={props.onNewChat} disabled={props.session?.status !== 'WORKING'} aria-label="Новый чат"><MessageSquarePlus size={19} /></Button>
      </div>
      <div className="chat-tools">
        <div className="panel-search"><Search size={16} /><input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Поиск по загруженным чатам" aria-label="Поиск чатов" /></div>
        <div className="chat-filter-row"><button className={cn(!unreadOnly && 'active')} onClick={() => setUnreadOnly(false)}>Все чаты</button><button className={cn(unreadOnly && 'active')} onClick={() => setUnreadOnly(true)}>Непрочитанные</button><span>{props.chats.length}{props.hasMore ? '+' : ''}</span></div>
      </div>
      <div className="chat-scroll" ref={scrollRef}>
        {props.loading ? <div className="list-state"><Spinner /><span>Загружаем чаты</span></div>
          : props.error ? <div className="list-state error-state"><span>{props.error}</span><Button variant="outline" size="sm" onClick={props.onRefresh}>Повторить</Button></div>
          : !props.session ? <div className="list-state"><span>Сначала выберите сессию</span></div>
          : filtered.length || props.hasMore ? <div style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
            {virtualizer.getVirtualItems().map((row) => {
              if (row.index >= filtered.length) return <div key="more" className="load-more-row" style={{ transform: `translateY(${row.start}px)` }}><Button variant="ghost" size="sm" onClick={props.onLoadMore} disabled={props.loadingMore}>{props.loadingMore ? <Spinner /> : null}Загрузить ещё</Button></div>
              const chat = filtered[row.index]
              const isMedia = chat.lastMessage?.hasMedia && !chat.lastMessage.body
              const Icon = chat.lastMessage?.media?.mimetype?.startsWith('audio/') ? Mic : chat.lastMessage?.media?.mimetype?.startsWith('image/') ? Image : File
              return <button key={chat.id} data-index={row.index} ref={virtualizer.measureElement} className={cn('chat-row', props.selectedChatId === chat.id && 'selected')} onClick={() => props.onChat(chat.id)}
                style={{ position: 'absolute', top: 0, left: 0, width: '100%', transform: `translateY(${row.start}px)` }}>
                <ProtectedImage src={chat.picture} name={chat.name} className="chat-avatar" />
                <span className="chat-row-main"><span className="chat-row-top"><span className="chat-name">{chat.name}</span><span className="chat-time">{formatChatTime(chat.timestamp)}</span></span>
                  <span className="chat-preview-line"><span className="chat-preview">{chat.lastMessage?.fromMe && <CheckCheck size={14} className="inline shrink-0 text-emerald-600" />}{isMedia && <Icon size={14} className="inline shrink-0" />}{preview(chat)}</span>{chat.unreadCount > 0 && <span className="unread-badge">{chat.unreadCount > 99 ? '99+' : chat.unreadCount}</span>}</span>
                </span>
              </button>
            })}
          </div>
          : <div className="list-state"><MessageSquarePlus size={28} /><strong>{search || unreadOnly ? 'Ничего не найдено' : 'Пока нет чатов'}</strong><span>{search ? 'Поиск работает по уже загруженным страницам' : 'Начните переписку по номеру телефона'}</span>{!search && !unreadOnly && <Button size="sm" onClick={props.onNewChat}>Новый чат</Button>}</div>}
      </div>
    </section>
  )
}
