import { useEffect, useMemo, useRef, useState } from 'react'
import { QueryClient, QueryClientProvider, useInfiniteQuery, useQuery, useQueryClient, type InfiniteData } from '@tanstack/react-query'
import { MessageCircleMore } from 'lucide-react'
import { Toaster, toast } from 'sonner'
import { api, getAccessToken, setAccessToken } from '@/lib/api'
import { messagePreview, normalizePhone, phoneFromId, truncatePreview } from '@/lib/format'
import { applyReaction } from '@/lib/reactions'
import type { Chat, ChatPresence, Connection, Message, MessageReaction, WahaSession } from '@/types'
import { useRealtime } from '@/hooks/useRealtime'
import { SessionPanel } from '@/components/SessionPanel'
import { ChatList } from '@/components/ChatList'
import { Conversation } from '@/components/Conversation'
import { AuthScreen } from '@/components/AuthScreen'
import { ConnectDialog, CreateSessionDialog, NewChatDialog, QrDialog, SettingsDialog, type ConnectionInput } from '@/components/Dialogs'
import { Spinner } from '@/components/Spinner'

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: 1, staleTime: 20_000, refetchOnWindowFocus: false } } })

function Workspace() {
  const client = useQueryClient()
  const [authenticated, setAuthenticated] = useState(Boolean(getAccessToken()))
  const [connectionId, setConnectionId] = useState<string | null>(() => localStorage.getItem('waha-connection'))
  const [sessionName, setSessionName] = useState<string | null>(() => localStorage.getItem('waha-session'))
  const [chatId, setChatId] = useState<string | null>(null)
  const [mobileView, setMobileView] = useState<'sessions' | 'chats' | 'conversation'>('sessions')
  const [connectOpen, setConnectOpen] = useState(false)
  const [createOpen, setCreateOpen] = useState(false)
  const [createName, setCreateName] = useState('')
  const [newChatOpen, setNewChatOpen] = useState(false)
  const [qrOpen, setQrOpen] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [sending, setSending] = useState(false)
  // Локальный счётчик — только для мгновенной пометки до рефетча. Базовая истина —
  // серверный счётчик (data/unread.json): WAHA в chats/overview почти всегда
  // отдаёт unreadCount=0, поэтому пометка «новое» живёт на сервере, выживает при
  // перезагрузке страницы и сбрасывается только при открытии чата (sendSeen) или
  // ответе из любого клиента (в том числе с телефона).
  const [localUnread, setLocalUnread] = useState<Record<string, number>>({})
  const markReadTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const connectionsQuery = useQuery({ queryKey: ['connections'], queryFn: () => api<Connection[]>('/api/connections'), enabled: authenticated })
  const configQuery = useQuery({ queryKey: ['config'], queryFn: () => api<{ webhookUrl: string | null; maxUploadMb: number }>('/api/config'), enabled: authenticated })
  const connections = useMemo(() => connectionsQuery.data ?? [], [connectionsQuery.data])
  const connection = connections.find((item) => item.id === connectionId) ?? null

  useEffect(() => {
    const handler = () => { setAuthenticated(false); setAccessToken('') }
    window.addEventListener('waha-auth-required', handler)
    return () => window.removeEventListener('waha-auth-required', handler)
  }, [])
  useEffect(() => {
    if (!authenticated || !connectionsQuery.isSuccess) return
    if (!connections.length) { setConnectionId(null); setConnectOpen(true); return }
    if (!connections.some((item) => item.id === connectionId)) setConnectionId(connections[0].id)
  }, [authenticated, connectionsQuery.isSuccess, connections, connectionId])
  useEffect(() => { if (connectionId) localStorage.setItem('waha-connection', connectionId); else localStorage.removeItem('waha-connection') }, [connectionId])
  useEffect(() => { if (sessionName) localStorage.setItem('waha-session', sessionName); else localStorage.removeItem('waha-session') }, [sessionName])

  const sessionsQuery = useQuery({
    queryKey: ['sessions', connectionId], queryFn: () => api<WahaSession[]>(`/api/connections/${connectionId}/sessions`),
    enabled: authenticated && Boolean(connectionId), refetchInterval: 60_000,
  })
  const sessions = useMemo(() => sessionsQuery.data ?? [], [sessionsQuery.data])
  const session = sessions.find((item) => item.name === sessionName) ?? null
  useEffect(() => { if (sessionName && sessionsQuery.isSuccess && !session) { setSessionName(null); setChatId(null) } }, [sessionName, sessionsQuery.isSuccess, session])

  const chatsQuery = useInfiniteQuery({
    queryKey: ['chats', connectionId, sessionName],
    queryFn: ({ pageParam }) => api<Chat[]>(`/api/connections/${connectionId}/sessions/${encodeURIComponent(sessionName!)}/chats?limit=50&offset=${pageParam}`),
    initialPageParam: 0,
    getNextPageParam: (last, pages) => last.length === 50 ? pages.length * 50 : undefined,
    enabled: authenticated && Boolean(connectionId && sessionName && session?.status === 'WORKING'),
    refetchInterval: 60_000,
  })
  const chats = useMemo(() => {
    const map = new Map<string, Chat>()
    chatsQuery.data?.pages.flat().forEach((chat) => map.set(chat.id, chat))
    return [...map.values()]
      .sort((a, b) => b.timestamp - a.timestamp)
      .map((chat) => ({ ...chat, unreadCount: chat.id === chatId ? 0 : Math.max(chat.unreadCount, localUnread[chat.id] ?? 0) }))
  }, [chatsQuery.data, localUnread, chatId])
  const chat = chats.find((item) => item.id === chatId) ?? null

  // Серверный счётчик — истина. Если рефетч принёс число меньше локального
  // (прочитано в другой вкладке или с телефона, а SSE-событие не дошло),
  // локальная пометка подстраивается вниз, а не держит устаревший максимум.
  useEffect(() => {
    setLocalUnread((prev) => {
      let changed = false
      const next = { ...prev }
      for (const page of chatsQuery.data?.pages ?? []) {
        for (const chat of page) {
          const local = next[chat.id]
          if (local === undefined) continue
          if (local > (chat.unreadCount ?? 0)) {
            next[chat.id] = chat.unreadCount ?? 0
            changed = true
          }
          if (!next[chat.id]) delete next[chat.id]
        }
      }
      return changed ? next : prev
    })
  }, [chatsQuery.data])

  const messagesQuery = useInfiniteQuery({
    queryKey: ['messages', connectionId, sessionName, chatId],
    queryFn: ({ pageParam }) => api<Message[]>(`/api/connections/${connectionId}/sessions/${encodeURIComponent(sessionName!)}/chats/${encodeURIComponent(chatId!)}/messages?limit=50&offset=${pageParam}`),
    initialPageParam: 0,
    getNextPageParam: (last, pages) => last.length >= 50 ? pages.length * 50 : undefined,
    enabled: authenticated && Boolean(connectionId && sessionName && chatId && session?.status === 'WORKING'),
    refetchInterval: 60_000,
  })
  const messages = useMemo(() => {
    const map = new Map<string, Message>()
    messagesQuery.data?.pages.flat().forEach((message) => map.set(message.id, message))
    return [...map.values()]
  }, [messagesQuery.data])
  const presenceEnabled = authenticated && Boolean(connectionId && sessionName && chatId?.endsWith('@c.us') && session?.status === 'WORKING')
  useEffect(() => {
    if (!presenceEnabled) return
    const route = `/api/connections/${connectionId}/sessions/${encodeURIComponent(sessionName!)}/chats/${encodeURIComponent(chatId!)}/presence/subscribe`
    void api(route, { method: 'POST', body: '{}' }).catch(() => undefined)
  }, [presenceEnabled, connectionId, sessionName, chatId])
  const presenceQuery = useQuery({
    queryKey: ['presence', connectionId, sessionName, chatId],
    queryFn: () => api<ChatPresence>(`/api/connections/${connectionId}/sessions/${encodeURIComponent(sessionName!)}/chats/${encodeURIComponent(chatId!)}/presence`),
    enabled: presenceEnabled,
    refetchInterval: 30_000,
  })

  const login = async (token: string) => {
    // Разрешение на браузерные уведомления спрашиваем один раз из клика по кнопке входа.
    if (typeof Notification !== 'undefined' && Notification.permission === 'default') void Notification.requestPermission()
    setAccessToken(token)
    try {
      const result = await api<Connection[]>('/api/connections')
      client.setQueryData(['connections'], result)
      setAuthenticated(true)
    } catch (error) { setAccessToken(''); throw error }
  }
  const selectConnection = (id: string) => { setConnectionId(id); setSessionName(null); setChatId(null); setMobileView('sessions') }
  const selectSession = (name: string) => { setSessionName(name); setChatId(null); setMobileView('chats') }

  // sendSeen: сообщаем WAHA, что чат прочитан. Серии входящих в открытый чат
  // помечаются прочитанными одним запросом с задержкой.
  const markRead = (id: string, immediate = false) => {
    if (!connectionId || !sessionName) return
    const run = () => { void api(`/api/connections/${connectionId}/sessions/${encodeURIComponent(sessionName)}/chats/${encodeURIComponent(id)}/read`, { method: 'POST', body: '{}' }).catch(() => undefined) }
    if (immediate) { run(); return }
    if (markReadTimer.current) clearTimeout(markReadTimer.current)
    markReadTimer.current = setTimeout(run, 700)
  }

  const clearUnread = (id: string) => {
    setLocalUnread((prev) => { if (!(id in prev)) return prev; const next = { ...prev }; delete next[id]; return next })
    client.setQueriesData<InfiniteData<Chat[]>>({ queryKey: ['chats', connectionId, sessionName] }, (old) => {
      if (!old) return old
      return { ...old, pages: old.pages.map((page) => page.map((chat) => chat.id === id ? { ...chat, unreadCount: 0 } : chat)) }
    })
  }

  const selectChat = (id: string) => {
    setChatId(id); setMobileView('conversation')
    markRead(id, true)
    clearUnread(id)
  }

  // Входящее сообщение: пометка «новое», всплывающее уведомление в интерфейсе,
  // а для свёрнутой вкладки — браузерное уведомление (если разрешено).
  const handleIncomingMessage = (message: Message) => {
    if (message.fromMe) return
    // Чат может быть открыт под любой формой id (@lid из списка GOWS или @c.us).
    const forms = message.chatIds?.length ? message.chatIds : [message.chatId]
    const viewing = chatId !== null && forms.includes(chatId) && mobileView === 'conversation'
    if (viewing) { markRead(message.chatId); return }
    // Бейдж живёт под формой, в которой чат лежит в списке чатов.
    const known = chats.find((chat) => forms.includes(chat.id))
    const badgeKey = known?.id ?? message.chatId
    setLocalUnread((prev) => ({ ...prev, [badgeKey]: (prev[badgeKey] ?? 0) + 1 }))
    const author = message.participant && message.chatId.includes('@g.us') ? `${phoneFromId(message.participant)}: ` : ''
    const name = known?.name ?? phoneFromId(message.chatId)
    const text = truncatePreview(`${author}${messagePreview(message)}`)
    toast(name, {
      description: text,
      duration: 6000,
      action: { label: 'Открыть', onClick: () => selectChat(message.chatId) },
    })
    if (document.hidden && typeof Notification !== 'undefined' && Notification.permission === 'granted') {
      try {
        const notification = new Notification(name, { body: text, tag: message.chatId })
        notification.onclick = () => { window.focus(); selectChat(message.chatId); notification.close() }
      } catch { /* браузер может запретить создание уведомления */ }
    }
  }

  const realtime = useRealtime(connectionId, sessionName, authenticated && Boolean(session), handleIncomingMessage, clearUnread)

  const connect = async (input: ConnectionInput) => {
    const result = await api<{ connection: Connection; sessions: WahaSession[] }>('/api/connections', { method: 'POST', body: JSON.stringify(input) })
    await client.invalidateQueries({ queryKey: ['connections'] })
    client.setQueryData(['sessions', result.connection.id], result.sessions)
    setConnectionId(result.connection.id)
    setConnectOpen(false)
    const requested = input.sessionName.trim()
    const existing = result.sessions.find((item) => item.name === requested)
    if (existing) { selectSession(existing.name); if (existing.status === 'SCAN_QR_CODE') setQrOpen(true) }
    else { setSessionName(null); if (requested) { setCreateName(requested); setCreateOpen(true) } }
    toast.success(`Подключено: ${result.sessions.length} сессий`)
  }

  const createSession = async (name: string) => {
    const result = await api<WahaSession>(`/api/connections/${connectionId}/sessions`, { method: 'POST', body: JSON.stringify({ name }) })
    await client.invalidateQueries({ queryKey: ['sessions', connectionId] })
    setSessionName(name); setChatId(null); setCreateOpen(false); setQrOpen(true); setMobileView('chats')
    if (!result.realtime) toast.warning('WEBHOOK_URL не задан: включены периодические обновления')
  }

  const sessionAction = async (action: 'start' | 'stop' | 'restart' | 'logout') => {
    if (!session) return
    if (action === 'logout' && !window.confirm('Выйти из WhatsApp и удалить авторизацию этой сессии?')) return
    try {
      await api(`/api/connections/${connectionId}/sessions/${encodeURIComponent(session.name)}/actions/${action}`, { method: 'POST', body: '{}' })
      await client.invalidateQueries({ queryKey: ['sessions', connectionId] })
      if (action === 'logout' || action === 'restart') setQrOpen(true)
      toast.success('Команда отправлена WAHA')
    } catch (error) { toast.error(error instanceof Error ? error.message : 'Команда не выполнена') }
  }

  const appendMessage = (targetChat: string, message: Message) => {
    client.setQueryData<InfiniteData<Message[]>>(['messages', connectionId, sessionName, targetChat], (old) => {
      if (!old) return { pages: [[message]], pageParams: [0] }
      if (old.pages.some((page) => page.some((item) => item.id === message.id))) return old
      const pages = [...old.pages]; pages[0] = [...pages[0], message]
      return { ...old, pages }
    })
    client.setQueryData<InfiniteData<Chat[]>>(['chats', connectionId, sessionName], (old) => {
      const freshChat: Chat = {
        id: targetChat, name: `+${targetChat.split('@')[0]}`, picture: null,
        unreadCount: 0, archived: false, timestamp: message.timestamp, lastMessage: message,
      }
      if (!old) return { pages: [[freshChat]], pageParams: [0] }
      let found = false
      const pages = old.pages.map((page) => page.map((chat) => {
        if (chat.id !== targetChat) return chat
        found = true
        return { ...chat, timestamp: message.timestamp, lastMessage: message }
      }))
      if (!found) pages[0] = [freshChat, ...(pages[0] ?? [])]
      return { ...old, pages }
    })
  }

  const send = async ({ text, file, replyTo }: { text: string; file: File | null; replyTo?: string }) => {
    if (!chatId || !connectionId || !sessionName) return
    setSending(true)
    try {
      let message: Message
      if (file) {
        const form = new FormData(); form.append('chatId', chatId); form.append('caption', text); form.append('file', file)
        message = await api<Message>(`/api/connections/${connectionId}/sessions/${encodeURIComponent(sessionName)}/files`, { method: 'POST', body: form })
      } else {
        message = await api<Message>(`/api/connections/${connectionId}/sessions/${encodeURIComponent(sessionName)}/messages`, { method: 'POST', body: JSON.stringify({ chatId, text, replyTo }) })
      }
      appendMessage(chatId, message)
      void client.invalidateQueries({ queryKey: ['chats', connectionId, sessionName] }).then(() => appendMessage(chatId, message))
    } catch (error) { toast.error(error instanceof Error ? error.message : 'Не удалось отправить'); throw error } finally { setSending(false) }
  }

  const react = async (messageId: string, reaction: string) => {
    if (!connectionId || !sessionName) return
    try {
      const saved = await api<MessageReaction>(`/api/connections/${connectionId}/sessions/${encodeURIComponent(sessionName)}/reactions`, { method: 'PUT', body: JSON.stringify({ messageId, reaction }) })
      client.setQueriesData<InfiniteData<Message[]>>({ queryKey: ['messages', connectionId, sessionName] }, (old) => {
        if (!old) return old
        return { ...old, pages: old.pages.map((page) => page.map((message) => message.id === messageId ? { ...message, reactions: applyReaction(message.reactions ?? [], { ...saved, senderId: session?.me?.id }) } : message)) }
      })
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Не удалось поставить реакцию')
      throw error
    }
  }

  const newChat = async (phone: string, text: string) => {
    const target = normalizePhone(phone)
    const message = await api<Message>(`/api/connections/${connectionId}/sessions/${encodeURIComponent(sessionName!)}/messages`, { method: 'POST', body: JSON.stringify({ chatId: target, text }) })
    setNewChatOpen(false); setChatId(target); setMobileView('conversation'); appendMessage(target, message)
    await client.invalidateQueries({ queryKey: ['chats', connectionId, sessionName] })
    appendMessage(target, message)
    toast.success('Сообщение отправлено')
  }

  const pairingCode = async (phone: string) => {
    const result = await api<{ code: string }>(`/api/connections/${connectionId}/sessions/${encodeURIComponent(sessionName!)}/pairing-code`, { method: 'POST', body: JSON.stringify({ phoneNumber: phone }) })
    return result.code
  }

  const removeConnection = async () => {
    if (!connectionId) return
    await api(`/api/connections/${connectionId}`, { method: 'DELETE' })
    setSettingsOpen(false); setConnectionId(null); setSessionName(null); setChatId(null)
    await client.invalidateQueries({ queryKey: ['connections'] })
    toast.success('Подключение удалено')
  }

  if (!authenticated) return <AuthScreen onLogin={login} />
  if (connectionsQuery.isLoading) return <main className="app-loading"><MessageCircleMore /><Spinner /><span>Открываем WAHA Desk</span></main>

  return <div className={`workspace mobile-${mobileView}`}>
    <SessionPanel connections={connections} sessions={sessions} selectedConnectionId={connectionId} selectedSession={session} loading={sessionsQuery.isLoading} realtime={realtime}
      onConnection={selectConnection} onSession={selectSession} onAddConnection={() => setConnectOpen(true)} onCreateSession={() => { setCreateName(''); setCreateOpen(true) }}
      onRefresh={() => void sessionsQuery.refetch()} onSettings={() => setSettingsOpen(true)} onQr={() => setQrOpen(true)} onAction={sessionAction} />
    <ChatList session={session} chats={chats} selectedChatId={chatId} loading={chatsQuery.isLoading} loadingMore={chatsQuery.isFetchingNextPage} hasMore={Boolean(chatsQuery.hasNextPage)} error={chatsQuery.error?.message ?? null}
      onChat={selectChat} onLoadMore={() => void chatsQuery.fetchNextPage()} onRefresh={() => void chatsQuery.refetch()} onNewChat={() => setNewChatOpen(true)} onBack={() => setMobileView('sessions')} />
    <Conversation key={chatId ?? 'empty'} chat={chat} session={session} presence={presenceQuery.data ?? null} messages={messages} loading={messagesQuery.isLoading} loadingMore={messagesQuery.isFetchingNextPage} hasMore={Boolean(messagesQuery.hasNextPage)} sending={sending}
      onBack={() => setMobileView('chats')} onLoadMore={() => void messagesQuery.fetchNextPage()} onRefresh={() => { void messagesQuery.refetch(); void presenceQuery.refetch() }} onSend={send} onReact={react} />

    <ConnectDialog open={connectOpen} onOpenChange={setConnectOpen} onSubmit={connect} />
    <CreateSessionDialog open={createOpen} initialName={createName} onOpenChange={setCreateOpen} onSubmit={createSession} />
    <NewChatDialog open={newChatOpen} onOpenChange={setNewChatOpen} onSubmit={newChat} />
    <QrDialog open={qrOpen} session={session} connectionId={connectionId} onOpenChange={setQrOpen} onPairingCode={pairingCode} />
    <SettingsDialog open={settingsOpen} connection={connection} webhookUrl={configQuery.data?.webhookUrl ?? null} onOpenChange={setSettingsOpen} onRemove={removeConnection} />
    <Toaster position="bottom-right" closeButton />
  </div>
}

export default function App() {
  return <QueryClientProvider client={queryClient}><Workspace /></QueryClientProvider>
}
