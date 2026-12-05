import { randomBytes } from 'node:crypto'
import { existsSync, writeFileSync } from 'node:fs'

if (existsSync('.env')) {
  console.log('.env уже существует — файл не изменён.')
  process.exit(0)
}

const token = randomBytes(24).toString('base64url')
const content = [
  `APP_ACCESS_TOKEN=${token}`,
  `APP_SECRET=${randomBytes(32).toString('hex')}`,
  `WEBHOOK_SECRET=${randomBytes(32).toString('hex')}`,
  'PORT=8787',
  'WAHA_WS_MODE=on',
  '',
].join('\n')
writeFileSync('.env', content, { mode: 0o600 })
console.log('Создан .env со случайными ключами.')
console.log(`Ключ для входа в интерфейс: ${token}`)
console.log('Он также хранится в APP_ACCESS_TOKEN внутри .env')
