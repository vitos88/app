export interface Connection {
  id: string
  label: string
  baseUrl: string
  createdAt: string
}

export type SessionStatus = 'WORKING' | 'STARTING' | 'SCAN_QR_CODE' | 'STOPPED' | 'FAILED' | string

export interface WahaSession {
  name: string
  status: SessionStatus
  me: { id: string; pushName?: string } | null
  engine: string | null
  webhookConfigured: boolean
  realtime?: boolean
}

export interface Media {
  url: string | null
  mimetype?: string
  filename?: string | null
  error?: string | null
}

export interface MessageReaction {
  messageId: string
  text: string
  fromMe: boolean
  senderId?: string
  timestamp?: number
}

export interface Message {
  id: string
  chatId: string
  /** Все известные формы chatId (нормализованный @c.us и исходный @lid из события GOWS). */
  chatIds?: string[]
  timestamp: number
  from?: string
  to?: string
  participant?: string
  fromMe: boolean
  body: string
  hasMedia: boolean
  media: Media | null
  location: { latitude: number; longitude: number; title?: string; description?: string } | null
  contacts: Array<{ name: string; organization?: string; phone?: string; vcard?: string }>
  poll: {
    question: string
    options: Array<{ name: string; votes?: number }>
    multipleAnswers: boolean
    endTime: number | null
  } | null
  event: {
    name: string
    description?: string
    startTime: number | null
    endTime: number | null
    location?: string
    extraGuestsAllowed: boolean
    isCanceled: boolean
    goingCount?: number
  } | null
  reactions: MessageReaction[]
  ack: number
  ackName?: string
  type?: string
  replyTo: { id?: string; body?: string; participant?: string; hasMedia?: boolean } | null
}

export interface ChatPresence {
  id: string
  presences: Array<{
    participant: string
    lastKnownPresence: 'online' | 'offline' | 'typing' | 'recording' | 'paused' | string
    lastSeen: number | null
  }>
}

export interface Chat {
  id: string
  name: string
  picture: string | null
  unreadCount: number
  archived: boolean
  timestamp: number
  lastMessage: Message | null
}

export interface DeskEvent {
  connectionId: string
  session: string
  event: 'message' | 'message.any' | 'message.ack' | 'session.status' | string
  payload: unknown
  receivedAt: string
}
