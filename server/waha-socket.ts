import { randomInt } from 'node:crypto'
import WebSocket from 'ws'
import type { InternalConnection } from './store.js'

/**
 * Приём событий WAHA через WebSocket вместо webhook.
 *
 * WAHA (включая Core) отдаёт те же event-пейлоады, что и webhook,
 * по адресу ws(s)://<host>/ws?session=*&events=...&x-api-key=...
 * Модуль держит по одному исходящему соединению на каждое подключение
 * (connection) из ConnectionStore и передаёт события в общий обработчик.
 */

export const WAHA_WS_EVENTS = ['message', 'message.any', 'message.reaction', 'message.ack', 'session.status']

export interface WahaEventEnvelope {
  id?: unknown
  event?: unknown
  session?: unknown
  payload?: unknown
  [key: string]: unknown
}

export interface WahaSocketOptions {
  events?: string[]
  pingIntervalMs?: number
  reconnectBaseMs?: number
  reconnectMaxMs?: number
  stableResetMs?: number
  onEvent: (connectionId: string, envelope: WahaEventEnvelope) => void
  log?: (level: 'info' | 'warn' | 'error', message: string, context?: Record<string, unknown>) => void
}

interface SocketState {
  id: string
  url: string
  label: string
  socket: WebSocket | null
  state: 'connecting' | 'open' | 'closed'
  attempts: number
  openedAt: number
  timer: NodeJS.Timeout | null
  pingTimer: NodeJS.Timeout | null
  pong: boolean
  stopped: boolean
}

function wsUrl(connection: InternalConnection, events: string[]) {
  const base = new URL(connection.baseUrl.endsWith('/') ? connection.baseUrl : `${connection.baseUrl}/`)
  const url = new URL('/ws', base)
  url.protocol = base.protocol === 'https:' ? 'wss:' : 'ws:'
  url.searchParams.set('session', '*')
  for (const event of events) url.searchParams.append('events', event)
  if (connection.apiKey) url.searchParams.set('x-api-key', connection.apiKey)
  return url
}

// Ключ лежит в query-строке URL — в логи он должен попадать только замаскированным.
function maskUrl(url: string) {
  return url.replace(/([?&])x-api-key=[^&]*/, '$1x-api-key=***')
}

export class WahaSocketHub {
  private readonly events: string[]
  private readonly pingIntervalMs: number
  private readonly reconnectBaseMs: number
  private readonly reconnectMaxMs: number
  private readonly stableResetMs: number
  private readonly onEvent: WahaSocketOptions['onEvent']
  private readonly log: WahaSocketOptions['log']
  private readonly sockets = new Map<string, SocketState>()

  constructor(options: WahaSocketOptions) {
    this.events = options.events ?? WAHA_WS_EVENTS
    this.pingIntervalMs = options.pingIntervalMs ?? 30_000
    this.reconnectBaseMs = options.reconnectBaseMs ?? 1_000
    this.reconnectMaxMs = options.reconnectMaxMs ?? 60_000
    this.stableResetMs = options.stableResetMs ?? 60_000
    this.onEvent = options.onEvent
    this.log = options.log
  }

  /** Синхронизирует набор соединений с ConnectionStore: открывает новые, закрывает удалённые. */
  sync(connections: InternalConnection[]) {
    const present = new Set(connections.map((connection) => connection.id))
    for (const id of [...this.sockets.keys()]) {
      if (!present.has(id)) this.stop(id)
    }
    for (const connection of connections) {
      if (!this.sockets.has(connection.id)) this.open(connection)
    }
  }

  /** Текущее состояние сокетов — для /api/realtime и диагностики. */
  status() {
    return [...this.sockets.values()].map((state) => ({
      connectionId: state.id,
      label: state.label,
      state: state.state,
      attempts: state.attempts,
      url: maskUrl(state.url),
    }))
  }

  async close() {
    for (const state of this.sockets.values()) this.teardown(state, true)
  }

  private open(connection: InternalConnection) {
    const url = wsUrl(connection, this.events)
    const state: SocketState = {
      id: connection.id,
      label: connection.label,
      url: url.toString(),
      socket: null,
      state: 'connecting',
      attempts: 0,
      openedAt: 0,
      timer: null,
      pingTimer: null,
      pong: true,
      stopped: false,
    }
    this.sockets.set(connection.id, state)
    this.connect(state)
  }

  private connect(state: SocketState) {
    if (state.stopped) return
    state.state = 'connecting'
    const socket = new WebSocket(state.url, { handshakeTimeout: Math.min(this.reconnectMaxMs, 20_000) })
    state.socket = socket
    state.pong = true

    socket.on('open', () => {
      state.state = 'open'
      state.openedAt = Date.now()
      this.log?.('info', 'waha-socket: соединение открыто', { connectionId: state.id, label: state.label, events: this.events.join(',') })
      if (state.attempts > 0) this.log?.('info', 'waha-socket: соединение восстановлено', { connectionId: state.id })
      state.attempts = 0
      state.pingTimer = setInterval(() => {
        if (socket.readyState !== WebSocket.OPEN) return
        if (!state.pong) {
          this.log?.('warn', 'waha-socket: нет pong, пересоздаём соединение', { connectionId: state.id })
          socket.terminate()
          return
        }
        state.pong = false
        socket.ping()
      }, this.pingIntervalMs)
    })

    socket.on('pong', () => { state.pong = true })

    socket.on('message', (raw) => {
      let envelope: WahaEventEnvelope
      try {
        envelope = JSON.parse(String(raw)) as WahaEventEnvelope
      } catch {
        this.log?.('warn', 'waha-socket: некорректный JSON в событии', { connectionId: state.id })
        return
      }
      if (typeof envelope !== 'object' || envelope === null) return
      try {
        this.onEvent(state.id, envelope)
      } catch (error) {
        this.log?.('error', `waha-socket: ошибка обработки события: ${(error as Error).message}`, { connectionId: state.id })
      }
    })

    const drop = () => {
      if (state.pingTimer) { clearInterval(state.pingTimer); state.pingTimer = null }
      // Соединение стало стабильным — сбрасываем счётчик попыток, чтобы
      // после долгого аптайма следующий реконнект начинался с короткой паузы.
      if (state.openedAt && Date.now() - state.openedAt > this.stableResetMs) state.attempts = 0
      if (state.stopped) return
      state.state = 'closed'
      state.attempts += 1
      const delay = Math.min(this.reconnectBaseMs * 2 ** Math.min(state.attempts - 1, 6), this.reconnectMaxMs)
      const jitter = delay >= 1_000 ? randomInt(Math.floor(delay * 0.75), delay + 1) : delay
      this.log?.('warn', `waha-socket: соединение закрыто, переподключение через ${Math.round(jitter / 100) / 10}s (попытка ${state.attempts})`, { connectionId: state.id, url: maskUrl(state.url) })
      state.timer = setTimeout(() => { state.timer = null; this.connect(state) }, jitter)
    }

    socket.on('close', drop)
    socket.on('error', () => { /* разрыв обрабатывается в 'close' */ })
  }

  private stop(id: string) {
    const state = this.sockets.get(id)
    if (!state) return
    this.teardown(state, true)
  }

  private teardown(state: SocketState, remove: boolean) {
    state.stopped = true
    if (state.timer) { clearTimeout(state.timer); state.timer = null }
    if (state.pingTimer) { clearInterval(state.pingTimer); state.pingTimer = null }
    state.socket?.removeAllListeners()
    try { state.socket?.close() } catch { /* соединение уже закрыто */ }
    state.socket = null
    state.state = 'closed'
    if (remove) this.sockets.delete(state.id)
  }
}
