# WAHA Desk

Веб-чат для самостоятельно размещённого **WAHA Core**. React + TypeScript + Vite, backend на Fastify. Поддерживаются несколько WAHA-серверов и большой реестр сессий.

## Что работает

- Подключение WAHA по URL/IP, порту и API-ключу; быстрый переход к указанной сессии.
- Создание, запуск, остановка, перезапуск и logout сессий; QR и pairing code.
- Виртуализированные списки сессий и чатов: тысячи записей не превращаются в тысячи DOM-элементов.
- Чаты постранично по 50, сообщения постранично по 50, догрузка истории.
- Текст и выбор эмодзи, ответы, изображения, файлы, аудио/видео, геолокации с переходом на карту, контакты vCard, опросы и мероприятия WhatsApp, статусы доставки и прочтения.
- Реакции на сообщения: быстрый выбор, полный список эмодзи, счётчики и удаление своей реакции.
- Фото профилей для виртуализированных видимых чатов; в личной переписке — online/typing и время последнего визита через WAHA Presence API.
- Новый чат по номеру, поиск по загруженным чатам и сообщениям, фильтр непрочитанных.
- Входящие события через WAHA webhook → backend → SSE, без полной перезагрузки страницы.
- Всплывающие уведомления о входящих сообщениях с кнопкой «Открыть»; при свёрнутой вкладке — системные уведомления браузера (разрешение спрашивается один раз при входе).
- Счётчик непрочитанных ведётся на сервере (`data/unread.json`): пометка «новое» переживает перезагрузку страницы, дубли message/message.any не удваивают счётчик, а ответ из любого клиента (в том числе с телефона) тоже снимает пометку. Квитанция «прочитано» уходит сначала в исходной форме chatId из события (например, `@lid` у GOWS — иначе WhatsApp молча не помечает чат), затем в нормализованной `@c.us`, с устаревшим `sendSeen` как последним фолбэком.
- Синхронизация прочитанного между устройствами: когда чат прочитан на телефоне или в другом связанном клиенте без ответа, движок присылает квитанцию `message.ack` (`ackName: READ`/`PLAYED`) по конкретным сообщениям — backend снимает пометку по id сообщения и сразу оповещает открытые вкладки событием `chat.read` (со всеми формами chatId, включая `@lid`). Квитанции `DEVICE` и «собеседник прочитал наш ответ» пометку не трогают.
- Мобильная навигация «сессии → чаты → переписка».
- WAHA API-ключи не попадают в браузер и хранятся в `data/connections.json` с AES-256-GCM.
- HMAC-SHA512 webhook, Bearer-токен входа, security headers, rate limit и ограничение размера файлов.

## Требования

- Node.js **22.12+ или 24 LTS**, npm.
- WAHA Core с доступным HTTP API. Официальная документация: https://waha.devlike.pro/docs/
- Для production на Ubuntu: Docker с Compose plugin; Nginx и HTTPS для внешнего доступа.

## Быстрый запуск на Mac

Откройте Terminal в каталоге проекта `app`:

```bash
npm ci
npm run setup
npm run dev
```

`npm run setup` один раз создаёт `.env` и печатает ключ входа. Повторный запуск не перезаписывает файл.

Откройте **http://localhost:7100**, введите ключ из `APP_ACCESS_TOKEN`, затем нажмите «Подключить WAHA Core»:

- **IP или URL**: например `http://localhost:3000` для WAHA на этом Mac или `http://192.168.1.10:3000` для удалённого сервера.
- **WAHA API key**: значение `WHATSAPP_API_KEY`; если авторизация в WAHA выключена, оставьте пустым.
- **Сессия**: например `default`; можно оставить пустым и выбрать позже.

Frontend работает на `7100`, backend — на `8787`. Vite передаёт `/api` на backend. Остановка: `Ctrl+C` в терминале.

### Если WAHA запущен в Docker на Mac

При `WAHA_WS_MODE=on` (значение по умолчанию в `.env.example`) ничего дополнительно настраивать не нужно: backend сам подключается к `ws(s)://<waha>/ws` и получает события — ни публичного адреса, ни webhook.

Прежний вариант — webhook-канал: в `.env` задаётся

```ini
WEBHOOK_URL=http://host.docker.internal:8787
WAHA_WS_MODE=off
```

Это адрес backend из контейнера WAHA. Новые сессии, созданные через WAHA Desk, получают webhook автоматически.

Для уже существующих сессий на **одном** WAHA-сервере добавьте в его Docker Compose (только если WAHA_WS_MODE=off):

```yaml
services:
  waha:
    environment:
      WHATSAPP_HOOK_URL: http://host.docker.internal:8787/api/webhooks/waha
      WHATSAPP_HOOK_EVENTS: message,message.any,message.reaction,message.ack,session.status
      WHATSAPP_HOOK_HMAC_KEY: значение_WEBHOOK_SECRET_из_.env
```

Пересоздайте контейнер WAHA после изменения конфигурации. Не публикуйте порт WAHA `3000` в интернет без защиты.

### Демо без реального WhatsApp

```bash
npm run demo
```

Откройте `http://localhost:7100`, войдите ключом из `.env` и подключите `http://localhost:3000`. API key можно оставить пустым. Демо создаёт 1000 сессий, 137 чатов и тестовую историю. Не используйте mock в production.

## Перенос на Ubuntu через Docker

Скопируйте содержимое `app` на сервер, например в `/opt/waha-desk`. Не копируйте локальные `node_modules`, `dist` и `.env`; секреты production создайте заново.

Установите секреты и режим событий. При `WAHA_WS_MODE=on` (по умолчанию) публичный адрес для webhook не нужен вообще — WAHA Desk сам устанавливает исходящие WebSocket-соединения к каждому WAHA-серверу:

```bash
cd /opt/waha-desk
cp .env.example .env
openssl rand -hex 24   # вставить в APP_ACCESS_TOKEN
openssl rand -hex 32   # вставить в APP_SECRET
openssl rand -hex 32   # вставить в WEBHOOK_SECRET (нужен и как резервный канал HMAC)
nano .env               # WAHA_WS_MODE=on уже задан; WEBHOOK_URL оставьте пустым
chmod 600 .env
```

Если предпочитаете webhook-канал: `WAHA_WS_MODE=off` и `WEBHOOK_URL` по сетевой схеме:

- WAHA в стандартном Docker bridge на том же Ubuntu: обычно `http://172.17.0.1:8787`.
- Если WAHA запущен с `host.docker.internal:host-gateway`: `http://host.docker.internal:8787`.
- Если WAHA на другом сервере: доступный ему IP или HTTPS-домен backend, без `/` в конце.

Запуск:

```bash
docker compose up -d --build
docker compose ps
docker compose logs -f waha-desk
```

Проверка:

```bash
curl http://127.0.0.1:8787/api/health
```

Обновление после копирования новой версии:

```bash
docker compose up -d --build
```

Подключения сохраняются в Docker volume `waha-desk-data`. Сессии WhatsApp хранятся отдельно в хранилище WAHA; удаление подключения в интерфейсе их не удаляет.

### Nginx и HTTPS

Пример для `chat.example.com`:

```nginx
server {
    listen 80;
    server_name chat.example.com;

    location / {
        proxy_pass http://127.0.0.1:8787;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_buffering off;       # важно для SSE
        proxy_read_timeout 3600s;  # длинное realtime-соединение
    }
}
```

Выпустите TLS-сертификат привычным способом (например, Certbot). Откройте `https://chat.example.com`. При `WAHA_WS_MODE=off` после HTTPS задайте в `.env` `WEBHOOK_URL=https://chat.example.com` и перезапустите `docker compose up -d`. В режиме WebSocket домен не нужен: соединение к WAHA инициирует сам backend. Firewall должен разрешать порт `8787` только от доверенной сети, если Nginx стоит там же.

## Режимы приёма событий: WebSocket или webhook

`WAHA_WS_MODE=on` — режим по умолчанию. Backend открывает по одному исходящему WebSocket-соединению к каждому WAHA-серверу (`ws(s)://<waha>/ws?session=*&events=...&x-api-key=...`) и получает те же event-пейлоады, что приходят через webhook. Преимущества:

- не нужны публичный домен, HTTPS и открытый наружу порт для webhook — соединение инициирует WAHA Desk;
- работает с любым числом WAHA-серверов без per-session URL;
- при разрыве соединения хаб переподключается с экспоненциальной задержкой (1…60 с) и ping/pong-контролем каждые 30 с;
- события существующих сессий приходят без изменения их `config.webhooks` — просто добавьте сервер в «Подключения».

Новые сессии в этом режиме создаются без webhook в `config`. Если одновременно задан и `WEBHOOK_URL`, оба канала работают параллельно (webhook — резервным), дубли между каналами отсекаются дедупликацией по `id` события. Диагностика:

```bash
curl -H "Authorization: Bearer $APP_ACCESS_TOKEN" http://127.0.0.1:8787/api/realtime
```

возвращает `mode`, адрес webhook-канала и состояние сокета каждого подключения (`connecting`/`open`). В логах канал помечен модулем `waha-socket`.

`WAHA_WS_MODE=off` — прежнее поведение: события приходят через webhook (см. раздел ниже), новые сессии получают webhook-конфиг автоматически.

## Webhook при нескольких WAHA-серверах

Общий webhook без ID однозначно сопоставляется приложением только когда в WAHA Desk сохранено **одно** подключение. Для нескольких серверов используйте per-session URL из окна «Настройки подключения»:

```text
https://chat.example.com/api/webhooks/waha/<ID подключения>
```

В конфигурации сессии WAHA:

```json
{
  "url": "https://chat.example.com/api/webhooks/waha/<ID>",
  "events": ["message", "message.any", "message.reaction", "message.ack", "session.status"],
  "hmac": { "key": "<WEBHOOK_SECRET>" },
  "customHeaders": [{ "name": "X-Waha-Desk-Connection", "value": "<ID>" }],
  "retries": { "policy": "exponential", "delaySeconds": 2, "attempts": 15 }
}
```

`PUT /api/sessions/{session}` у WAHA требует полную конфигурацию и может перезапустить сессию: сначала получите и сохраните текущий `config`, затем объедините webhook с ним. Новые сессии WAHA Desk настраивает сам.

## Что означает «1000+ сессий»

WAHA Desk рассчитан на большой реестр: виртуализация, страницы, один SSE на выбранную сессию, ограниченная частота инвалидации списка чатов и keep-alive HTTP-клиент Node.js. В браузерном тесте при 1000 сессиях рендерятся только видимые строки (22 в тестовом viewport).

**Это не означает, что один WAHA Core/WEBJS контейнер сможет одновременно держать 1000 рабочих WhatsApp-аккаунтов.** WEBJS использует браузерные процессы и может быстро упереться в CPU/RAM. Распределяйте сессии по нескольким WAHA-серверам, добавляйте каждый сервер в интерфейс и проводите нагрузочное тестирование на своём движке и профиле сообщений. NOWEB/GOWS и их ограничения проверяйте в официальной таблице возможностей WAHA.

Текущий backend запускайте одним экземпляром. Для нескольких реплик понадобится общий event bus (Redis Streams/NATS), внешняя дедупликация и общее хранилище подключений; это в проект не включено. WAHA Desk не является отдельной durable БД сообщений: история загружается из WAHA, поэтому события за время остановки приложения не складываются в собственную очередь. Есть три исключения: реакции сохраняются в `data/reactions.json` и `data/reactions.jsonl`, полученные по webhook мероприятия — в `data/events.json` и `data/events.jsonl` (WAHA GOWS может не возвращать их в истории), а счётчик непрочитанных — в `data/unread.json` и `data/unread.jsonl` (вместе с исходной `@lid`-формой чата — она нужна квитанциям «прочитано» у GOWS), потому что WAHA в `chats/overview` почти всегда отдаёт `unreadCount=0`. Опросы разбираются из обычного ответа WAHA и из `_data.Message.pollCreationMessageV3`.

## Безопасность и эксплуатация

- `APP_ACCESS_TOKEN` — общий ключ одного рабочего пространства, не система ролей и не многопользовательская авторизация.
- Используйте HTTPS, длинные случайные секреты и закрытый WAHA API.
- Делайте backup `.env`, Docker volume приложения и session storage каждого WAHA. Потеря `APP_SECRET` означает необходимость заново добавить подключения.
- Лимит вложения: `MAX_UPLOAD_MB=15`. Увеличение лимита требует также учитывать лимиты WAHA/WhatsApp и Nginx (`client_max_body_size`).
- Не используйте массовые холодные рассылки: WAHA не отменяет ограничения и антиспам-правила WhatsApp.
- Поиск чатов работает по уже загруженным страницам; кнопка «Загрузить ещё» подгружает следующие 50.

## Команды разработки

```bash
npm run dev           # frontend + backend с watch
npm run demo          # то же + mock WAHA на :3000
npm run build         # dist/ + dist-server/
npm start             # production server на :8787 после build
npm test              # 25 интеграционных API/SSE/storage/WS/непрочитанные-тестов
npm run test:browser  # Chromium: эмодзи, реакции, медиа, 1000 сессий, QR, mobile, уведомления и непрочитанные
npm run lint          # ESLint
```

Перед `npm start` в production задайте `NODE_ENV=production` и три секрета. Без них production-сервер намеренно не стартует.

## Структура

```text
src/                 React-интерфейс
server/              Fastify proxy, шифрование, webhook, WebSocket и SSE
server/waha-socket.ts  приём событий WAHA по WebSocket (WAHA_WS_MODE)
server/unread-store.ts  серверный счётчик непрочитанных (data/unread.json)
scripts/             dev runner и генератор .env
server/mock-waha.ts  демонстрационный WAHA (HTTP + WebSocket)
server/app.test.ts   интеграционные тесты
tests/               браузерный сценарий Playwright
```

Если не задан ни `WAHA_WS_MODE=on`, ни `WEBHOOK_URL`, интерфейс продолжит работать с периодическим обновлением каждые 60 секунд, но для живого чата включите один из каналов событий.
