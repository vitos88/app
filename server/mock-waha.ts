import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify'
import { WebSocketServer, type WebSocket } from 'ws'
import type { WahaRecord } from './waha.js'

const names = ['Анна Смирнова', 'Илья Волков', 'Команда продаж', 'Мария Орлова', 'Дмитрий Ким', 'Поддержка клиентов', 'Елена Морозова', 'Алексей Соколов']
const phrases = ['Добрый день! Подскажите по заказу?', 'Спасибо, всё получилось.', 'Отправлю подробности чуть позже.', 'Да, давайте созвонимся завтра.', 'Проверил — всё корректно.', 'Здравствуйте! Нужна помощь с настройкой.']
const sessions = Array.from({ length: 1000 }, (_, index) => ({
  name: index === 0 ? 'default' : index === 1 ? 'sales_001' : `account_${String(index + 1).padStart(4, '0')}`,
  status: index % 17 === 0 && index > 2 ? 'SCAN_QR_CODE' : index % 29 === 0 && index > 2 ? 'STOPPED' : 'WORKING',
  engine: { engine: 'WEBJS' },
  me: index % 17 === 0 && index > 2 ? null : { id: `7900${String(1000000 + index).slice(-7)}@c.us`, pushName: index < 2 ? 'WAHA Demo' : `Account ${index + 1}` },
  config: { webhooks: [{ events: ['message'] }] },
}))
const chats = Array.from({ length: 137 }, (_, index) => ({
  id: index % 9 === 8 ? `1200000${index}@g.us` : `79001${String(1000000 + index).slice(-7)}@c.us`,
  name: index % 9 === 8 ? `${names[index % names.length]} · группа` : names[index % names.length] + (index > 7 ? ` ${index + 1}` : ''),
  picture: null,
  lastMessage: { id: `false_79001000000@c.us_DEMO${index}`, timestamp: Math.floor(Date.now() / 1000) - index * 370, from: `79001${String(1000000 + index).slice(-7)}@c.us`, to: '79000000000@c.us', fromMe: index % 3 === 0, body: phrases[index % phrases.length], hasMedia: false, ack: 3 },
  _chat: { unreadCount: index % 11 === 0 ? index % 4 + 1 : 0 },
}))
const messages = new Map<string, WahaRecord[]>()
const wsClients = new Set<WebSocket>()
// Лог chatId всех попыток квитанции «прочитано» (методы /messages/read и sendSeen).
const readLog: string[] = []
function broadcast(envelope: WahaRecord) {
  for (const client of wsClients) {
    if (client.readyState === client.OPEN) client.send(JSON.stringify(envelope))
  }
}
function history(chatId: string) {
  if (messages.has(chatId)) return messages.get(chatId)!
  const now = Math.floor(Date.now() / 1000)
  const result = Array.from({ length: 124 }, (_, index) => ({
    id: `${index % 2 ? 'true' : 'false'}_${chatId}_MSG${index}`,
    timestamp: now - (124 - index) * 900,
    from: index % 2 ? '79000000000@c.us' : chatId,
    to: index % 2 ? chatId : '79000000000@c.us',
    participant: chatId.endsWith('@g.us') && !index % 2 ? '79001111111@c.us' : undefined,
    fromMe: index % 2 === 1,
    body: index === 121 ? 'Отлично, тогда встречаемся завтра в 11:00.' : index === 120 ? 'Да, всё согласовано. Ожидаю подтверждение.' : phrases[index % phrases.length],
    hasMedia: false,
    ack: 3,
  }))
  result[114] = { ...result[114], body: '', fromMe: false, _data: { Info: { Type: 'event' }, Message: { eventMessage: {
    name: 'Название', description: 'Проверка карточки мероприятия', startTime: now + 86_400, endTime: now + 93_600,
    location: { name: 'Тестовая площадка' }, extraGuestsAllowed: true, goingCount: 1,
  } } } }
  result[115] = { ...result[115], body: '', fromMe: false, from: '124554135482507@lid', to: null, _data: {
    Info: { Type: 'poll', SenderAlt: `${chatId.split('@')[0]}@s.whatsapp.net` },
    Message: { pollCreationMessageV3: { name: 'Вопрос', options: [{ optionName: '1' }, { optionName: '2' }], selectableOptionsCount: 0, pollContentType: 1, pollType: 0 } },
  } }
  result[116] = { ...result[116], body: '', type: 'location', location: { latitude: '55.7558', longitude: '37.6173', description: 'Москва, Красная площадь' } }
  result[117] = { ...result[117], body: '', type: 'contact', vCards: ['BEGIN:VCARD\nVERSION:3.0\nFN:Иван Петров\nORG:ООО Пример\nTEL;type=CELL;waid=79001234567:+7 900 123-45-67\nEND:VCARD'] }
  result[118] = { ...result[118], body: 'Схема подключения WAHA Desk', hasMedia: true, media: { url: `http://localhost:${process.env.MOCK_PORT ?? 3000}/api/files/demo.svg`, mimetype: 'image/svg+xml', filename: 'waha-desk.svg' } }
  result[120] = { ...result[120], _data: { reactions: [{ text: '❤️', key: { fromMe: false, participant: chatId }, senderTimestampMs: now * 1000 }] } }
  messages.set(chatId, result)
  return result
}

export async function buildMockWaha() {
  const app = Fastify({ logger: false })
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => { try { done(null, body ? JSON.parse(body as string) : {}) } catch (error) { done(error as Error, undefined) } })
  // Тестовый эндпоинт: разослать событие подписчикам ws://<mock>/ws (как это делает настоящий WAHA).
  app.post('/demo/emit', async (request) => {
    const envelope = request.body as WahaRecord
    broadcast({ id: `evt_mock_${Date.now()}`, ...envelope })
    return { sent: wsClients.size }
  })
  app.get('/api/sessions', async () => sessions)
  app.post('/api/sessions', async (request, reply) => {
    const { name } = request.body as { name: string }
    if (sessions.some((item) => item.name === name)) return reply.code(409).send({ message: 'Session already exists' })
    const session = { name, status: 'SCAN_QR_CODE', engine: { engine: 'WEBJS' }, me: null, config: {} }
    sessions.unshift(session)
    reply.code(201)
    return session
  })
  app.post('/api/sessions/:session/actions/:action', async () => ({ message: 'not a WAHA route' }))
  app.post('/api/sessions/:session/:action', async (request) => {
    const { session: name, action } = request.params as { session: string; action: string }
    const session = sessions.find((item) => item.name === name)
    if (!session) return { name, status: 'FAILED' }
    session.status = action === 'stop' ? 'STOPPED' : action === 'logout' ? 'SCAN_QR_CODE' : action === 'restart' ? 'SCAN_QR_CODE' : 'WORKING'
    return session
  })
  app.get('/api/:session/chats/overview', async (request) => {
    const { session } = request.params as { session: string }
    if (session === 'fallback') return []
    const query = request.query as { limit?: string; offset?: string }
    const offset = Number(query.offset ?? 0), limit = Number(query.limit ?? 50)
    return chats.slice(offset, offset + limit)
  })
  app.get('/api/:session/chats', async () => [{
    id: '79009999998@c.us', name: 'Резервная загрузка', unreadCount: 2,
    messageTimestamp: 1_700_000_000, archived: false,
  }])
  app.get('/api/:session/chats/:chatId/picture', async () => ({ url: `http://localhost:${process.env.MOCK_PORT ?? 3000}/api/files/avatar.svg` }))
  app.post('/api/:session/presence/:chatId/subscribe', async () => ({ success: true }))
  app.get('/api/:session/presence/:chatId', async (request) => {
    const { chatId } = request.params as { chatId: string }
    return { id: chatId, presences: [{ participant: chatId, lastKnownPresence: 'offline', lastSeen: 1_700_000_000 }] }
  })
  app.get('/api/:session/chats/:chatId/messages', async (request) => {
    const { chatId } = request.params as { chatId: string }
    const query = request.query as { limit?: string; offset?: string }
    const offset = Number(query.offset ?? 0), limit = Number(query.limit ?? 50)
    return [...history(chatId)].reverse().slice(offset, offset + limit)
  })
  app.post('/api/:session/chats/:chatId/messages/read', async (request, reply) => {
    const { chatId } = request.params as { chatId: string }
    readLog.push(chatId)
    // Симуляция GOWS (WAHA issue #1725): чат известен движку только в исходной
    // @lid-форме события, нормализованный @c.us не находится — квитанция не уходит.
    if (chatId === '790011000005@c.us' || chatId === '790011000006@c.us' || chatId === '5550002@lid') {
      return reply.code(404).send({ message: 'chat not found' })
    }
    const chat = chats.find((item) => item.id === chatId)
    if (chat?._chat) chat._chat.unreadCount = 0
    return { ids: [] }
  })
  // Устаревший endpoint старых сборок WAHA — фолбэк, если современный вернул 404.
  app.post('/api/sendSeen', async (request) => {
    const input = request.body as { chatId?: string }
    if (input.chatId) readLog.push(input.chatId)
    const chat = chats.find((item) => item.id === input.chatId)
    if (chat?._chat) chat._chat.unreadCount = 0
    return { ok: true }
  })
  app.get('/demo/read-log', async () => ({ attempts: [...readLog] }))
  app.post('/demo/read-log', async () => { readLog.length = 0; return { ok: true } })
  app.put('/api/reaction', async (request) => {
    const input = request.body as { messageId: string; reaction: string }
    for (const historyMessages of messages.values()) {
      const target = historyMessages.find((message) => message.id === input.messageId)
      if (!target) continue
      const internal = (typeof target._data === 'object' && target._data ? target._data : {}) as WahaRecord
      const current = Array.isArray(internal.reactions) ? internal.reactions as WahaRecord[] : []
      internal.reactions = current.filter((item) => !(typeof item.key === 'object' && item.key && (item.key as WahaRecord).fromMe))
      if (input.reaction) internal.reactions.push({ text: input.reaction, key: { fromMe: true }, senderTimestampMs: Date.now() })
      target._data = internal
    }
    return { messageId: input.messageId, reaction: input.reaction }
  })
  app.post('/api/sendText', async (request, reply) => {
    const input = request.body as { chatId: string; text: string; reply_to?: string }
    const message = { id: `true_${input.chatId}_${Date.now()}`, chatId: input.chatId, timestamp: Math.floor(Date.now() / 1000), from: '79000000000@c.us', to: input.chatId, fromMe: true, body: input.text, hasMedia: false, ack: 1, replyTo: input.reply_to ? { id: input.reply_to, body: 'Исходное сообщение' } : null }
    history(input.chatId).push(message)
    const existing = chats.find((item) => item.id === input.chatId)
    if (existing) existing.lastMessage = message
    else chats.unshift({ id: input.chatId, name: `+${input.chatId.split('@')[0]}`, picture: null, lastMessage: message, _chat: { unreadCount: 0 } })
    reply.code(201)
    return message
  })
  const sendFile = async (request: FastifyRequest, reply: FastifyReply) => {
    const input = request.body as { chatId: string; caption: string; file: { mimetype: string; filename: string } }
    const message = { id: `true_${input.chatId}_${Date.now()}`, timestamp: Math.floor(Date.now() / 1000), from: '79000000000@c.us', to: input.chatId, fromMe: true, body: input.caption, hasMedia: true, media: { url: null, mimetype: input.file.mimetype, filename: input.file.filename }, ack: 1 }
    history(input.chatId).push(message)
    reply.code(201)
    return message
  }
  app.post('/api/sendFile', sendFile)
  app.post('/api/sendImage', sendFile)
  app.get('/api/:session/auth/qr', async (_request, reply) => {
    const cells = Array.from({ length: 144 }, (_, i) => (i * 7 + Math.floor(i / 12) * 3) % 5 < 2 ? `<rect x="${8 + (i % 12) * 16}" y="${8 + Math.floor(i / 12) * 16}" width="13" height="13" rx="2"/>` : '').join('')
    return reply.type('image/svg+xml').send(`<svg xmlns="http://www.w3.org/2000/svg" width="220" height="220" viewBox="0 0 208 208"><rect width="208" height="208" rx="12" fill="white"/><g fill="#173f36">${cells}</g></svg>`)
  })
  app.post('/api/:session/auth/request-code', async () => ({ code: 'DEMO-2026' }))
  app.get('/api/files/avatar.svg', async (_request, reply) => reply.type('image/svg+xml').send('<svg xmlns="http://www.w3.org/2000/svg" width="160" height="160" viewBox="0 0 160 160"><rect width="160" height="160" fill="#c8ead9"/><circle cx="80" cy="61" r="29" fill="#38856b"/><path d="M27 153c4-39 24-57 53-57s49 18 53 57" fill="#38856b"/></svg>'))
  app.get('/api/files/demo.svg', async (_request, reply) => reply.type('image/svg+xml').send('<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360" viewBox="0 0 640 360"><rect width="640" height="360" rx="24" fill="#173f36"/><circle cx="110" cy="180" r="55" fill="#85ddb0"/><text x="195" y="170" font-family="sans-serif" font-size="34" font-weight="700" fill="white">WAHA Desk</text><text x="195" y="210" font-family="sans-serif" font-size="20" fill="#b8d8cb">Демонстрационное вложение</text></svg>'))
  return app
}

async function main() {
  const app = await buildMockWaha()
  await app.listen({ host: '0.0.0.0', port: Number(process.env.MOCK_PORT ?? 3000) })
  const server = app.server
  if (server) {
    const wss = new WebSocketServer({ server, path: '/ws' })
    wss.on('connection', (socket) => {
      wsClients.add(socket)
      socket.on('close', () => wsClients.delete(socket))
      socket.send(JSON.stringify({ id: `evt_mock_hello_${Date.now()}`, event: 'engine.event', session: '*', payload: { hello: 'mock-waha' } }))
    })
  }
  console.log('Демо WAHA: http://localhost:3000 (1000 сессий, API key: любой или пусто, WS: ws://localhost:3000/ws)')
}

if (process.argv[1]?.endsWith('mock-waha.ts')) void main()
