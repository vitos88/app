import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'

export interface StoredUnreadChat {
  connectionId: string
  session: string
  chatId: string
  messageIds: string[]
  /** Исходная форма chatId из события (например, 123@lid у GOWS) — нужна для квитанции «прочитано». */
  rawChatId?: string
}

type UnreadJournal =
  | ({ kind: 'bump'; messageId: string; rawChatId?: string } & Pick<StoredUnreadChat, 'connectionId' | 'session' | 'chatId'>)
  | ({ kind: 'clear'; chatIds: string[] } & Pick<StoredUnreadChat, 'connectionId' | 'session'>)
  | { kind: 'clear-connection'; connectionId: string }

// WAHA в chats/overview почти всегда отдаёт unreadCount=0 (движок помечает
// входящие прочитанными), поэтому счётчик непрочитанных ведёт WAHA Desk.
// Идентификаторы сообщений дают естественную дедупликацию: событие приходит
// и как message, и как message.any, а также по обоим каналам сразу.
// Дополнительно помним исходную форму chatId события: GOWS принимает квитанцию
// «прочитано» только в ней (WAHA issue #1725), а интерфейс нормализует @lid в @c.us.
const MAX_TRACKED_IDS = 99

function chatKey(input: Pick<StoredUnreadChat, 'connectionId' | 'session' | 'chatId'>) {
  return JSON.stringify([input.connectionId, input.session, input.chatId])
}

function parseKey(key: string) {
  const [connectionId, session, chatId] = JSON.parse(key) as [string, string, string]
  return { connectionId, session, chatId }
}

async function readOptional(file: string) {
  try {
    return await readFile(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''
    throw error
  }
}

export class UnreadStore {
  private readonly chats = new Map<string, string[]>()
  private readonly rawChatIds = new Map<string, string>()
  private readonly snapshot: string
  private readonly journal: string
  private writeChain: Promise<void> = Promise.resolve()

  constructor(dataDir: string) {
    this.snapshot = path.join(dataDir, 'unread.json')
    this.journal = path.join(dataDir, 'unread.jsonl')
  }

  async init() {
    await mkdir(path.dirname(this.snapshot), { recursive: true, mode: 0o700 })
    const snapshot = await readOptional(this.snapshot)
    if (snapshot) {
      const saved = JSON.parse(snapshot) as unknown
      if (!Array.isArray(saved)) throw new Error('Некорректный файл unread.json')
      saved.forEach((chat) => this.applySnapshot(chat as StoredUnreadChat))
    }
    const journal = await readOptional(this.journal)
    if (journal) {
      for (const line of journal.split('\n')) {
        if (!line) continue
        try { this.applyJournal(JSON.parse(line) as UnreadJournal) } catch { /* Последняя строка могла быть повреждена при аварийной остановке. */ }
      }
      await this.compact()
    }
  }

  list(connectionId: string, session: string): Record<string, number> {
    const result: Record<string, number> = {}
    for (const [key, ids] of this.chats) {
      const parsed = parseKey(key)
      if (parsed.connectionId !== connectionId || parsed.session !== session) continue
      result[parsed.chatId] = ids.length
      // Псевдоним исходной формы: overview у GOWS может отдать @lid-идентификатор.
      const raw = this.rawChatIds.get(key)
      if (raw && raw !== parsed.chatId) result[raw] = Math.max(result[raw] ?? 0, ids.length)
    }
    return result
  }

  count(connectionId: string, session: string, chatId: string) {
    const direct = this.chats.get(chatKey({ connectionId, session, chatId }))?.length
    if (direct) return direct
    for (const [key, raw] of this.rawChatIds) {
      if (raw !== chatId) continue
      const parsed = parseKey(key)
      if (parsed.connectionId === connectionId && parsed.session === session) return this.chats.get(key)?.length ?? 0
    }
    return 0
  }

  /** Все известные формы chatId для квитанции «прочитано»: исходная — первой. */
  chatIdForms(connectionId: string, session: string, chatId: string): string[] {
    if (!connectionId || !session || !chatId) return [chatId].filter(Boolean)
    const key = chatKey({ connectionId, session, chatId })
    const forms: string[] = []
    const raw = this.rawChatIds.get(key)
    if (raw && raw !== chatId) forms.push(raw)
    if (this.chats.has(key)) {
      forms.push(chatId)
    } else {
      // Запросили исходную @lid-форму, а ключ — нормализованный @c.us.
      for (const [candidateKey, candidateRaw] of this.rawChatIds) {
        if (candidateRaw !== chatId) continue
        const parsed = parseKey(candidateKey)
        if (parsed.connectionId !== connectionId && parsed.session !== session) continue
        forms.push(chatId, parsed.chatId)
        break
      }
    }
    if (!forms.length) forms.push(chatId)
    return [...new Set(forms)]
  }

  async bump(connectionId: string, session: string, chatId: string, messageId: string, rawChatId?: string) {
    if (!connectionId || !session || !chatId || !messageId) return
    const key = chatKey({ connectionId, session, chatId })
    // Исходную форму запоминаем и для дубля id: она нужна квитанции «прочитано».
    if (rawChatId && rawChatId !== chatId && !this.rawChatIds.has(key)) this.rawChatIds.set(key, rawChatId)
    const ids = this.chats.get(key) ?? []
    if (ids.includes(messageId)) return
    ids.push(messageId)
    if (ids.length > MAX_TRACKED_IDS) ids.splice(0, ids.length - MAX_TRACKED_IDS)
    this.chats.set(key, ids)
    const record: UnreadJournal = { kind: 'bump', connectionId, session, chatId, messageId }
    if (rawChatId && rawChatId !== chatId) record.rawChatId = rawChatId
    const operation = this.writeChain.then(() => appendFile(this.journal, `${JSON.stringify(record)}\n`, { mode: 0o600 }))
    this.writeChain = operation.catch(() => undefined)
    return operation
  }

  /** Ищет чат по id непрочитанного сообщения (для события message.ack READ).
   * Возвращает нормализованный chatId и все известные формы идентификатора,
   * чтобы вкладки с @lid-ключом из overview тоже сбросили бейдж. */
  async clearByMessageId(connectionId: string, session: string, messageId: string): Promise<{ chatId: string; forms: string[] } | null> {
    if (!connectionId || !session || !messageId) return null
    for (const [key, ids] of this.chats) {
      const parsed = parseKey(key)
      if (parsed.connectionId !== connectionId || parsed.session !== session) continue
      if (!ids.includes(messageId)) continue
      const raw = this.rawChatIds.get(key)
      // Формы собираем до clear(): он удаляет и псевдоним rawChatId.
      const forms = raw && raw !== parsed.chatId ? [raw, parsed.chatId] : [parsed.chatId]
      await this.clear(connectionId, session, parsed.chatId)
      return { chatId: parsed.chatId, forms }
    }
    return null
  }

  async clear(connectionId: string, session: string, ...chatIds: string[]) {
    if (!connectionId || !session) return
    const requested = chatIds.filter((id) => typeof id === 'string' && id)
    if (!requested.length) return
    const forms = this.expandedForms(connectionId, session, requested)
    let removed = false
    for (const form of forms) {
      const key = chatKey({ connectionId, session, chatId: form })
      if (this.chats.delete(key)) removed = true
      this.rawChatIds.delete(key)
    }
    if (!removed) return
    const operation = this.writeChain.then(() => appendFile(this.journal, `${JSON.stringify({ kind: 'clear', connectionId, session, chatIds: requested })}\n`, { mode: 0o600 }))
    this.writeChain = operation.catch(() => undefined)
    return operation
  }

  async clearConnection(connectionId: string) {
    if (!connectionId) return
    let removed = false
    for (const key of [...this.chats.keys()]) {
      if (parseKey(key).connectionId === connectionId) { this.chats.delete(key); this.rawChatIds.delete(key); removed = true }
    }
    if (!removed) return
    const operation = this.writeChain.then(() => appendFile(this.journal, `${JSON.stringify({ kind: 'clear-connection', connectionId })}\n`, { mode: 0o600 }))
    this.writeChain = operation.catch(() => undefined)
    return operation
  }

  async close() {
    await this.writeChain
  }

  private expandedForms(connectionId: string, session: string, requested: string[]) {
    const forms = new Set(requested)
    // Обратный поиск: форма может быть псевдонимом (@lid) другого ключа.
    for (const [key, raw] of this.rawChatIds) {
      if (!raw || !forms.has(raw)) continue
      const parsed = parseKey(key)
      if (parsed.connectionId === connectionId && parsed.session === session) forms.add(parsed.chatId)
    }
    return forms
  }

  private applySnapshot(chat: StoredUnreadChat) {
    if (!chat || typeof chat !== 'object' || !chat.connectionId || !chat.session || !chat.chatId || !Array.isArray(chat.messageIds)) return
    const ids = chat.messageIds.filter((id) => typeof id === 'string' && id).slice(-MAX_TRACKED_IDS)
    if (!ids.length) return
    const key = chatKey(chat)
    this.chats.set(key, ids)
    if (chat.rawChatId && chat.rawChatId !== chat.chatId) this.rawChatIds.set(key, chat.rawChatId)
  }

  private applyJournal(record: UnreadJournal) {
    if (!record || typeof record !== 'object' || !record.kind) return
    if (record.kind === 'clear-connection') {
      for (const key of [...this.chats.keys()]) {
        if (parseKey(key).connectionId === record.connectionId) { this.chats.delete(key); this.rawChatIds.delete(key) }
      }
      return
    }
    if (!record.connectionId || !record.session) return
    if (record.kind === 'clear') {
      // Старые строки журнала содержали одиночный chatId, новые — массив chatIds.
      const legacy = (record as unknown as { chatId?: unknown }).chatId
      const requested = Array.isArray(record.chatIds)
        ? record.chatIds.filter((id) => typeof id === 'string' && id)
        : typeof legacy === 'string' && legacy ? [legacy] : []
      for (const form of this.expandedForms(record.connectionId, record.session, requested)) {
        const key = chatKey({ connectionId: record.connectionId, session: record.session, chatId: form })
        this.chats.delete(key)
        this.rawChatIds.delete(key)
      }
      return
    }
    if (record.kind !== 'bump' || !record.chatId || !record.messageId) return
    const key = chatKey(record)
    if (record.rawChatId && record.rawChatId !== record.chatId && !this.rawChatIds.has(key)) this.rawChatIds.set(key, record.rawChatId)
    const ids = this.chats.get(key) ?? []
    if (ids.includes(record.messageId)) return
    ids.push(record.messageId)
    if (ids.length > MAX_TRACKED_IDS) ids.splice(0, ids.length - MAX_TRACKED_IDS)
    this.chats.set(key, ids)
  }

  private async compact() {
    const saved: StoredUnreadChat[] = []
    for (const [key, ids] of this.chats) {
      const { connectionId, session, chatId } = parseKey(key)
      const rawChatId = this.rawChatIds.get(key)
      saved.push(rawChatId && rawChatId !== chatId ? { connectionId, session, chatId, messageIds: ids, rawChatId } : { connectionId, session, chatId, messageIds: ids })
    }
    const temporary = `${this.snapshot}.${process.pid}.tmp`
    await writeFile(temporary, JSON.stringify(saved), { mode: 0o600 })
    await rename(temporary, this.snapshot)
    await writeFile(this.journal, '', { mode: 0o600 })
  }
}
