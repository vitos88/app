import 'dotenv/config'
import path from 'node:path'

const production = process.env.NODE_ENV === 'production'

function secret(name: string, developmentValue: string) {
  const value = process.env[name]
  if (value) return value
  if (production) throw new Error(`${name} is required in production`)
  return developmentValue
}

function flag(name: string) {
  const value = (process.env[name] ?? '').trim().toLowerCase()
  return value === 'on' || value === 'true' || value === '1' || value === 'yes'
}

export const config = {
  production,
  host: process.env.HOST ?? '0.0.0.0',
  port: Number(process.env.PORT ?? 8787),
  accessToken: secret('APP_ACCESS_TOKEN', 'local-dev-token'),
  appSecret: secret('APP_SECRET', 'local-dev-app-secret-change-me'),
  webhookSecret: secret('WEBHOOK_SECRET', 'local-dev-webhook-secret-change-me'),
  webhookUrl: process.env.WEBHOOK_URL?.replace(/\/$/, '') || null,
  // WAHA_WS_MODE=on — принимать события через WebSocket (ws(s)://<waha>/ws),
  // не регистрируя webhook на новых сессиях. WEBHOOK_URL остаётся запасным каналом.
  wahaWsMode: flag('WAHA_WS_MODE'),
  dataDir: path.resolve(process.env.DATA_DIR ?? './data'),
  requestTimeoutMs: Number(process.env.WAHA_TIMEOUT_MS ?? 30_000),
  // Медиа качаем через WAHA, которая при ошибке (например 403) ретраит
  // скачивание сама — не ждём её ретраи дольше этого срока, иначе
  // вложение «висит» спиннером по полминуты.
  mediaTimeoutMs: Number(process.env.WAHA_MEDIA_TIMEOUT_MS ?? 10_000),
  // downloadMedia=true заставляет WAHA скачать все медиа страницы истории
  // до ответа: чаты с нерабочими ссылками (403) открываются заметно дольше.
  // off = WAHA_DOWNLOAD_MEDIA=off — сообщения приходят быстрее, а вложения
  // показываются кнопкой «Медиа не скачано WAHA». По умолчанию включено.
  downloadMedia: !['off', 'false', '0', 'no'].includes((process.env.WAHA_DOWNLOAD_MEDIA ?? '').trim().toLowerCase()),
  maxUploadMb: Number(process.env.MAX_UPLOAD_MB ?? 15),
}
