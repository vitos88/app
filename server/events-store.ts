import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'

export interface EventMessageRecord {
  id: string
  chatId: string
  timestamp: number
  event: unknown
  [key: string]: unknown
}

export interface StoredEventMessage {
  connectionId: string
  session: string
  chatId: string
  message: EventMessageRecord
}

function chatKey(input: Pick<StoredEventMessage, 'connectionId' | 'session' | 'chatId'>) {
  return JSON.stringify([input.connectionId, input.session, input.chatId])
}

async function readOptional(file: string) {
  try {
    return await readFile(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''
    throw error
  }
}

/** WAHA GOWS может не возвращать мероприятия в истории — сохраняем только такие карточки. */
export class EventStore {
  private readonly chats = new Map<string, Map<string, EventMessageRecord>>()
  private readonly snapshot: string
  private readonly journal: string
  private writeChain: Promise<void> = Promise.resolve()

  constructor(dataDir: string) {
    this.snapshot = path.join(dataDir, 'events.json')
    this.journal = path.join(dataDir, 'events.jsonl')
  }

  async init() {
    await mkdir(path.dirname(this.snapshot), { recursive: true, mode: 0o700 })
    const snapshot = await readOptional(this.snapshot)
    if (snapshot) {
      const saved = JSON.parse(snapshot) as unknown
      if (!Array.isArray(saved)) throw new Error('Некорректный файл events.json')
      saved.forEach((event) => this.apply(event as StoredEventMessage))
    }
    const journal = await readOptional(this.journal)
    if (journal) {
      for (const line of journal.split('\n')) {
        if (!line) continue
        try { this.apply(JSON.parse(line) as StoredEventMessage) } catch { /* Последняя строка могла быть повреждена при аварийной остановке. */ }
      }
      await this.compact()
    }
  }

  list(connectionId: string, session: string, chatId: string) {
    const messages = this.chats.get(chatKey({ connectionId, session, chatId }))
    return messages ? [...messages.values()].sort((left, right) => right.timestamp - left.timestamp) : []
  }

  async save(input: StoredEventMessage) {
    if (!input.connectionId || !input.session || !input.chatId || !input.message?.id || !input.message.event) throw new Error('Некорректное мероприятие')
    this.apply(input)
    const operation = this.writeChain.then(() => appendFile(this.journal, `${JSON.stringify(input)}\n`, { mode: 0o600 }))
    this.writeChain = operation.catch(() => undefined)
    return operation
  }

  async close() {
    await this.writeChain
  }

  private apply(input: StoredEventMessage) {
    if (!input || typeof input !== 'object' || !input.connectionId || !input.session || !input.chatId || !input.message?.id || !input.message.event) return
    const key = chatKey(input)
    const messages = this.chats.get(key) ?? new Map<string, EventMessageRecord>()
    messages.set(input.message.id, input.message)
    this.chats.set(key, messages)
  }

  private async compact() {
    const saved: StoredEventMessage[] = []
    for (const [key, messages] of this.chats) {
      const [connectionId, session, chatId] = JSON.parse(key) as [string, string, string]
      for (const message of messages.values()) saved.push({ connectionId, session, chatId, message })
    }
    const temporary = `${this.snapshot}.${process.pid}.tmp`
    await writeFile(temporary, JSON.stringify(saved), { mode: 0o600 })
    await rename(temporary, this.snapshot)
    await writeFile(this.journal, '', { mode: 0o600 })
  }
}
