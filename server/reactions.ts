import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'

export interface StoredReaction {
  connectionId: string
  session: string
  messageId: string
  text: string
  fromMe: boolean
  senderId?: string
  timestamp?: number
}

function messageKey(reaction: Pick<StoredReaction, 'connectionId' | 'session' | 'messageId'>) {
  return JSON.stringify([reaction.connectionId, reaction.session, reaction.messageId])
}

function actorKey(reaction: Pick<StoredReaction, 'fromMe' | 'senderId'>) {
  return reaction.fromMe ? 'me' : reaction.senderId || 'unknown'
}

async function readOptional(file: string) {
  try {
    return await readFile(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''
    throw error
  }
}

export class ReactionStore {
  private readonly records = new Map<string, Map<string, StoredReaction>>()
  private readonly snapshot: string
  private readonly journal: string
  private writeChain: Promise<void> = Promise.resolve()

  constructor(dataDir: string) {
    this.snapshot = path.join(dataDir, 'reactions.json')
    this.journal = path.join(dataDir, 'reactions.jsonl')
  }

  async init() {
    await mkdir(path.dirname(this.snapshot), { recursive: true, mode: 0o700 })
    const snapshot = await readOptional(this.snapshot)
    if (snapshot) {
      const saved = JSON.parse(snapshot) as unknown
      if (!Array.isArray(saved)) throw new Error('Некорректный файл reactions.json')
      saved.forEach((reaction) => this.apply(reaction as StoredReaction))
    }
    const journal = await readOptional(this.journal)
    if (journal) {
      for (const line of journal.split('\n')) {
        if (!line) continue
        try { this.apply(JSON.parse(line) as StoredReaction) } catch { /* Последняя строка могла быть повреждена при аварийной остановке. */ }
      }
      await this.compact()
    }
  }

  list(connectionId: string, session: string, messageId: string) {
    const actors = this.records.get(messageKey({ connectionId, session, messageId }))
    if (!actors) return []
    return [...actors.values()].sort((left, right) => (left.timestamp ?? 0) - (right.timestamp ?? 0))
  }

  async save(reaction: StoredReaction) {
    if (!reaction.connectionId || !reaction.session || !reaction.messageId) throw new Error('Некорректная реакция')
    this.apply(reaction)
    const operation = this.writeChain.then(() => appendFile(this.journal, `${JSON.stringify(reaction)}\n`, { mode: 0o600 }))
    this.writeChain = operation.catch(() => undefined)
    return operation
  }

  async close() {
    await this.writeChain
  }

  private apply(reaction: StoredReaction) {
    if (!reaction || typeof reaction !== 'object' || !reaction.connectionId || !reaction.session || !reaction.messageId) return
    const key = messageKey(reaction)
    const actors = this.records.get(key) ?? new Map<string, StoredReaction>()
    actors.set(actorKey(reaction), { ...reaction, text: String(reaction.text ?? '') })
    this.records.set(key, actors)
  }

  private async compact() {
    const saved = [...this.records.values()].flatMap((actors) => [...actors.values()])
    const temporary = `${this.snapshot}.${process.pid}.tmp`
    await writeFile(temporary, JSON.stringify(saved), { mode: 0o600 })
    await rename(temporary, this.snapshot)
    await writeFile(this.journal, '', { mode: 0o600 })
  }
}
