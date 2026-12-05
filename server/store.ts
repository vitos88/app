import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'

export interface Connection {
  id: string
  label: string
  baseUrl: string
  createdAt: string
}

interface StoredConnection extends Connection {
  encryptedApiKey: string
}

export interface InternalConnection extends Connection {
  apiKey: string
}

export class ConnectionStore {
  private items: StoredConnection[] = []
  private writeChain: Promise<void> = Promise.resolve()
  private readonly file: string
  private readonly key: Buffer

  constructor(dataDir: string, appSecret: string) {
    this.file = path.join(dataDir, 'connections.json')
    this.key = createHash('sha256').update(appSecret).digest()
  }

  async init() {
    await mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 })
    try {
      this.items = JSON.parse(await readFile(this.file, 'utf8'))
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }

  list(): Connection[] {
    return this.items.map(({ id, label, baseUrl, createdAt }) => ({ id, label, baseUrl, createdAt }))
  }

  get(id: string): InternalConnection {
    const item = this.items.find((entry) => entry.id === id)
    if (!item) throw Object.assign(new Error('Подключение не найдено'), { statusCode: 404 })
    return {
      id: item.id,
      label: item.label,
      baseUrl: item.baseUrl,
      createdAt: item.createdAt,
      apiKey: this.decrypt(item.encryptedApiKey),
    }
  }

  async create(label: string, baseUrl: string, apiKey: string): Promise<Connection> {
    const connection: StoredConnection = {
      id: randomUUID(),
      label,
      baseUrl,
      encryptedApiKey: this.encrypt(apiKey),
      createdAt: new Date().toISOString(),
    }
    this.items.push(connection)
    await this.persist()
    return this.list().find((item) => item.id === connection.id)!
  }

  async remove(id: string) {
    const previous = this.items
    this.items = this.items.filter((item) => item.id !== id)
    if (this.items.length === previous.length) throw Object.assign(new Error('Подключение не найдено'), { statusCode: 404 })
    try {
      await this.persist()
    } catch (error) {
      this.items = previous
      throw error
    }
  }

  private encrypt(value: string) {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', this.key, iv)
    const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
    return [iv, cipher.getAuthTag(), encrypted].map((part) => part.toString('base64url')).join('.')
  }

  private decrypt(value: string) {
    const [iv, tag, encrypted] = value.split('.').map((part) => Buffer.from(part, 'base64url'))
    const decipher = createDecipheriv('aes-256-gcm', this.key, iv)
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8')
  }

  private persist() {
    this.writeChain = this.writeChain.then(async () => {
      const temporary = `${this.file}.${process.pid}.tmp`
      await writeFile(temporary, JSON.stringify(this.items, null, 2), { mode: 0o600 })
      await rename(temporary, this.file)
    })
    return this.writeChain
  }
}
