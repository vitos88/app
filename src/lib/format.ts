import type { Message } from '@/types'

export function formatTime(timestamp?: number) {
  if (!timestamp) return ''
  return new Intl.DateTimeFormat('ru', { hour: '2-digit', minute: '2-digit' }).format(new Date(timestamp * 1000))
}

export function formatChatTime(timestamp?: number) {
  if (!timestamp) return ''
  const date = new Date(timestamp * 1000)
  const now = new Date()
  if (date.toDateString() === now.toDateString()) return formatTime(timestamp)
  const yesterday = new Date(now)
  yesterday.setDate(now.getDate() - 1)
  if (date.toDateString() === yesterday.toDateString()) return 'вчера'
  return new Intl.DateTimeFormat('ru', { day: '2-digit', month: '2-digit' }).format(date)
}

export function formatDay(timestamp: number) {
  return new Intl.DateTimeFormat('ru', { day: 'numeric', month: 'long', year: 'numeric' }).format(new Date(timestamp * 1000))
}

export function formatPresence(presence: import('@/types').ChatPresence | null, chatId: string) {
  // Ответ presence идёт из WAHA без нормализации: не массив или нечисловой
  // lastSeen не должны ронять интерфейс (белый экран), показываем пустую строку.
  const list = Array.isArray(presence?.presences) ? presence.presences : []
  const current = list.find((item) => item.participant === chatId) ?? list[0]
  if (!current) return ''
  if (current.lastKnownPresence === 'online') return 'в сети'
  if (current.lastKnownPresence === 'typing') return 'печатает…'
  if (current.lastKnownPresence === 'recording') return 'записывает голосовое…'
  if (current.lastSeen) {
    const numeric = Number(current.lastSeen)
    if (!Number.isFinite(numeric) || numeric <= 0) return ''
    const timestamp = numeric > 1_000_000_000_000 ? numeric / 1000 : numeric
    const date = new Intl.DateTimeFormat('ru', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date(timestamp * 1000))
    return `был(а) в сети: ${date}`
  }
  return current.lastKnownPresence === 'offline' ? 'не в сети' : ''
}

export function phoneFromId(id?: string | null) {
  if (!id) return ''
  const value = id.split('@')[0]
  return id.includes('@c.us') && /^\d+$/.test(value) ? `+${value}` : id
}

export function initials(name: string) {
  return name.trim().split(/\s+/).slice(0, 2).map((part) => part[0]).join('').toUpperCase() || 'WA'
}

export function normalizePhone(value: string) {
  const digits = value.replace(/\D/g, '').replace(/^8(?=\d{10}$)/, '7')
  if (!/^\d{7,15}$/.test(digits)) throw new Error('Введите номер в международном формате, например +79001234567')
  return `${digits}@c.us`
}

// Короткий текст сообщения для уведомлений и превью.
export function messagePreview(message: Pick<Message, 'body' | 'hasMedia' | 'media' | 'location' | 'contacts' | 'poll' | 'event'>) {
  if (message.body) return message.body
  if (message.location) return `Геолокация: ${message.location.title || message.location.description || 'открыть на карте'}`
  if (message.contacts?.length) return `Контакт: ${message.contacts.map((contact) => contact.name).join(', ')}`
  if (message.poll) return `Опрос: ${message.poll.question}`
  if (message.event) return `Мероприятие: ${message.event.name}`
  if (message.media?.mimetype?.startsWith('image/')) return 'Изображение'
  if (message.media?.mimetype?.startsWith('audio/')) return 'Голосовое сообщение'
  if (message.media?.mimetype?.startsWith('video/')) return 'Видеосообщение'
  if (message.hasMedia) return message.media?.filename || 'Вложение'
  return 'Сообщение'
}

export function truncatePreview(text: string, limit = 140) {
  const normalized = text.replace(/\s+/g, ' ').trim()
  return normalized.length > limit ? `${normalized.slice(0, limit - 1)}…` : normalized
}
