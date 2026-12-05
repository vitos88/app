import { EventEmitter } from 'node:events'

export interface DeskEvent {
  connectionId: string
  session: string
  event: string
  payload: unknown
  receivedAt: string
}

interface Filter {
  connectionId?: string
  session?: string
}

export class EventBus {
  private emitter = new EventEmitter()
  private recent = new Set<string>()
  private recentQueue: string[] = []

  constructor() {
    this.emitter.setMaxListeners(0)
  }

  publish(event: DeskEvent) {
    this.emitter.emit('event', event)
  }

  subscribe(filter: Filter, listener: (event: DeskEvent) => void) {
    const wrapped = (event: DeskEvent) => {
      if (filter.connectionId && filter.connectionId !== event.connectionId) return
      if (filter.session && filter.session !== event.session) return
      listener(event)
    }
    this.emitter.on('event', wrapped)
    return () => this.emitter.off('event', wrapped)
  }

  deduplicate(key: string) {
    if (this.recent.has(key)) return false
    this.recent.add(key)
    this.recentQueue.push(key)
    if (this.recentQueue.length > 10_000) {
      const oldest = this.recentQueue.shift()
      if (oldest) this.recent.delete(oldest)
    }
    return true
  }
}
