import type { InternalConnection } from './store.js'

export type WahaRecord = Record<string, unknown>

function record(value: unknown): WahaRecord {
  return typeof value === 'object' && value !== null ? value as WahaRecord : {}
}

export class WahaError extends Error {
  statusCode: number

  constructor(message: string, statusCode = 502) {
    super(message)
    this.statusCode = statusCode
  }
}

export class WahaClient {
  constructor(private timeoutMs: number) {}

  async request<T = unknown>(connection: InternalConnection, route: string, options: Record<string, unknown> = {}): Promise<T> {
    const url = new URL(route, connection.baseUrl.endsWith('/') ? connection.baseUrl : `${connection.baseUrl}/`)
    const response = await fetch(url, {
      ...options,
      headers: {
        Accept: 'application/json',
        'X-Api-Key': connection.apiKey,
        ...((options.headers as Record<string, string>) ?? {}),
      },
      signal: AbortSignal.timeout(this.timeoutMs),
    } as RequestInit)

    const contentType = response.headers.get('content-type') ?? ''
    const body: unknown = contentType.includes('application/json') ? await response.json() : await response.text()
    if (!response.ok) {
      const detail = typeof body === 'object' && body && 'message' in body ? String(body.message) : String(body).slice(0, 400)
      throw new WahaError(detail || `WAHA вернул HTTP ${response.status}`, response.status === 401 ? 502 : response.status)
    }
    return body as T
  }

  async binary(connection: InternalConnection, route: string, accept = 'application/octet-stream', timeoutMs = this.timeoutMs) {
    const url = new URL(route, connection.baseUrl.endsWith('/') ? connection.baseUrl : `${connection.baseUrl}/`)
    const response = await fetch(url, {
      headers: { Accept: accept, 'X-Api-Key': connection.apiKey },
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!response.ok) throw new WahaError(`WAHA вернул HTTP ${response.status}`, 502)
    return response
  }

  async close() {}
}

export function encodeId(value: string) {
  return encodeURIComponent(value)
}

export function chatIdForMessage(message: WahaRecord) {
  if (message.fromMe) return String(message.to ?? message.from ?? '')
  return String(message.from ?? message.to ?? '')
}

export function normalizeReaction(input: unknown, targetMessageId?: string) {
  const reaction = record(input)
  const details = record(reaction.reaction)
  const key = record(reaction.key)
  const timestamp = Number(reaction.timestamp ?? reaction.senderTimestampMs ?? 0)
  const senderId = reaction.participant ?? reaction.senderId ?? reaction.from ?? key.participant
  return {
    messageId: String(targetMessageId ?? details.messageId ?? reaction.messageId ?? ''),
    text: String(details.text ?? reaction.text ?? ''),
    fromMe: Boolean(reaction.fromMe ?? key.fromMe),
    senderId: senderId ? String(senderId) : undefined,
    timestamp: timestamp > 1_000_000_000_000 ? timestamp / 1000 : timestamp,
  }
}

function optionalString(value: unknown) {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') return undefined
  const text = String(value).trim()
  return text || undefined
}

// WAHA может вернуть media.error не строкой, а структурированным объектом.
// Такой объект нельзя напрямую рендерить в React: это приводит к белому экрану.
function mediaErrorText(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim() || undefined
  if (value === undefined || value === null) return undefined
  const error = record(value)
  const details = record(error.details)
  const candidates = [
    error.message,
    error.error,
    details.message,
    details.error,
    typeof error.details === 'string' ? error.details : undefined,
    error.code,
  ]
  const text = candidates.find((candidate) => typeof candidate === 'string' && candidate.trim())
  return typeof text === 'string' ? text.trim() : 'Не удалось обработать медиа'
}

function coordinate(value: unknown, minimum: number, maximum: number) {
  if (value === undefined || value === null || value === '') return null
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed >= minimum && parsed <= maximum ? parsed : null
}

function vcardField(vcard: string, field: 'FN' | 'ORG' | 'TEL') {
  const normalized = vcard.replace(/\r\n?/g, '\n').replace(/\\n/gi, '\n')
  const match = normalized.match(new RegExp(`^${field}(?:;[^:]*)?:(.*)$`, 'mi'))
  return match?.[1]?.replace(/\\([,;])/g, '$1').replace(/;$/, '').trim() || undefined
}

function nonEmptyRecord(...values: unknown[]) {
  return values.find((value) => typeof value === 'object' && value !== null && Object.keys(value).length > 0) as WahaRecord | undefined
}

function unixTimestamp(value: unknown) {
  if (value === undefined || value === null || value === '') return null
  const numeric = Number(value)
  if (Number.isFinite(numeric) && numeric > 0) return numeric > 1_000_000_000_000 ? Math.floor(numeric / 1000) : Math.floor(numeric)
  const parsed = Date.parse(String(value))
  return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : null
}

function voteCount(value: unknown) {
  if (value === undefined || value === null || value === '') return undefined
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined
}

function normalizePoll(message: WahaRecord, content: WahaRecord) {
  const source = nonEmptyRecord(
    message.poll,
    content.pollCreationMessageV3,
    content.pollCreationMessageV2,
    content.pollCreationMessageV4,
    content.pollCreationMessageV5,
    content.pollCreationMessageV6,
    content.pollResultSnapshotMessage,
    content.pollResultSnapshotMessageV3,
  )
  if (!source) return null
  const rawOptions = Array.isArray(source.options) ? source.options : Array.isArray(source.pollVotes) ? source.pollVotes : []
  const options = rawOptions.map((option) => {
    const raw = record(option)
    return {
      name: optionalString(typeof option === 'string' ? option : raw.optionName ?? raw.name ?? raw.title) ?? '',
      votes: voteCount(raw.optionVoteCount ?? raw.votes ?? raw.voteCount ?? raw.count),
    }
  }).filter((option) => option.name)
  const question = optionalString(source.name ?? source.question ?? source.title)
  if (!question && !options.length) return null
  const selectable = Number(source.selectableOptionsCount)
  return {
    question: question ?? 'Опрос',
    options,
    multipleAnswers: typeof source.multipleAnswers === 'boolean'
      ? source.multipleAnswers
      : Number.isFinite(selectable) ? selectable !== 1 : false,
    endTime: unixTimestamp(source.endTime),
  }
}

function normalizeEvent(message: WahaRecord, content: WahaRecord) {
  const source = nonEmptyRecord(message.event, content.eventMessage, content.eventCreationMessage)
  if (!source) return null
  const rawLocation = record(source.location)
  const startTime = unixTimestamp(source.startTime ?? source.startTimestamp)
  const name = optionalString(source.name ?? source.title ?? source.eventTitle)
  if (!name && !startTime) return null
  return {
    name: name ?? 'Мероприятие',
    description: optionalString(source.description ?? source.caption),
    startTime,
    endTime: unixTimestamp(source.endTime ?? source.endTimestamp),
    location: optionalString(rawLocation.name ?? rawLocation.address ?? source.locationName ?? (typeof source.location === 'string' ? source.location : undefined)),
    extraGuestsAllowed: Boolean(source.extraGuestsAllowed),
    isCanceled: Boolean(source.isCanceled),
    goingCount: voteCount(source.goingCount ?? source.guestCount),
  }
}

export function normalizeMessage(input: unknown, connectionId: string) {
  const message = record(input)
  const rawMedia = record(message.media)
  const rawReply = record(message.replyTo)
  const internal = record(message._data)
  const content = nonEmptyRecord(internal.Message, internal.message, internal.RawMessage, internal.rawMessage) ?? {}
  const poll = normalizePoll(message, content)
  const event = normalizeEvent(message, content)
  const info = record(internal.Info)
  let chatId = chatIdForMessage(message)
  if (chatId.endsWith('@s.whatsapp.net')) chatId = chatId.replace(/@s\.whatsapp\.net$/, '@c.us')
  if (chatId.endsWith('@lid')) {
    const alternative = optionalString(message.fromMe ? info.RecipientAlt : info.SenderAlt)
    if (alternative && /^\d+@s\.whatsapp\.net$/.test(alternative)) chatId = alternative.replace(/@s\.whatsapp\.net$/, '@c.us')
  }
  const rawReactions = Array.isArray(message.reactions) ? message.reactions : Array.isArray(internal.reactions) ? internal.reactions : []
  const rawLocation = record(message.location ?? internal.location)
  const latitude = coordinate(rawLocation.latitude ?? message.latitude, -90, 90)
  const longitude = coordinate(rawLocation.longitude ?? message.longitude, -180, 180)
  const location = latitude !== null && longitude !== null ? {
    latitude,
    longitude,
    title: optionalString(rawLocation.title ?? rawLocation.name),
    description: optionalString(rawLocation.description ?? rawLocation.address),
  } : null
  const rawContacts = [message.vCards, message.vcards, message.contacts].find(Array.isArray) as unknown[] | undefined
  const contacts = (rawContacts ?? []).filter((contact) => typeof contact === 'string' || (typeof contact === 'object' && contact !== null)).map((contact) => {
    const raw = record(contact)
    const vcard = typeof contact === 'string' ? contact : optionalString(raw.vcard) ?? ''
    return {
      name: optionalString(raw.fullName ?? raw.displayName ?? raw.name) ?? vcardField(vcard, 'FN') ?? 'Контакт WhatsApp',
      organization: optionalString(raw.organization) ?? vcardField(vcard, 'ORG'),
      phone: optionalString(raw.phoneNumber ?? raw.phone) ?? vcardField(vcard, 'TEL'),
      vcard: vcard || undefined,
    }
  })
  const media = message.media
    ? {
        // Не переносим сырой объект WAHA в UI: нормализуем только поля,
        // которые использует существующий компонент MediaView.
        url: typeof rawMedia.url === 'string' && rawMedia.url
          ? `/api/connections/${connectionId}/media?url=${encodeURIComponent(rawMedia.url)}`
          : null,
        mimetype: optionalString(rawMedia.mimetype),
        filename: optionalString(rawMedia.filename) ?? null,
        error: mediaErrorText(rawMedia.error) ?? null,
      }
    : null
  const rawBody = typeof message.body === 'string' ? message.body : ''
  return {
    id: String(message.id),
    chatId,
    timestamp: Number(message.timestamp ?? 0),
    from: message.from,
    to: message.to,
    participant: message.participant,
    fromMe: Boolean(message.fromMe),
    body: poll || event || (contacts.length && rawBody.includes('BEGIN:VCARD')) ? '' : rawBody,
    hasMedia: Boolean(message.hasMedia),
    media,
    location,
    contacts,
    poll,
    event,
    reactions: rawReactions.map((reaction) => normalizeReaction(reaction, String(message.id))).filter((reaction) => reaction.text && reaction.messageId),
    ack: Number(message.ack ?? 0),
    ackName: message.ackName,
    replyTo: message.replyTo
      ? {
          id: rawReply.id,
          body: optionalString(rawReply.body),
          participant: optionalString(rawReply.participant),
          hasMedia: Boolean(rawReply.hasMedia),
        }
      : null,
    type: optionalString(message.type) ?? (poll ? 'poll' : event ? 'event' : optionalString(info.Type)),
  }
}

export function normalizeSession(input: unknown, wsActive = false) {
  const session = record(input)
  const me = record(session.me)
  const engine = record(session.engine)
  const config = record(session.config)
  const webhooks = Array.isArray(config.webhooks) ? config.webhooks : []
  return {
    name: String(session.name),
    status: String(session.status),
    me: session.me ? { id: me.id, pushName: me.pushName } : null,
    engine: engine.engine ?? session.engine ?? null,
    // В режиме WAHA_WS_MODE события приходят через WebSocket,
    // поэтому отсутствие webhook в config сессии не означает отсутствие real-time.
    webhookConfigured: wsActive || webhooks.some((hook) => {
      const events = record(hook).events
      return Array.isArray(events) && events.includes('message')
    }),
  }
}
