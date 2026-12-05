import { useEffect, useRef, useState } from 'react'
import { useQueryClient, type InfiniteData } from '@tanstack/react-query'
import { streamEvents } from '@/lib/api'
import type { Chat, ChatPresence, DeskEvent, Message, MessageReaction, WahaSession } from '@/types'
import { applyReaction } from '@/lib/reactions'

export function useRealtime(connectionId: string | null, session: string | null, enabled: boolean, onIncomingMessage?: (message: Message) => void, onChatRead?: (chatId: string) => void) {
  const [connected, setConnected] = useState(false)
  const queryClient = useQueryClient()
  const invalidationTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  // Колбэки держим в ref: их смена не должна переподключать SSE-поток.
  const messageCallbackRef = useRef(onIncomingMessage)
  useEffect(() => { messageCallbackRef.current = onIncomingMessage })
  const chatReadCallbackRef = useRef(onChatRead)
  useEffect(() => { chatReadCallbackRef.current = onChatRead })

  useEffect(() => {
    if (!connectionId || !session || !enabled) return
    const controller = new AbortController()
    let retry: ReturnType<typeof setTimeout>
    let disposed = false
    // Одно и то же сообщение WAHA доставляет дважды: событием message и message.any
    // (а при включённых двух каналах — ещё и дублем между webhook и WebSocket).
    // По id сообщения пропускаем повторную обработку: иначе уведомление и счётчик
    // непрочитанных удваиваются.
    const seenMessageIds = new Set<string>()

    const scheduleChatsRefresh = () => {
      if (invalidationTimer.current) return
      invalidationTimer.current = setTimeout(() => {
        invalidationTimer.current = null
        void queryClient.invalidateQueries({ queryKey: ['chats', connectionId, session], refetchType: 'active' })
      }, 1200)
    }

    const handle = (event: DeskEvent) => {
      if (event.event === 'session.status') {
        const status = event.payload as { status: string }
        queryClient.setQueriesData<WahaSession[]>({ queryKey: ['sessions', connectionId] }, (old) => old?.map((item) => item.name === session ? { ...item, status: status.status } : item))
        return
      }
      if (event.event === 'presence.update') {
        const presence = event.payload as ChatPresence
        queryClient.setQueryData(['presence', connectionId, session, presence.id], presence)
        return
      }
      if (event.event === 'message.ack') {
        const ack = event.payload as { id: string; ack: number; ackName?: string }
        queryClient.setQueriesData<InfiniteData<Message[]>>({ queryKey: ['messages', connectionId, session] }, (old) => {
          if (!old) return old
          return { ...old, pages: old.pages.map((page) => page.map((message) => message.id === ack.id ? { ...message, ack: ack.ack, ackName: ack.ackName } : message)) }
        })
        return
      }
      if (event.event === 'message.reaction') {
        const reaction = event.payload as MessageReaction
        queryClient.setQueriesData<InfiniteData<Message[]>>({ queryKey: ['messages', connectionId, session] }, (old) => {
          if (!old) return old
          return { ...old, pages: old.pages.map((page) => page.map((message) => message.id === reaction.messageId ? { ...message, reactions: applyReaction(message.reactions ?? [], reaction) } : message)) }
        })
        return
      }
      if (event.event === 'chat.read') {
        // Пометку «прочитано» снял сервер (открытие чата в любой вкладке,
        // ответ из телефона или квитанция message.ack READ — прочитано
        // на другом устройстве): синхронизируем счётчик и в этой вкладке.
        // chatIds — все формы идентификатора: список чатов у GOWS может
        // держать чат под @lid-ключом, а счётчик — под нормализованным @c.us.
        const read = event.payload as { chatId: string; chatIds?: string[] }
        for (const id of read.chatIds ?? [read.chatId]) chatReadCallbackRef.current?.(id)
        return
      }
      if (event.event === 'message' || event.event === 'message.any') {
        const message = event.payload as Message
        if (seenMessageIds.has(message.id)) return
        seenMessageIds.add(message.id)
        if (seenMessageIds.size > 1000) {
          const oldest = seenMessageIds.values().next().value
          if (oldest) seenMessageIds.delete(oldest)
        }
        // Переписка может быть открыта под любой из форм chatId: список чатов
        // у GOWS держит @lid-ключ, а сообщение нормализовано в @c.us.
        const forms = message.chatIds?.length ? message.chatIds : [message.chatId]
        for (const form of forms) {
          queryClient.setQueriesData<InfiniteData<Message[]>>({ queryKey: ['messages', connectionId, session, form] }, (old) => {
            if (!old) return old
            if (old.pages.some((page) => page.some((item) => item.id === message.id))) return old
            const pages = [...old.pages]
            pages[0] = [...(pages[0] ?? []), message]
            return { ...old, pages }
          })
        }
        queryClient.setQueriesData<InfiniteData<Chat[]>>({ queryKey: ['chats', connectionId, session] }, (old) => {
          if (!old) return old
          return { ...old, pages: old.pages.map((page) => page.map((chat) => forms.includes(chat.id) ? { ...chat, lastMessage: message, timestamp: message.timestamp } : chat)) }
        })
        scheduleChatsRefresh()
        messageCallbackRef.current?.(message)
      }
    }

    const connect = async () => {
      if (disposed) return
      await streamEvents({ connectionId, session }, controller.signal, handle, setConnected)
      if (!disposed) retry = setTimeout(connect, 2500)
    }
    void connect()
    return () => {
      disposed = true
      setConnected(false)
      controller.abort()
      clearTimeout(retry)
      if (invalidationTimer.current) { clearTimeout(invalidationTimer.current); invalidationTimer.current = null }
    }
  }, [connectionId, session, enabled, queryClient])

  return Boolean(connectionId && session && enabled && connected)
}
