import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createHmac } from 'node:crypto'
import { spawn, type ChildProcess } from 'node:child_process'
import { createServer } from 'node:net'
import { ReactionStore } from './reactions.js'
import { EventStore } from './events-store.js'
import { UnreadStore } from './unread-store.js'
import { normalizeMessage } from './waha.js'

const dataDir = await mkdtemp(path.join(tmpdir(), 'waha-desk-'))
const children: ChildProcess[] = []
const headers = { authorization: 'Bearer test-access-token', 'content-type': 'application/json' }
let connectionId = ''

async function freePort() {
  const server = createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  await new Promise<void>((resolve) => server.close(() => resolve()))
  return port
}

async function start(file: string, env: Record<string, string>) {
  const child = spawn(process.execPath, ['--import', 'tsx', file], {
    env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'],
  })
  children.push(child)
  child.stderr.on('data', (chunk) => process.stderr.write(chunk))
  return child
}

// Асинхронные каналы (WebSocket) обрабатывают события не мгновенно — ждём условие.
async function waitFor(check: () => Promise<boolean>, ms = 5000) {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (await check()) return true
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  return false
}

async function waitReady(url: string) {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try { if ((await fetch(url)).ok) return } catch { /* Сервис ещё запускается. */ }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(`Service did not start: ${url}`)
}

const mockPort = await freePort()
const appPort = await freePort()
const wsAppPort = await freePort()
const baseUrl = `http://127.0.0.1:${mockPort}`
const appUrl = `http://127.0.0.1:${appPort}`
await start('server/mock-waha.ts', { MOCK_PORT: String(mockPort) })
await waitReady(`${baseUrl}/api/sessions`)
await start('server/index.ts', {
  PORT: String(appPort), HOST: '127.0.0.1', APP_ACCESS_TOKEN: 'test-access-token', APP_SECRET: 'test-app-secret',
  WEBHOOK_SECRET: 'test-webhook-secret', WAHA_TIMEOUT_MS: '5000', LOG_LEVEL: 'silent', DATA_DIR: dataDir,
})
await waitReady(`${appUrl}/api/health`)

// Второй инстанс в режиме WAHA_WS_MODE=on: события WAHA приходят по WebSocket.
const wsDataDir = await mkdtemp(path.join(tmpdir(), 'waha-desk-ws-'))
await start('server/index.ts', {
  PORT: String(wsAppPort), HOST: '127.0.0.1', APP_ACCESS_TOKEN: 'test-access-token', APP_SECRET: 'test-app-secret',
  WEBHOOK_SECRET: 'test-webhook-secret', WAHA_WS_MODE: 'on', WAHA_TIMEOUT_MS: '5000', LOG_LEVEL: 'silent', DATA_DIR: wsDataDir,
})
const wsAppUrl = `http://127.0.0.1:${wsAppPort}`
await waitReady(`${wsAppUrl}/api/health`)

async function request(method: string, route: string, body?: unknown, extraHeaders: Record<string, string> = {}) {
  const response = await fetch(`${appUrl}${route}`, {
    method, headers: { ...headers, ...extraHeaders },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  })
  return { status: response.status, data: await response.json() }
}

function webhookPayload() {
  return JSON.stringify({ event: 'message', session: 'default', payload: { id: `false_1@c.us_hook_${Date.now()}`, timestamp: 1, from: '1@c.us', to: '2@c.us', body: 'hook', fromMe: false } })
}
function signedHeaders(payload: string, id = `test-${Date.now()}`) {
  return { 'content-type': 'application/json', 'x-webhook-hmac': createHmac('sha512', 'test-webhook-secret').update(payload).digest('hex'), 'x-webhook-request-id': id }
}

test('нормализует структурированную ошибку медиа в безопасный текст', () => {
  const normalized = normalizeMessage({
    id: 'media-error-message',
    from: '79001100000@c.us',
    to: '79000000000@c.us',
    fromMe: false,
    timestamp: 1,
    hasMedia: true,
    body: '',
    media: {
      url: 'https://waha.example/media/file',
      mimetype: 'image/jpeg',
      filename: 'photo.jpg',
      error: {
        code: 'MEDIA_DOWNLOAD_FAILED',
        details: 'Файл недоступен',
        metadata: { retry: false },
        nonRetriable: true,
      },
    },
  }, 'connection-test')

  assert.equal(normalized.media?.error, 'Файл недоступен')
  assert.equal(typeof normalized.media?.error, 'string')
  assert.equal(normalized.media?.mimetype, 'image/jpeg')
  assert.equal(normalized.media?.filename, 'photo.jpg')
  assert.match(normalized.media?.url ?? '', /^\/api\/connections\/connection-test\/media\?url=/)
})

test('восстанавливает счётчик непрочитанных после перезапуска', async () => {
  const unreadDir = await mkdtemp(path.join(tmpdir(), 'waha-unread-'))
  const first = new UnreadStore(unreadDir)
  await first.init()
  await first.bump('connection', 'default', '1@c.us', 'm1')
  // Дубль того же id (message + message.any, два канала) не удваивает счётчик.
  await first.bump('connection', 'default', '1@c.us', 'm1')
  await first.bump('connection', 'default', '1@c.us', 'm2')
  await first.bump('connection', 'default', '2@c.us', 'm3')
  const second = new UnreadStore(unreadDir)
  await second.init()
  assert.equal(second.count('connection', 'default', '1@c.us'), 2)
  assert.equal(second.count('connection', 'default', '2@c.us'), 1)
  assert.deepEqual(second.list('connection', 'default'), { '1@c.us': 2, '2@c.us': 1 })
  await second.clear('connection', 'default', '1@c.us')
  await second.clearConnection('connection')
  const third = new UnreadStore(unreadDir)
  await third.init()
  assert.deepEqual(third.list('connection', 'default'), {})
})

test('защищает API и принимает верный токен', async () => {
  assert.equal((await request('GET', '/api/connections', undefined, { authorization: '' })).status, 401)
  const response = await request('GET', '/api/connections')
  assert.equal(response.status, 200)
  assert.deepEqual(response.data, [])
})

test('сохраняет добавление и удаление реакции между перезапусками', async () => {
  const reactionDir = await mkdtemp(path.join(tmpdir(), 'waha-reactions-'))
  const base = { connectionId: 'connection', session: 'default', messageId: 'message-1', fromMe: true, timestamp: 1 }
  const first = new ReactionStore(reactionDir)
  await first.init()
  await first.save({ ...base, text: '👍' })
  const second = new ReactionStore(reactionDir)
  await second.init()
  assert.equal(second.list(base.connectionId, base.session, base.messageId)[0].text, '👍')
  await second.save({ ...base, text: '', timestamp: 2 })
  const third = new ReactionStore(reactionDir)
  await third.init()
  assert.equal(third.list(base.connectionId, base.session, base.messageId)[0].text, '')
})

test('подключает 1000 сессий и не сохраняет ключ открытым текстом', async () => {
  const response = await request('POST', '/api/connections', { label: 'Test', baseUrl, apiKey: 'very-secret-waha-key' })
  assert.equal(response.status, 201)
  connectionId = response.data.connection.id
  assert.equal(response.data.sessions.length, 1000)
  assert.equal('apiKey' in response.data.connection, false)
  const stored = await readFile(path.join(dataDir, 'connections.json'), 'utf8')
  assert.equal(stored.includes('very-secret-waha-key'), false)
})

test('возвращает страницы чатов и сообщений', async () => {
  const chats = await request('GET', `/api/connections/${connectionId}/sessions/default/chats?limit=50&offset=0`)
  assert.equal(chats.status, 200)
  assert.equal(chats.data.length, 50)
  const chatId = encodeURIComponent(chats.data[0].id)
  assert.match(chats.data[0].picture, /\/picture$/)
  const presence = await request('GET', `/api/connections/${connectionId}/sessions/default/chats/${chatId}/presence`)
  assert.equal(presence.status, 200)
  assert.equal(presence.data.presences[0].lastSeen, 1_700_000_000)
  const picture = await fetch(`${appUrl}/api/connections/${connectionId}/sessions/default/chats/${chatId}/picture`, { headers })
  assert.equal(picture.status, 200)
  assert.match(picture.headers.get('content-type') ?? '', /image\/svg\+xml/)
  assert.match(await picture.text(), /<svg/)
  const messages = await request('GET', `/api/connections/${connectionId}/sessions/default/chats/${chatId}/messages?limit=50&offset=0`)
  assert.equal(messages.status, 200)
  assert.equal(messages.data.length, 50)
  assert.ok(messages.data[0].chatId)
  const withReaction = messages.data.find((message) => message.id.endsWith('_MSG120'))
  assert.equal(withReaction.reactions[0].text, '❤️')
  assert.equal(withReaction.reactions[0].fromMe, false)
  const withLocation = messages.data.find((message) => message.id.endsWith('_MSG116'))
  assert.deepEqual(withLocation.location, { latitude: 55.7558, longitude: 37.6173, description: 'Москва, Красная площадь' })
  const withContact = messages.data.find((message) => message.id.endsWith('_MSG117'))
  assert.equal(withContact.contacts[0].name, 'Иван Петров')
  assert.equal(withContact.contacts[0].organization, 'ООО Пример')
  assert.equal(withContact.contacts[0].phone, '+7 900 123-45-67')
  const withPoll = messages.data.find((message) => message.id.endsWith('_MSG115'))
  assert.equal(withPoll.chatId, chats.data[0].id)
  assert.equal(withPoll.type, 'poll')
  assert.equal(withPoll.poll.question, 'Вопрос')
  assert.deepEqual(withPoll.poll.options.map((option: { name: string }) => option.name), ['1', '2'])
  assert.equal(withPoll.poll.multipleAnswers, true)
  const withEvent = messages.data.find((message) => message.id.endsWith('_MSG114'))
  assert.equal(withEvent.type, 'event')
  assert.equal(withEvent.event.name, 'Название')
  assert.equal(withEvent.event.location, 'Тестовая площадка')
  assert.equal(withEvent.event.goingCount, 1)
  assert.equal(withEvent.event.extraGuestsAllowed, true)
})

test('отдаёт медиа по ссылке WAHA с другим origin, чем адрес подключения', async () => {
  // WAHA генерирует ссылки на файлы от WAHA_BASE_URL (по умолчанию
  // http://localhost:3000) — он может отличаться от baseUrl подключения
  // (docker-имя хоста, IP, reverse proxy). Прокси обязан брать из ссылки
  // только путь /api/files/... и обращаться к настроенному WAHA, иначе
  // все вложения показываются кнопкой «Файл недоступен».
  const chats = await request('GET', `/api/connections/${connectionId}/sessions/default/chats?limit=50&offset=0`)
  const chatId = encodeURIComponent(chats.data[0].id)
  const messages = await request('GET', `/api/connections/${connectionId}/sessions/default/chats/${chatId}/messages?limit=50&offset=0`)
  const withMedia = messages.data.find((message: { id: string }) => message.id.endsWith('_MSG118'))
  assert.ok(withMedia.media?.url, 'у сообщения с медиа должен быть прокси-URL')
  // Ссылка от WAHA указывает на localhost, а подключение — на 127.0.0.1.
  const rawUrl = decodeURIComponent(withMedia.media.url.split('url=')[1])
  assert.match(rawUrl, /^http:\/\/localhost:\d+\/api\/files\//)
  const media = await fetch(`${appUrl}${withMedia.media.url}`, { headers })
  assert.equal(media.status, 200, `прокси медиа вернул ${media.status} для ${rawUrl}`)
  assert.match(media.headers.get('content-type') ?? '', /image\/svg\+xml/)
  assert.match(await media.text(), /WAHA Desk/)
  // Прокси по-прежнему нельзя увести на произвольный путь: не /api/files/ → 400.
  const foreign = await fetch(`${appUrl}/api/connections/${connectionId}/media?url=${encodeURIComponent('http://localhost:43805/api/other/secret')}`, { headers })
  assert.equal(foreign.status, 400)
})

test('сохраняет мероприятие из webhook и возвращает его с историей', async () => {
  const chatId = '79001100000@c.us'
  const messageId = `false_${chatId}_EVENT_WEBHOOK`
  const payload = JSON.stringify({
    event: 'message', session: 'default',
    payload: {
      id: messageId, timestamp: 1_700_000_100, from: chatId, to: '79000000000@c.us', fromMe: false, hasMedia: false,
      _data: { Info: { Type: 'event' }, Message: { eventMessage: {
        name: 'Сохранённое мероприятие', description: 'Описание', startTime: 1_700_100_000, endTime: 1_700_103_600,
        location: { name: 'Офис' }, extraGuestsAllowed: false,
      } } },
    },
  })
  const webhook = await request('POST', `/api/webhooks/waha/${connectionId}`, payload, { authorization: '', ...signedHeaders(payload, 'event-message-1') })
  assert.equal(webhook.status, 200)
  assert.deepEqual(webhook.data, { ok: true })
  const restored = new EventStore(dataDir)
  await restored.init()
  const saved = restored.list(connectionId, 'default', chatId)
  assert.equal(saved.length, 1, JSON.stringify({ connectionId, saved }))
  assert.equal(saved[0].id, messageId)
  const messages = await request('GET', `/api/connections/${connectionId}/sessions/default/chats/${encodeURIComponent(chatId)}/messages?limit=50&offset=0`)
  const card = messages.data.find((message) => message.id === messageId)
  assert.equal(card.event.name, 'Сохранённое мероприятие')
  assert.equal(card.event.location, 'Офис')
  assert.equal(card.event.startTime, 1_700_100_000)
})

test('использует /chats, если overview вернул пустой список', async () => {
  const response = await request('GET', `/api/connections/${connectionId}/sessions/fallback/chats?limit=50&offset=0`)
  assert.equal(response.status, 200)
  assert.equal(response.data.length, 1)
  assert.equal(response.data[0].name, 'Резервная загрузка')
  assert.equal(response.data[0].unreadCount, 2)
  assert.equal(response.data[0].timestamp, 1_700_000_000)
})

test('отправляет сообщение и создаёт новый чат', async () => {
  const response = await request('POST', `/api/connections/${connectionId}/sessions/default/messages`, { chatId: '79009999999@c.us', text: 'Тестовое сообщение' })
  assert.equal(response.status, 201)
  assert.equal(response.data.body, 'Тестовое сообщение')
  assert.equal(response.data.fromMe, true)
})

test('ставит, возвращает в истории и удаляет реакцию через WAHA API', async () => {
  const route = `/api/connections/${connectionId}/sessions/default/reactions`
  const messageId = 'false_79001100000@c.us_MSG120'
  const messagesRoute = `/api/connections/${connectionId}/sessions/default/chats/${encodeURIComponent('79001100000@c.us')}/messages?limit=50&offset=0`
  const loadMessage = async () => {
    const messages = await request('GET', messagesRoute)
    return messages.data.find((message) => message.id === messageId)
  }
  const added = await request('PUT', route, { messageId, reaction: '👍' })
  assert.equal(added.status, 200)
  assert.equal(added.data.messageId, messageId)
  assert.equal(added.data.text, '👍')
  assert.equal(added.data.fromMe, true)
  const withAdded = await loadMessage()
  assert.equal(withAdded.reactions.filter((reaction) => reaction.text === '👍' && reaction.fromMe).length, 1)
  assert.equal(withAdded.reactions.filter((reaction) => reaction.text === '❤️').length, 1)
  const removed = await request('PUT', route, { messageId, reaction: '' })
  assert.equal(removed.status, 200)
  assert.equal(removed.data.text, '')
  const withRemoved = await loadMessage()
  assert.equal(withRemoved.reactions.some((reaction) => reaction.text === '👍' && reaction.fromMe), false)
  assert.equal(withRemoved.reactions.some((reaction) => reaction.text === '❤️'), true)
})

test('проверяет HMAC webhook и отклоняет подделку', async () => {
  const payload = webhookPayload()
  const invalid = await request('POST', '/api/webhooks/waha', payload, { authorization: '', 'x-webhook-hmac': 'bad' })
  assert.equal(invalid.status, 401)
  const valid = await request('POST', '/api/webhooks/waha', payload, { authorization: '', ...signedHeaders(payload) })
  assert.equal(valid.status, 200)
  assert.equal(valid.data.ok, true)
})

test('считает непрочитанные на сервере и сбрасывает их при прочтении', async () => {
  const chatId = '790011000001@c.us'
  const chatsRoute = `/api/connections/${connectionId}/sessions/default/chats?limit=50&offset=0`
  const target = async () => (await request('GET', chatsRoute)).data.find((chat: { id: string }) => chat.id === chatId)
  const incoming = (id: string, event = 'message') => JSON.stringify({
    event, session: 'default',
    payload: { id, timestamp: Date.now() / 1000, from: chatId, to: '79000000000@c.us', fromMe: false, body: 'непрочитанное' },
  })
  const send = (payload: string, id: string) => request('POST', `/api/webhooks/waha/${connectionId}`, payload, { authorization: '', ...signedHeaders(payload, id) })

  const first = incoming('false_unread_1')
  await send(first, 'unread-1')
  // Дубль message.any с тем же id сообщения не удваивает счётчик.
  const duplicate = incoming('false_unread_1', 'message.any')
  await send(duplicate, 'unread-1-any')
  assert.equal((await target()).unreadCount, 1)

  const second = incoming('false_unread_2')
  await send(second, 'unread-2')
  assert.equal((await target()).unreadCount, 2)

  // Открытие чата (POST .../read) отправляет sendSeen и сбрасывает счётчик.
  const read = await request('POST', `/api/connections/${connectionId}/sessions/default/chats/${encodeURIComponent(chatId)}/read`, '{}')
  assert.equal(read.status, 200)
  assert.equal((await target()).unreadCount, 0)
})

test('квитанция message.ack READ снимает пометку: чат прочитан на другом устройстве', async () => {
  const chatId = '790011000003@c.us'
  const chatsRoute = `/api/connections/${connectionId}/sessions/default/chats?limit=50&offset=0`
  const target = async () => (await request('GET', chatsRoute)).data.find((chat: { id: string }) => chat.id === chatId)
  const incoming = (id: string) => JSON.stringify({
    event: 'message', session: 'default',
    payload: { id, timestamp: Date.now() / 1000, from: chatId, to: '79000000000@c.us', fromMe: false, body: 'прочитаю с телефона' },
  })
  await request('POST', `/api/webhooks/waha/${connectionId}`, incoming('false_ack_read_1'), { authorization: '', ...signedHeaders(incoming('false_ack_read_1'), 'ack-read-1') })
  await request('POST', `/api/webhooks/waha/${connectionId}`, incoming('false_ack_read_2'), { authorization: '', ...signedHeaders(incoming('false_ack_read_2'), 'ack-read-2') })
  assert.equal((await target()).unreadCount, 2)

  // Телефон прочитал чат: движок присылает квитанцию READ по конкретным сообщениям
  // (реальная форма GOWS — ack: 3, ackName: "READ", WAHA issue #1492).
  const readReceipt = JSON.stringify({
    event: 'message.ack', session: 'default',
    payload: { id: 'false_ack_read_1', from: chatId, to: null, fromMe: false, ack: 3, ackName: 'READ' },
  })
  await request('POST', `/api/webhooks/waha/${connectionId}`, readReceipt, { authorization: '', ...signedHeaders(readReceipt, 'ack-read-r1') })
  // Открытие чата на телефоне помечает прочитанными все сообщения сразу.
  assert.equal((await target()).unreadCount, 0)
})

test('квитанция READ без ackName (старые WAHA, ack=4) и PLAYED тоже снимают пометку', async () => {
  const chatId = '790011000004@c.us'
  const chatsRoute = `/api/connections/${connectionId}/sessions/default/chats?limit=50&offset=0`
  const target = async () => (await request('GET', chatsRoute)).data.find((chat: { id: string }) => chat.id === chatId)
  const incoming = JSON.stringify({
    event: 'message', session: 'default',
    payload: { id: 'false_ack_read_3', timestamp: Date.now() / 1000, from: chatId, to: '79000000000@c.us', fromMe: false, body: 'голосовое' },
  })
  await request('POST', `/api/webhooks/waha/${connectionId}`, incoming, { authorization: '', ...signedHeaders(incoming, 'ack-read-3') })
  assert.equal((await target()).unreadCount, 1)

  // Старые сборки WAHA не присылают ackName: READ в них — число 4.
  const legacy = JSON.stringify({
    event: 'message.ack', session: 'default',
    payload: { id: 'false_ack_read_3', from: chatId, to: null, fromMe: false, ack: 4 },
  })
  await request('POST', `/api/webhooks/waha/${connectionId}`, legacy, { authorization: '', ...signedHeaders(legacy, 'ack-read-legacy') })
  assert.equal((await target()).unreadCount, 0)

  // PLAYED (прослушано голосовое на телефоне) — тоже прочитано.
  await request('POST', `/api/webhooks/waha/${connectionId}`, incoming, { authorization: '', ...signedHeaders(incoming, 'ack-read-4') })
  assert.equal((await target()).unreadCount, 1)
  const played = JSON.stringify({
    event: 'message.ack', session: 'default',
    payload: { id: 'false_ack_read_3', from: chatId, to: null, fromMe: false, ack: 4, ackName: 'PLAYED' },
  })
  await request('POST', `/api/webhooks/waha/${connectionId}`, played, { authorization: '', ...signedHeaders(played, 'ack-read-played') })
  assert.equal((await target()).unreadCount, 0)
})

test('квитанции DEVICE и READ по исходящему сообщению пометку не снимают', async () => {
  const chatId = '790011000004@c.us'
  const chatsRoute = `/api/connections/${connectionId}/sessions/default/chats?limit=50&offset=0`
  const target = async () => (await request('GET', chatsRoute)).data.find((chat: { id: string }) => chat.id === chatId)
  const incoming = JSON.stringify({
    event: 'message', session: 'default',
    payload: { id: 'false_ack_keep_1', timestamp: Date.now() / 1000, from: chatId, to: '79000000000@c.us', fromMe: false, body: 'остаётся непрочитанным' },
  })
  await request('POST', `/api/webhooks/waha/${connectionId}`, incoming, { authorization: '', ...signedHeaders(incoming, 'ack-keep-1') })
  assert.equal((await target()).unreadCount, 1)

  // DEVICE — сообщение доставлено на устройство, но чат не прочитан.
  const device = JSON.stringify({
    event: 'message.ack', session: 'default',
    payload: { id: 'false_ack_keep_1', from: chatId, to: null, fromMe: false, ack: 2, ackName: 'DEVICE' },
  })
  await request('POST', `/api/webhooks/waha/${connectionId}`, device, { authorization: '', ...signedHeaders(device, 'ack-keep-device') })
  assert.equal((await target()).unreadCount, 1)

  // Собеседник прочитал наш ответ: исходящего id нет в счётчике — пометка остаётся.
  const counterpartRead = JSON.stringify({
    event: 'message.ack', session: 'default',
    payload: { id: 'true_ack_out_9', from: chatId, to: '79000000000@c.us', fromMe: true, ack: 3, ackName: 'READ' },
  })
  await request('POST', `/api/webhooks/waha/${connectionId}`, counterpartRead, { authorization: '', ...signedHeaders(counterpartRead, 'ack-keep-out') })
  assert.equal((await target()).unreadCount, 1)

  const read = await request('POST', `/api/connections/${connectionId}/sessions/default/chats/${encodeURIComponent(chatId)}/read`, '{}')
  assert.equal(read.status, 200)
  assert.equal((await target()).unreadCount, 0)
})

test('clearByMessageId возвращает чат со всеми формами chatId (@lid)', async () => {
  const unreadDir = await mkdtemp(path.join(tmpdir(), 'waha-unread-ack-'))
  const first = new UnreadStore(unreadDir)
  await first.init()
  await first.bump('connection', 'default', '5@c.us', 'm1', '555@lid')
  const read = await first.clearByMessageId('connection', 'default', 'm1')
  // Псевдоним @lid нужен вкладке со списком чатов под @lid-ключом (GOWS overview).
  assert.deepEqual(read, { chatId: '5@c.us', forms: ['555@lid', '5@c.us'] })
  // Неизвестный id — не ошибка, пометка не трогается.
  assert.equal(await first.clearByMessageId('connection', 'default', 'nope'), null)
  await first.bump('connection', 'default', '5@c.us', 'm2', '555@lid')
  assert.deepEqual(await first.clearByMessageId('connection', 'default', 'm2'), { chatId: '5@c.us', forms: ['555@lid', '5@c.us'] })
  // Повторная квитанция по уже снятой пометке — null, без ошибок.
  assert.equal(await first.clearByMessageId('connection', 'default', 'm2'), null)
  // Сброс переживает перезапуск.
  const second = new UnreadStore(unreadDir)
  await second.init()
  assert.deepEqual(second.list('connection', 'default'), {})
})

test('квитанция «прочитано на телефоне» уходит в исходной @lid-форме', async () => {
  // Индекс 8 в демо-обзоре — групповой чат, поэтому берём индекс 10 (@c.us).
  const chatId = '790011000010@c.us'
  const chatsRoute = `/api/connections/${connectionId}/sessions/default/chats?limit=50&offset=0`
  const target = async () => (await request('GET', chatsRoute)).data.find((chat: { id: string }) => chat.id === chatId)
  const incoming = JSON.stringify({
    event: 'message', session: 'default',
    payload: { id: 'false_lid_ack_1', timestamp: Date.now() / 1000, from: '5550010@lid', to: '79000000000@c.us', fromMe: false, body: 'lid-прочитано', _data: { Info: { SenderAlt: '790011000010@s.whatsapp.net' } } },
  })
  await request('POST', `/api/webhooks/waha/${connectionId}`, incoming, { authorization: '', ...signedHeaders(incoming, 'ack-lid-1') })
  assert.equal((await target()).unreadCount, 1)

  const readReceipt = JSON.stringify({
    event: 'message.ack', session: 'default',
    payload: { id: 'false_lid_ack_1', from: '5550010@lid', to: null, fromMe: false, ack: 3, ackName: 'READ' },
  })
  await request('POST', `/api/webhooks/waha/${connectionId}`, readReceipt, { authorization: '', ...signedHeaders(readReceipt, 'ack-lid-r1') })
  assert.equal((await target()).unreadCount, 0)
})

test('квитанция message.ack READ доставляет chat.read в SSE со всеми формами', async () => {
  const controller = new AbortController()
  const stream = await fetch(`${appUrl}/api/events?connectionId=${connectionId}&session=default`, { headers: { authorization: 'Bearer test-access-token' }, signal: controller.signal })
  assert.equal(stream.status, 200)
  const reader = stream.body!.getReader()
  const chatId = '790011000009@c.us'
  const incoming = JSON.stringify({
    event: 'message', session: 'default',
    payload: { id: 'false_ack_sse_1', timestamp: Date.now() / 1000, from: chatId, to: '79000000000@c.us', fromMe: false, body: 'прочитано в телефоне' },
  })
  const readReceipt = JSON.stringify({
    event: 'message.ack', session: 'default',
    payload: { id: 'false_ack_sse_1', from: chatId, to: null, fromMe: false, ack: 3, ackName: 'READ' },
  })
  await request('POST', `/api/webhooks/waha/${connectionId}`, incoming, { authorization: '', ...signedHeaders(incoming, 'ack-sse-in') })
  await request('POST', `/api/webhooks/waha/${connectionId}`, readReceipt, { authorization: '', ...signedHeaders(readReceipt, 'ack-sse-read') })
  const deadline = Date.now() + 5000
  let received = ''
  while (!received.includes('chat.read') && Date.now() < deadline) {
    const chunk = await Promise.race([reader.read(), new Promise<never>((_, reject) => setTimeout(() => reject(new Error('SSE timeout')), 5000))])
    received += new TextDecoder().decode(chunk.value)
    if (chunk.done) break
  }
  controller.abort()
  assert.match(received, /chat\.read/)
  // Вкладка со списком чатов под @lid-ключом тоже должна сбросить бейдж.
  assert.match(received, /chatIds/)
  assert.match(received, /false_ack_sse_1/)
})

test('ведёт исходную @lid-форму чата как псевдоним', async () => {
  const unreadDir = await mkdtemp(path.join(tmpdir(), 'waha-unread-lid-'))
  const first = new UnreadStore(unreadDir)
  await first.init()
  await first.bump('connection', 'default', '5@c.us', 'm1', '555@lid')
  // list отдаёт обе формы: overview у GOWS может вернуть @lid-идентификатор.
  assert.deepEqual(first.list('connection', 'default'), { '5@c.us': 1, '555@lid': 1 })
  assert.equal(first.count('connection', 'default', '555@lid'), 1)
  // Квитанция «прочитано» идёт в исходной форме первой (WAHA issue #1725).
  assert.deepEqual(first.chatIdForms('connection', 'default', '5@c.us'), ['555@lid', '5@c.us'])
  assert.deepEqual(first.chatIdForms('connection', 'default', '555@lid'), ['555@lid', '5@c.us'])
  // Сброс по любой из форм снимает пометку.
  await first.clear('connection', 'default', '555@lid')
  assert.deepEqual(first.list('connection', 'default'), {})
  // Псевдоним переживает перезапуск.
  await first.bump('connection', 'default', '6@c.us', 'm2', '666@lid')
  const second = new UnreadStore(unreadDir)
  await second.init()
  assert.deepEqual(second.list('connection', 'default'), { '6@c.us': 1, '666@lid': 1 })
})

test('квитанция «прочитано» уходит в исходной @lid-форме чата (GOWS)', async () => {
  const chatId = '790011000005@c.us'
  const chatsRoute = `/api/connections/${connectionId}/sessions/default/chats?limit=50&offset=0`
  const target = async () => (await request('GET', chatsRoute)).data.find((chat: { id: string }) => chat.id === chatId)
  const incoming = JSON.stringify({
    event: 'message', session: 'default',
    // GOWS: отправитель известен только @lid, телефон — в SenderAlt.
    payload: { id: 'false_lid_unread_1', timestamp: Date.now() / 1000, from: '5550001@lid', to: '79000000000@c.us', fromMe: false, body: 'lid-входящее', _data: { Info: { SenderAlt: '790011000005@s.whatsapp.net' } } },
  })
  await request('POST', `/api/webhooks/waha/${connectionId}`, incoming, { authorization: '', ...signedHeaders(incoming, 'unread-lid-1') })
  // Нормализованный @c.us получил пометку — она видна и в списке чатов.
  assert.equal((await target()).unreadCount, 1)

  const readLog = await fetch(`${baseUrl}/demo/read-log`, { method: 'POST' })
  assert.equal(readLog.ok, true)
  const read = await request('POST', `/api/connections/${connectionId}/sessions/default/chats/${encodeURIComponent(chatId)}/read`, '{}')
  assert.equal(read.status, 200)
  assert.equal((await target()).unreadCount, 0)
  // Попытка квитанции одна и сразу в исходной @lid-форме из события.
  const logged = await (await fetch(`${baseUrl}/demo/read-log`)).json() as { attempts: string[] }
  assert.deepEqual(logged.attempts, ['5550001@lid'])
})

test('квитанция «прочитано» уходит устаревшим sendSeen, если современный endpoint отказал', async () => {
  const chatId = '790011000006@c.us'
  const chatsRoute = `/api/connections/${connectionId}/sessions/default/chats?limit=50&offset=0`
  const target = async () => (await request('GET', chatsRoute)).data.find((chat: { id: string }) => chat.id === chatId)
  const incoming = JSON.stringify({
    event: 'message', session: 'default',
    payload: { id: 'false_lid_unread_2', timestamp: Date.now() / 1000, from: '5550002@lid', to: '79000000000@c.us', fromMe: false, body: 'lid-входящее 2', _data: { Info: { SenderAlt: '790011000006@s.whatsapp.net' } } },
  })
  await request('POST', `/api/webhooks/waha/${connectionId}`, incoming, { authorization: '', ...signedHeaders(incoming, 'unread-lid-2') })
  assert.equal((await target()).unreadCount, 1)

  await fetch(`${baseUrl}/demo/read-log`, { method: 'POST' })
  const read = await request('POST', `/api/connections/${connectionId}/sessions/default/chats/${encodeURIComponent(chatId)}/read`, '{}')
  assert.equal(read.status, 200)
  assert.equal((await target()).unreadCount, 0)
  // Современный endpoint не знает чата ни в одной форме — сработал sendSeen.
  const logged = await (await fetch(`${baseUrl}/demo/read-log`)).json() as { attempts: string[] }
  assert.deepEqual(logged.attempts, ['5550002@lid', '5550002@lid'])
})

test('доставляет подписанный webhook в SSE-поток', async () => {
  const controller = new AbortController()
  const stream = await fetch(`${appUrl}/api/events?connectionId=${connectionId}&session=default`, { headers: { authorization: 'Bearer test-access-token' }, signal: controller.signal })
  assert.equal(stream.status, 200)
  const reader = stream.body!.getReader()
  const payload = webhookPayload()
  const sending = request('POST', '/api/webhooks/waha', payload, { authorization: '', ...signedHeaders(payload, 'sse-event-1') })
  const deadline = Date.now() + 5000
  let received = ''
  while (!received.includes('event: waha') && Date.now() < deadline) {
    const chunk = await Promise.race([reader.read(), new Promise<never>((_, reject) => setTimeout(() => reject(new Error('SSE timeout')), 5000))])
    received += new TextDecoder().decode(chunk.value)
    if (chunk.done) break
  }
  await sending
  controller.abort()
  assert.match(received, /event: waha/)
  assert.match(received, /hook/)
})

test('SSE-сообщение несёт все формы chatId: вкладка с @lid-чатом получит его', async () => {
  const controller = new AbortController()
  const stream = await fetch(`${appUrl}/api/events?connectionId=${connectionId}&session=default`, { headers: { authorization: 'Bearer test-access-token' }, signal: controller.signal })
  assert.equal(stream.status, 200)
  const reader = stream.body!.getReader()
  // GOWS: отправитель известен только @lid, телефон — в SenderAlt.
  const incoming = JSON.stringify({
    event: 'message', session: 'default',
    payload: { id: `false_lid_sse_${Date.now()}`, timestamp: Date.now() / 1000, from: '7770001@lid', to: '79000000000@c.us', fromMe: false, body: 'lid-событие', _data: { Info: { SenderAlt: '790011000011@s.whatsapp.net' } } },
  })
  const sending = request('POST', `/api/webhooks/waha/${connectionId}`, incoming, { authorization: '', ...signedHeaders(incoming, 'sse-lid-1') })
  const deadline = Date.now() + 5000
  let received = ''
  while (!received.includes('lid-событие') && Date.now() < deadline) {
    const chunk = await Promise.race([reader.read(), new Promise<never>((_, reject) => setTimeout(() => reject(new Error('SSE timeout')), 5000))])
    received += new TextDecoder().decode(chunk.value)
    if (chunk.done) break
  }
  await sending
  controller.abort()
  assert.match(received, /lid-событие/)
  // Нормализованная и исходная формы — обе в payload, иначе открытый @lid-чат
  // не получит входящее в реальном времени.
  assert.match(received, /"chatId":"790011000011@c\.us"/)
  assert.match(received, /"chatIds":\["790011000011@c\.us","7770001@lid"\]/)
})

test('нормализует, сохраняет и доставляет message.reaction в SSE', async () => {
  const controller = new AbortController()
  const stream = await fetch(`${appUrl}/api/events?connectionId=${connectionId}&session=default`, { headers: { authorization: 'Bearer test-access-token' }, signal: controller.signal })
  const reader = stream.body!.getReader()
  const messageId = 'false_79001100000@c.us_MSG120'
  const payload = JSON.stringify({
    event: 'message.reaction', session: 'default',
    payload: { id: 'reaction-event-1', from: '79001111111@c.us', fromMe: false, timestamp: 1710481111, reaction: { text: '🙏', messageId } },
  })
  const sending = request('POST', '/api/webhooks/waha', payload, { authorization: '', ...signedHeaders(payload, 'sse-reaction-1') })
  let received = ''
  const deadline = Date.now() + 5000
  while (!received.includes('message.reaction') && Date.now() < deadline) {
    const chunk = await Promise.race([reader.read(), new Promise<never>((_, reject) => setTimeout(() => reject(new Error('SSE timeout')), 5000))])
    received += new TextDecoder().decode(chunk.value)
    if (chunk.done) break
  }
  await sending
  controller.abort()
  assert.match(received, /message\.reaction/)
  assert.match(received, /false_79001100000@c\.us_MSG120/)
  assert.match(received, /🙏/)
  const messages = await request('GET', `/api/connections/${connectionId}/sessions/default/chats/${encodeURIComponent('79001100000@c.us')}/messages?limit=50&offset=0`)
  const target = messages.data.find((message) => message.id === messageId)
  assert.equal(target.reactions.some((reaction) => reaction.text === '🙏' && reaction.senderId === '79001111111@c.us'), true)
})

test.after(async () => {
  await Promise.all(children.map((child) => new Promise<void>((resolve) => {
    if (child.exitCode !== null) return resolve()
    child.once('exit', () => resolve())
    child.kill('SIGTERM')
    setTimeout(() => { if (child.exitCode === null) child.kill('SIGKILL') }, 2000).unref()
  })))
})

test('WAHA_WS_MODE: события приходят по WebSocket в SSE без webhook', async () => {
  const created = await fetch(`${wsAppUrl}/api/connections`, {
    method: 'POST', headers,
    body: JSON.stringify({ label: 'WS-режим', baseUrl, apiKey: 'ws-key' }),
  })
  assert.equal(created.status, 201)
  const { connection } = await created.json() as { connection: { id: string } }

  // Ждём, пока хаб установит WebSocket-соединение с mock-waha.
  let socketState = ''
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const response = await fetch(`${wsAppUrl}/api/realtime`, { headers })
    const data = await response.json() as { mode: string; sockets: { state: string }[] }
    assert.equal(data.mode, 'websocket')
    socketState = data.sockets[0]?.state ?? ''
    if (socketState === 'open') break
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  assert.equal(socketState, 'open')

  const stream = await fetch(`${wsAppUrl}/api/events?connectionId=${connection.id}&session=default`, {
    headers: { authorization: 'Bearer test-access-token' },
  })
  assert.equal(stream.status, 200)
  const reader = stream.body!.getReader()

  const emit = await fetch(`${baseUrl}/demo/emit`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      event: 'message', session: 'default',
      payload: { id: 'false_1@c.us_ws_test', timestamp: 1, from: '1@c.us', to: '2@c.us', body: 'событие через websocket', fromMe: false },
    }),
  })
  assert.equal((await emit.json() as { sent: number }).sent >= 1, true)

  const deadline = Date.now() + 5000
  let received = ''
  while (!received.includes('event: waha') && Date.now() < deadline) {
    const chunk = await Promise.race([reader.read(), new Promise<never>((_, reject) => setTimeout(() => reject(new Error('SSE timeout')), 5000))])
    received += new TextDecoder().decode(chunk.value)
    if (chunk.done) break
  }
  assert.match(received, /event: waha/)
  assert.match(received, /событие через websocket/)
})

test('WAHA_WS_MODE: прочитано на телефоне — квитанция READ снимает счётчик', async () => {
  const connections = await (await fetch(`${wsAppUrl}/api/connections`, { headers })).json() as { id: string }[]
  const wsConnectionId = connections[0].id
  // События приходят по WebSocket асинхронно — при необходимости ждём сокет и результат.
  assert.equal(await waitFor(async () => {
    const response = await fetch(`${wsAppUrl}/api/realtime`, { headers })
    const data = await response.json() as { sockets: { state: string }[] }
    return data.sockets.length > 0 && data.sockets.every((socket) => socket.state === 'open')
  }), true, 'WebSocket-соединение не открыто')

  const chatId = '790011000007@c.us'
  const emit = (envelope: Record<string, unknown>) => fetch(`${baseUrl}/demo/emit`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(envelope),
  })
  const unreadCount = async () => {
    const response = await fetch(`${wsAppUrl}/api/connections/${wsConnectionId}/sessions/default/chats?limit=50&offset=0`, { headers })
    const chats = await response.json() as { id: string; unreadCount: number }[]
    return chats.find((chat) => chat.id === chatId)?.unreadCount ?? -1
  }

  const emitMessage = await emit({
    event: 'message', session: 'default',
    payload: { id: 'false_ws_ack_1', timestamp: Date.now() / 1000, from: chatId, to: '79000000000@c.us', fromMe: false, body: 'ws непрочитанное' },
  })
  assert.equal((await emitMessage.json() as { sent: number }).sent >= 1, true)
  assert.equal(await waitFor(async () => (await unreadCount()) === 1), true, 'счётчик непрочитанных не вырос')

  // Телефон прочитал чат: квитанция READ приходит по тому же WebSocket.
  const emitAck = await emit({
    event: 'message.ack', session: 'default',
    payload: { id: 'false_ws_ack_1', from: chatId, to: null, fromMe: false, ack: 3, ackName: 'READ' },
  })
  assert.equal((await emitAck.json() as { sent: number }).sent >= 1, true)
  assert.equal(await waitFor(async () => (await unreadCount()) === 0), true, 'счётчик непрочитанных не сброшен')
})

test('WAHA_WS_MODE: новые сессии создаются без webhook в config', async () => {
  const connections = await (await fetch(`${wsAppUrl}/api/connections`, { headers })).json() as { id: string }[]
  const response = await fetch(`${wsAppUrl}/api/connections/${connections[0].id}/sessions`, {
    method: 'POST', headers,
    body: JSON.stringify({ name: 'ws-session-1' }),
  })
  assert.equal(response.status, 201)
  const data = await response.json() as { realtime: boolean; webhookConfigured: boolean }
  assert.equal(data.realtime, true)
  assert.equal(data.webhookConfigured, true)
})
