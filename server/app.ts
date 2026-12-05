import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify'
import fastifyStatic from '@fastify/static'
import fastifyMultipart from '@fastify/multipart'
import fastifyHelmet from '@fastify/helmet'
import fastifyRateLimit from '@fastify/rate-limit'
import { createHmac, timingSafeEqual } from 'node:crypto'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { Readable } from 'node:stream'
import { z } from 'zod'
import { config } from './config.js'
import { EventBus, type DeskEvent } from './events.js'
import { ConnectionStore, type Connection } from './store.js'
import { ReactionStore } from './reactions.js'
import { EventStore } from './events-store.js'
import { UnreadStore } from './unread-store.js'
import { WahaClient, WahaError, chatIdForMessage, encodeId, normalizeMessage, normalizeReaction, normalizeSession } from './waha.js'
import { WahaSocketHub } from './waha-socket.js'

const connectionInput = z.object({
  label: z.string().trim().min(1).max(60),
  baseUrl: z.string().trim().url().refine((value) => ['http:', 'https:'].includes(new URL(value).protocol), 'Только HTTP или HTTPS').refine((value) => !new URL(value).username && !new URL(value).password, 'Уберите логин и пароль из URL'),
  apiKey: z.string().max(1000),
})

const sessionInput = z.object({
  name: z.string().trim().regex(/^[a-zA-Z0-9_-]{1,64}$/, 'Только латиница, цифры, дефис и подчёркивание'),
})

const textInput = z.object({
  chatId: z.string().trim().min(3).max(160),
  text: z.string().trim().min(1).max(16_000),
  replyTo: z.string().max(300).optional(),
})

const reactionInput = z.object({
  messageId: z.string().trim().min(3).max(300),
  reaction: z.string().max(32),
})

function body<T>(request: FastifyRequest, schema: z.ZodType<T>): T {
  const result = schema.safeParse(request.body)
  if (!result.success) throw Object.assign(new Error(result.error.issues[0]?.message ?? 'Некорректные данные'), { statusCode: 400 })
  return result.data
}

function secureEqual(left: string, right: string) {
  const a = Buffer.from(left)
  const b = Buffer.from(right)
  return a.length === b.length && timingSafeEqual(a, b)
}

function publicConnection(connection: Connection) {
  return connection
}

export async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({
    logger: { level: process.env.LOG_LEVEL ?? 'info' },
    bodyLimit: (config.maxUploadMb + 1) * 1024 * 1024,
    trustProxy: true,
  })
  const store = new ConnectionStore(config.dataDir, config.appSecret)
  const reactionStore = new ReactionStore(config.dataDir)
  const eventStore = new EventStore(config.dataDir)
  const unreadStore = new UnreadStore(config.dataDir)
  const waha = new WahaClient(config.requestTimeoutMs)
  const events = new EventBus()
  await Promise.all([store.init(), reactionStore.init(), eventStore.init(), unreadStore.init()])

  // Общий обработчик событий WAHA — используется и webhook-каналом, и WebSocket (WAHA_WS_MODE).
  // Дубли между каналами отсекаются по id события (envelope.id, ULID у WAHA).
  const processWahaEvent = async (connectionId: string, envelope: Record<string, unknown>, dedupeFallback: string) => {
    const event = String(envelope.event ?? '')
    const session = String(envelope.session ?? '')
    if (!event || !session) return { ok: true, ignored: 'no-event-or-session' }
    const payload = (typeof envelope.payload === 'object' && envelope.payload ? envelope.payload : {}) as Record<string, unknown>
    const dedupeKey = String(envelope.id ?? dedupeFallback)
    if (!events.deduplicate(dedupeKey)) return { ok: true, duplicate: true }

    let normalizedPayload: unknown = payload
    if (event === 'message' || event === 'message.any') {
      const message = normalizeMessage(payload, connectionId)
      if (message.event) await eventStore.save({ connectionId, session, chatId: message.chatId, message })
      // Исходная форма chatId из события (например, 123@lid у GOWS): её движок
      // ждёт в квитанции «прочитано», поэтому сохраняем рядом с нормализованной.
      const rawChatId = chatIdForMessage(payload)
      // Непрочитанные считаем на сервере: WAHA в chats/overview почти всегда
      // отдаёт unreadCount=0, поэтому пометка должна жить на сервере, чтобы
      // пережить перезагрузку страницы. Дубль message/message.any и дубль между
      // каналами отсекаются по id сообщения. Ответ из любого клиента (в том числе
      // с телефона) означает, что чат прочитан — пометку снимаем.
      if (message.fromMe) {
        await unreadStore.clear(connectionId, session, message.chatId, rawChatId)
        // chat.read уходит со всеми формами chatId: список чатов у GOWS может
        // быть под @lid-ключом, а счётчик — под нормализованным @c.us.
        const readForms = [...new Set([message.chatId, rawChatId].filter(Boolean))]
        events.publish({ connectionId, session, event: 'chat.read', payload: { chatId: message.chatId, chatIds: readForms }, receivedAt: new Date().toISOString() })
      } else {
        await unreadStore.bump(connectionId, session, message.chatId, message.id, rawChatId)
      }
      // chatIds — все формы идентификатора чата (нормализованная и исходная @lid):
      // вкладка может держать переписку открытой под @lid-ключом из списка чатов GOWS,
      // и без исходной формы входящее сообщение в неё не долетит в реальном времени.
      normalizedPayload = { ...message, chatIds: [...new Set([message.chatId, rawChatId].filter(Boolean))] }
    }
    if (event === 'message.reaction') {
      const reaction = normalizeReaction(payload)
      if (!reaction.messageId) return { ok: true, ignored: 'reaction-without-message-id' }
      await reactionStore.save({ connectionId, session, ...reaction })
      normalizedPayload = reaction
    }
    if (event === 'session.status') normalizedPayload = { status: payload.status, name: payload.name }
    if (event === 'message.ack') {
      // Квитанция READ/PLAYED по входящему сообщению — чат прочитали в другом
      // клиенте (телефон или другое связанное устройство): движок помечает
      // конкретные сообщения прочитанными, поэтому пометку снимаем по id
      // сообщения из счётчика. ackName присутствует в актуальных WAHA;
      // числовой код 4 — запасной путь для старых WAHA без ackName (там READ=4).
      // Квитанция READ по исходящему сообщению (собеседник прочитал наш ответ)
      // пометку не трогает: исходящих id в счётчике непрочитанных нет.
      const ack = Number(payload.ack ?? Number.NaN)
      const ackName = String(payload.ackName ?? '').toUpperCase()
      if (ackName === 'READ' || ackName === 'PLAYED' || (ackName === '' && ack === 4)) {
        const read = await unreadStore.clearByMessageId(connectionId, session, String(payload.id ?? ''))
        if (read) events.publish({ connectionId, session, event: 'chat.read', payload: { chatId: read.chatId, chatIds: read.forms }, receivedAt: new Date().toISOString() })
      }
      normalizedPayload = { id: payload.id, ack: payload.ack, ackName: payload.ackName }
    }
    events.publish({ connectionId, session, event, payload: normalizedPayload, receivedAt: new Date().toISOString() })
    return { ok: true }
  }

  const wsCompositeKey = (envelope: Record<string, unknown>) => {
    const payload = (typeof envelope.payload === 'object' && envelope.payload ? envelope.payload : {}) as Record<string, unknown>
    return `ws:${String(envelope.event ?? '')}:${String(envelope.session ?? '')}:${String(payload.id ?? '')}:${String(payload.ack ?? '')}:${String(payload.timestamp ?? '')}:${JSON.stringify(payload.reaction ?? '')}`
  }

  // WAHA_WS_MODE=on: события приходят по WebSocket — публичный URL и webhook не нужны.
  const wahaSockets: WahaSocketHub | null = config.wahaWsMode
    ? new WahaSocketHub({
        onEvent: (connectionId, envelope) => {
          void processWahaEvent(connectionId, envelope as Record<string, unknown>, wsCompositeKey(envelope as Record<string, unknown>))
        },
        log: (level, message, context) => app.log[level](Object.assign({ module: 'waha-socket', ...context }), message),
      })
    : null
  // api-ключи хранятся зашифрованными — для WS-соединений достаём расшифрованные копии
  const internalConnections = () => store.list().map((connection) => store.get(connection.id))
  if (wahaSockets) await wahaSockets.sync(internalConnections())

  const withReactions = (input: unknown, connectionId: string, session: string) => {
    const message = normalizeMessage(input, connectionId)
    const merged = new Map<string, { messageId: string; text: string; fromMe: boolean; senderId?: string; timestamp?: number }>()
    for (const reaction of [...message.reactions, ...reactionStore.list(connectionId, session, message.id)]) {
      const key = reaction.fromMe ? 'me' : reaction.senderId || 'unknown'
      const previous = merged.get(key)
      if (!previous || (reaction.timestamp ?? 0) >= (previous.timestamp ?? 0)) merged.set(key, reaction)
    }
    const reactions = [...merged.values()].filter((reaction) => reaction.text).sort((left, right) => (left.timestamp ?? 0) - (right.timestamp ?? 0))
    return { ...message, reactions }
  }

  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_request, raw, done) => {
    try {
      const parsed = raw.length ? JSON.parse(raw.toString('utf8')) : {}
      ;(_request as FastifyRequest & { rawBody: Buffer }).rawBody = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
      done(null, parsed)
    } catch {
      done(Object.assign(new Error('Некорректный JSON'), { statusCode: 400 }), undefined)
    }
  })

  await app.register(fastifyHelmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:', 'blob:', 'https:', 'http:'],
        mediaSrc: ["'self'", 'blob:', 'https:', 'http:'],
        connectSrc: ["'self'"],
        fontSrc: ["'self'", 'data:'],
      },
    },
  })
  await app.register(fastifyRateLimit, {
    max: 600,
    timeWindow: '1 minute',
    allowList: (request) => request.url.startsWith('/api/webhooks/'),
  })
  await app.register(fastifyMultipart, {
    limits: { fileSize: config.maxUploadMb * 1024 * 1024, files: 1, fields: 3 },
  })

  app.addHook('onRequest', async (request, reply) => {
    const url = request.url.split('?')[0]
    if (!url.startsWith('/api/') || url === '/api/health' || url.startsWith('/api/webhooks/waha')) return
    const authorization = request.headers.authorization ?? ''
    const token = authorization.startsWith('Bearer ') ? authorization.slice(7) : ''
    if (!token || !secureEqual(token, config.accessToken)) {
      await reply.code(401).send({ error: 'Неверный или отсутствующий ключ доступа' })
    }
  })

  app.get('/api/health', async () => ({ ok: true, uptime: process.uptime(), connections: store.list().length }))
  app.get('/api/config', async () => ({ webhookUrl: config.webhookUrl, wahaWsMode: config.wahaWsMode, maxUploadMb: config.maxUploadMb }))
  app.get('/api/realtime', async () => ({
    mode: wahaSockets ? 'websocket' : config.webhookUrl ? 'webhook' : 'polling',
    webhookUrl: config.webhookUrl,
    sockets: wahaSockets ? wahaSockets.status() : [],
  }))

  app.get('/api/connections', async () => store.list().map(publicConnection))

  app.post('/api/connections', async (request, reply) => {
    const input = body(request, connectionInput)
    const baseUrl = input.baseUrl.replace(/\/$/, '')
    const temporary = { id: '', label: input.label, baseUrl, apiKey: input.apiKey, createdAt: '' }
    const sessions = await waha.request(temporary, '/api/sessions?all=true')
    const connection = await store.create(input.label, baseUrl, input.apiKey)
    wahaSockets?.sync(internalConnections())
    reply.code(201)
    return { connection, sessions: Array.isArray(sessions) ? sessions.map((session) => normalizeSession(session, config.wahaWsMode)) : [] }
  })

  app.delete('/api/connections/:connectionId', async (request) => {
    const { connectionId } = request.params as { connectionId: string }
    await store.remove(connectionId)
    await unreadStore.clearConnection(connectionId)
    wahaSockets?.sync(internalConnections())
    return { ok: true }
  })

  app.get('/api/connections/:connectionId/sessions', async (request) => {
    const { connectionId } = request.params as { connectionId: string }
    const result = await waha.request(store.get(connectionId), '/api/sessions?all=true')
    return Array.isArray(result) ? result.map((session) => normalizeSession(session, config.wahaWsMode)) : []
  })

  app.post('/api/connections/:connectionId/sessions', async (request, reply) => {
    const { connectionId } = request.params as { connectionId: string }
    const { name } = body(request, sessionInput)
    // В режиме WAHA_WS_MODE webhook на новых сессиях не регистрируется:
    // события приходят по WebSocket, исходящему соединению от WAHA Desk.
    const webhooks = !config.wahaWsMode && config.webhookUrl
      ? [{
          url: `${config.webhookUrl}/api/webhooks/waha/${connectionId}`,
          events: ['message', 'message.any', 'message.reaction', 'message.ack', 'session.status'],
          hmac: { key: config.webhookSecret },
          customHeaders: [{ name: 'X-Waha-Desk-Connection', value: connectionId }],
          retries: { policy: 'exponential', delaySeconds: 2, attempts: 15 },
        }]
      : []
    const result = await waha.request(store.get(connectionId), '/api/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name,
        config: {
          metadata: { 'wahaDesk.connectionId': connectionId },
          ignore: { status: true, channels: true, broadcast: true },
          webhooks,
        },
      }),
    })
    reply.code(201)
    return { ...normalizeSession(result, config.wahaWsMode), realtime: Boolean(config.webhookUrl) || config.wahaWsMode }
  })

  app.post('/api/connections/:connectionId/sessions/:session/actions/:action', async (request) => {
    const { connectionId, session, action } = request.params as { connectionId: string; session: string; action: string }
    if (!['start', 'stop', 'restart', 'logout'].includes(action)) throw Object.assign(new Error('Неизвестное действие'), { statusCode: 400 })
    const result = await waha.request(store.get(connectionId), `/api/sessions/${encodeId(session)}/${action}`, { method: 'POST' })
    return normalizeSession(result)
  })

  app.post('/api/connections/:connectionId/sessions/:session/pairing-code', async (request) => {
    const { connectionId, session } = request.params as { connectionId: string; session: string }
    const input = body(request, z.object({ phoneNumber: z.string().regex(/^\d{7,15}$/) }))
    return waha.request(store.get(connectionId), `/api/${encodeId(session)}/auth/request-code`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    })
  })

  app.get('/api/connections/:connectionId/sessions/:session/qr', async (request, reply) => {
    const { connectionId, session } = request.params as { connectionId: string; session: string }
    const response = await waha.binary(store.get(connectionId), `/api/${encodeId(session)}/auth/qr`, 'image/png')
    reply.type(response.headers.get('content-type') ?? 'image/png').header('Cache-Control', 'no-store')
    return Readable.fromWeb(response.body as never)
  })

  app.get('/api/connections/:connectionId/sessions/:session/chats', async (request) => {
    const { connectionId, session } = request.params as { connectionId: string; session: string }
    const query = request.query as { limit?: string; offset?: string }
    const limit = Math.min(Math.max(Number(query.limit) || 50, 1), 100)
    const offset = Math.max(Number(query.offset) || 0, 0)
    const connection = store.get(connectionId)
    let result: unknown
    try {
      result = await waha.request(connection, `/api/${encodeId(session)}/chats/overview?limit=${limit}&offset=${offset}`)
    } catch (error) {
      // Старые сборки WAHA могут не иметь overview — используем совместимый endpoint.
      if (!(error instanceof WahaError) || error.statusCode !== 404) throw error
      result = []
    }
    if (!Array.isArray(result) || result.length === 0) {
      const fallback = await waha.request(connection, `/api/${encodeId(session)}/chats?limit=${limit}&offset=${offset}`)
      if (Array.isArray(fallback)) result = fallback
    }
    if (!Array.isArray(result)) return []
    // Серверный счётчик непрочитанных — базовая истина для списка чатов:
    // WAHA в overview почти всегда отдаёт unreadCount=0, а локальный счётчик
    // браузера терялся при перезагрузке страницы.
    const storedUnread = unreadStore.list(connectionId, session)
    return result.map((value) => {
      const chat = value as Record<string, unknown>
      const hasOverviewDetails = typeof chat._chat === 'object' && chat._chat !== null
      const details = (hasOverviewDetails ? chat._chat : chat) as Record<string, unknown>
      const lastMessage = (typeof chat.lastMessage === 'object' && chat.lastMessage ? chat.lastMessage : null) as Record<string, unknown> | null
      const nameCandidate = chat.name ?? details.name ?? details.pushName
      return {
        id: String(chat.id),
        // Имя попадает напрямую в React-рендер: пропускаем только строки,
        // иначе показываем номер.
        name: typeof nameCandidate === 'string' && nameCandidate.trim() ? nameCandidate : String(chat.id).split('@')[0],
        picture: String(chat.id) === 'status@broadcast'
          ? null
          : `/api/connections/${connectionId}/sessions/${encodeId(session)}/chats/${encodeId(String(chat.id))}/picture`,
        unreadCount: Math.max(Number(details.unreadCount ?? 0), storedUnread[String(chat.id)] ?? 0),
        archived: Boolean(details.archived),
        timestamp: Number(lastMessage?.timestamp ?? details.messageTimestamp ?? details.timestamp ?? details.conversationTimestamp ?? 0),
        lastMessage: lastMessage ? normalizeMessage(lastMessage, connectionId) : null,
      }
    })
  })

  app.get('/api/connections/:connectionId/sessions/:session/chats/:chatId/picture', async (request, reply) => {
    const { connectionId, session, chatId } = request.params as { connectionId: string; session: string; chatId: string }
    try {
      const connection = store.get(connectionId)
      const result = await waha.request<Record<string, unknown>>(connection, `/api/${encodeId(session)}/chats/${encodeId(chatId)}/picture`)
      if (!result?.url) return reply.code(204).send()
      const target = new URL(String(result.url))
      if (!['http:', 'https:'].includes(target.protocol)) return reply.code(204).send()
      const sameOrigin = target.origin === new URL(connection.baseUrl).origin
      const response = sameOrigin
        ? await waha.binary(connection, `${target.pathname}${target.search}`, 'image/*')
        : await fetch(target, { signal: AbortSignal.timeout(10_000) })
      if (!response.ok || !response.body) return reply.code(204).send()
      reply.type(response.headers.get('content-type') ?? 'image/jpeg').header('Cache-Control', 'private, max-age=3600')
      return Readable.fromWeb(response.body as never)
    } catch {
      // Фото необязательно: при ограничениях приватности или старом WAHA показываем инициалы.
      return reply.code(204).send()
    }
  })

  app.get('/api/connections/:connectionId/sessions/:session/chats/:chatId/presence', async (request) => {
    const { connectionId, session, chatId } = request.params as { connectionId: string; session: string; chatId: string }
    return waha.request(store.get(connectionId), `/api/${encodeId(session)}/presence/${encodeId(chatId)}`)
  })

  app.post('/api/connections/:connectionId/sessions/:session/chats/:chatId/presence/subscribe', async (request) => {
    const { connectionId, session, chatId } = request.params as { connectionId: string; session: string; chatId: string }
    return waha.request(store.get(connectionId), `/api/${encodeId(session)}/presence/${encodeId(chatId)}/subscribe`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    })
  })

  app.get('/api/connections/:connectionId/sessions/:session/chats/:chatId/messages', async (request) => {
    const { connectionId, session, chatId } = request.params as { connectionId: string; session: string; chatId: string }
    const query = request.query as { limit?: string; offset?: string }
    const limit = Math.min(Math.max(Number(query.limit) || 50, 1), 100)
    const offset = Math.max(Number(query.offset) || 0, 0)
    const route = `/api/${encodeId(session)}/chats/${encodeId(chatId)}/messages?limit=${limit}&offset=${offset}&downloadMedia=${config.downloadMedia}`
    const result = await waha.request(store.get(connectionId), route)
    const messages = Array.isArray(result) ? result.map((message) => withReactions(message, connectionId, session)) : []
    if (offset !== 0) return messages
    const known = new Set(messages.map((message) => message.id))
    const storedEvents = eventStore.list(connectionId, session, chatId).filter((message) => !known.has(message.id)).map((message) => ({
      ...message,
      reactions: reactionStore.list(connectionId, session, message.id),
    }))
    return [...messages, ...storedEvents]
  })

  app.post('/api/connections/:connectionId/sessions/:session/messages', async (request, reply) => {
    const { connectionId, session } = request.params as { connectionId: string; session: string }
    const input = body(request, textInput)
    const result = await waha.request(store.get(connectionId), '/api/sendText', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session, chatId: input.chatId, text: input.text, reply_to: input.replyTo }),
    })
    reply.code(201)
    return normalizeMessage(result, connectionId)
  })

  app.put('/api/connections/:connectionId/sessions/:session/reactions', async (request) => {
    const { connectionId, session } = request.params as { connectionId: string; session: string }
    const input = body(request, reactionInput)
    await waha.request(store.get(connectionId), '/api/reaction', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session, messageId: input.messageId, reaction: input.reaction }),
    })
    const reaction = normalizeReaction({ fromMe: true, timestamp: Date.now() / 1000, reaction: { text: input.reaction, messageId: input.messageId } })
    await reactionStore.save({ connectionId, session, ...reaction })
    return reaction
  })

  app.post('/api/connections/:connectionId/sessions/:session/files', async (request, reply) => {
    const { connectionId, session } = request.params as { connectionId: string; session: string }
    if (!request.isMultipart()) throw Object.assign(new Error('Ожидается multipart/form-data'), { statusCode: 400 })
    const file = await request.file()
    if (!file) throw Object.assign(new Error('Файл не выбран'), { statusCode: 400 })
    const buffer = await file.toBuffer()
    const fields = file.fields as Record<string, { value?: string }>
    const chatId = String(fields.chatId?.value ?? '')
    const caption = String(fields.caption?.value ?? '').slice(0, 4000)
    if (!chatId) throw Object.assign(new Error('Чат не выбран'), { statusCode: 400 })
    const isImage = file.mimetype.startsWith('image/') && !file.mimetype.includes('svg')
    const payload = {
      session,
      chatId,
      caption,
      file: { mimetype: file.mimetype, filename: file.filename, data: buffer.toString('base64') },
    }
    const result = await waha.request(store.get(connectionId), isImage ? '/api/sendImage' : '/api/sendFile', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    })
    reply.code(201)
    return normalizeMessage(result, connectionId)
  })

  app.post('/api/connections/:connectionId/sessions/:session/chats/:chatId/read', async (request) => {
    const { connectionId, session, chatId } = request.params as { connectionId: string; session: string; chatId: string }
    const connection = store.get(connectionId)
    // GOWS знает чат только в исходной форме события (@lid), а интерфейс
    // нормализует её в @c.us через SenderAlt — квитанция «прочитано» в
    // нормализованной форме молча не доходит (WAHA issue #1725). Пробуем
    // исходную форму первой, затем нормализованную; в каждом варианте —
    // сначала современный endpoint, потом устаревший sendSeen для старых WAHA.
    const candidates = unreadStore.chatIdForms(connectionId, session, chatId)
    const attempts: (() => Promise<unknown>)[] = []
    for (const candidate of candidates) {
      attempts.push(() => waha.request(connection, `/api/${encodeId(session)}/chats/${encodeId(candidate)}/messages/read`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
      }))
      attempts.push(() => waha.request(connection, '/api/sendSeen', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ session, chatId: candidate }),
      }))
    }
    let lastError: unknown
    for (const attempt of attempts) {
      try {
        const result = await attempt()
        // WAHA отправил квитанцию «прочитано» — сбрасываем серверную пометку
        // (по всем известным формам chatId) и оповещаем открытые вкладки.
        await unreadStore.clear(connectionId, session, ...candidates)
        events.publish({ connectionId, session, event: 'chat.read', payload: { chatId, chatIds: [...new Set(candidates)] }, receivedAt: new Date().toISOString() })
        return result
      } catch (error) { lastError = error }
    }
    // Ни один вариант не сработал: пометку оставляем — бейдж отражает реальное
    // состояние WhatsApp, повторное открытие чата попытается ещё раз.
    throw lastError
  })

  app.get('/api/connections/:connectionId/media', async (request, reply) => {
    const { connectionId } = request.params as { connectionId: string }
    const { url } = request.query as { url?: string }
    if (!url) throw Object.assign(new Error('URL не указан'), { statusCode: 400 })
    const connection = store.get(connectionId)
    let target: URL
    try {
      target = new URL(url)
    } catch {
      throw Object.assign(new Error('Некорректный URL файла'), { statusCode: 400 })
    }
    // Файлы WAHA всегда лежат на самом WAHA-сервере (/api/files/...), но ссылки
    // WAHA генерирует от WAHA_BASE_URL (по умолчанию http://localhost:3000) —
    // он может отличаться от адреса подключения (docker-имя хоста, IP, reverse
    // proxy). Берём из ссылки только путь и всегда качаем через baseUrl
    // подключения: это чинит несовпадение origin и при этом не позволяет
    // использовать прокси для запросов к чужим хостам (SSRF).
    if (!target.pathname.startsWith('/api/files/')) {
      throw Object.assign(new Error('Недопустимый адрес файла'), { statusCode: 400 })
    }
    const response = await waha.binary(connection, `${target.pathname}${target.search}`, 'application/octet-stream', config.mediaTimeoutMs)
    reply.type(response.headers.get('content-type') ?? 'application/octet-stream').header('Cache-Control', 'private, max-age=86400')
    return Readable.fromWeb(response.body as never)
  })

  app.get('/api/events', async (request, reply) => {
    const query = request.query as { connectionId?: string; session?: string }
    reply.hijack()
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    })
    reply.raw.write(': connected\n\n')
    const send = (event: DeskEvent) => {
      reply.raw.write(`event: waha\ndata: ${JSON.stringify(event)}\n\n`)
    }
    const unsubscribe = events.subscribe(query, send)
    const heartbeat = setInterval(() => reply.raw.write(': heartbeat\n\n'), 20_000)
    request.raw.on('close', () => {
      clearInterval(heartbeat)
      unsubscribe()
    })
  })

  const webhookHandler = async (request: FastifyRequest, reply: FastifyReply) => {
    const raw = (request as FastifyRequest & { rawBody: Buffer }).rawBody
    const signature = String(request.headers['x-webhook-hmac'] ?? '')
    const expected = createHmac('sha512', config.webhookSecret).update(raw).digest('hex')
    if (!signature || !secureEqual(signature, expected)) return reply.code(401).send({ error: 'Неверная подпись webhook' })

    const envelope = request.body as Record<string, unknown>
    const metadata = (typeof envelope.metadata === 'object' && envelope.metadata ? envelope.metadata : {}) as Record<string, unknown>
    const params = request.params as { connectionId?: string }
    let connectionId = params.connectionId
    if (!connectionId) connectionId = String(request.headers['x-waha-desk-connection'] ?? metadata['wahaDesk.connectionId'] ?? '')
    if (!connectionId) {
      const connections = store.list()
      if (connections.length === 1) connectionId = connections[0].id
    }
    if (!connectionId || !store.list().some((item) => item.id === connectionId)) {
      return reply.code(202).send({ ok: true, ignored: 'unknown-connection' })
    }
    const payload = (typeof envelope.payload === 'object' && envelope.payload ? envelope.payload : {}) as Record<string, unknown>
    const event = String(envelope.event ?? '')
    const session = String(envelope.session ?? '')
    const dedupeKey = String(request.headers['x-webhook-request-id'] ?? `${event}:${session}:${payload.id ?? ''}:${payload.ack ?? ''}:${payload.timestamp ?? ''}:${JSON.stringify(payload.reaction ?? '')}`)
    const result = await processWahaEvent(connectionId, envelope, dedupeKey)
    if (result?.ignored === 'no-event-or-session') return reply.code(400).send({ error: 'В событии нет event или session' })
    if (result?.ignored === 'reaction-without-message-id') return reply.code(400).send({ error: 'В реакции нет messageId' })
    return result ?? { ok: true }
  }
  app.post('/api/webhooks/waha', webhookHandler)
  app.post('/api/webhooks/waha/:connectionId', webhookHandler)

  const dist = path.resolve('dist')
  if (existsSync(path.join(dist, 'index.html'))) {
    await app.register(fastifyStatic, { root: dist, prefix: '/', index: ['index.html'] })
    app.setNotFoundHandler((request, reply) => {
      if (request.url.startsWith('/api/')) return reply.code(404).send({ error: 'API-метод не найден' })
      return reply.type('text/html').sendFile('index.html')
    })
  }

  app.setErrorHandler((error, request, reply) => {
    const failure = error as Error & { statusCode?: number }
    const statusCode = error instanceof WahaError ? error.statusCode : (failure.statusCode ?? 500)
    if (statusCode >= 500) request.log.error({ route: request.url, error: failure.message }, 'request failed')
    reply.code(statusCode).send({ error: failure.message || 'Внутренняя ошибка' })
  })

  app.addHook('onClose', async () => {
    await Promise.all([waha.close(), reactionStore.close(), eventStore.close(), unreadStore.close()])
    await wahaSockets?.close()
  })
  return app
}
