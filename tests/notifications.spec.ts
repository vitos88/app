import { test, expect } from '@playwright/test'

const MOCK = 'http://localhost:13000'

// chats[1] мока: id = `79001${String(1000000 + 1).slice(-7)}@c.us` = 790011000001@c.us, имя «Илья Волков».
const TARGET_CHAT = '790011000001@c.us'

function incomingMessage(id: string, body: string, chatId = TARGET_CHAT) {
  return {
    event: 'message',
    session: 'default',
    payload: {
      id,
      timestamp: Math.floor(Date.now() / 1000),
      from: chatId,
      to: '79000000000@c.us',
      fromMe: false,
      body,
      hasMedia: false,
    },
  }
}

test('всплывающее уведомление и пометка непрочитанного не пропадают после рефетча и перезагрузки', async ({ page }) => {
  const consoleErrors: string[] = []
  page.on('console', (message) => { if (message.type() === 'error') consoleErrors.push(message.text()) })

  const authorization = { authorization: `Bearer ${'test-browser-token'}` }
  const saved = await page.request.get('/api/connections', { headers: authorization })
  expect(saved.ok()).toBe(true)
  for (const connection of await saved.json() as Array<{ id: string }>) {
    const removed = await page.request.delete(`/api/connections/${connection.id}`, { headers: authorization })
    expect(removed.ok()).toBe(true)
  }

  await page.goto('/')
  await page.getByLabel('Ключ доступа').fill('test-browser-token')
  await page.getByRole('button', { name: 'Войти' }).click()
  await expect(page.getByRole('heading', { name: 'Подключить WAHA Core' })).toBeVisible()
  await page.getByLabel('Название сервера').fill('Уведомления')
  await page.getByLabel('IP или URL сервера WAHA').fill(MOCK)
  await page.getByLabel('Сессия для быстрого открытия').fill('default')
  await page.getByRole('button', { name: 'Проверить и подключить' }).click()

  await expect(page.getByRole('heading', { name: 'Чаты' })).toBeVisible()
  await expect(page.locator('.realtime-state')).toContainText('События в реальном времени')

  // Открываем первый чат: его пометка (база с сервера) должна сняться.
  await page.locator('.chat-row').first().click()
  await expect(page.locator('.message-bubble').first()).toBeVisible()

  const targetRow = page.locator('.chat-row', { hasText: 'Илья Волков' }).first()
  const messageToast = page.locator('[data-sonner-toast]', { hasText: 'Илья Волков' })

  // Первое входящее сообщение в другой чат: всплывающее уведомление и бейдж 1.
  await page.request.post(`${MOCK}/demo/emit`, { data: incomingMessage(`false_${TARGET_CHAT}_NOTIF1`, 'Проверка уведомления 1') })
  await expect(messageToast.first()).toContainText('Проверка уведомления 1')
  await expect(targetRow.locator('.unread-badge')).toHaveText('1')

  // Рефетч списка чатов происходит примерно через 1.2 c — пометка обязана его пережить.
  await page.waitForTimeout(2600)
  await expect(targetRow.locator('.unread-badge')).toHaveText('1')

  // Перезагрузка страницы не теряет пометку: счётчик непрочитанных хранится на сервере.
  await page.reload()
  await expect(page.locator('.realtime-state')).toContainText('События в реальном времени')
  await expect(targetRow.locator('.unread-badge')).toHaveText('1')

  // Второе сообщение в тот же чат: счётчик растёт, а не сбрасывается.
  await page.request.post(`${MOCK}/demo/emit`, { data: incomingMessage(`false_${TARGET_CHAT}_NOTIF2`, 'Проверка уведомления 2') })
  await expect(targetRow.locator('.unread-badge')).toHaveText('2')

  // Открытие чата из уведомления снимает пометку.
  await messageToast.last().getByRole('button', { name: 'Открыть' }).click()
  await expect(page.locator('.conversation-header h2')).toHaveText('Илья Волков')
  await expect(targetRow.locator('.unread-badge')).toHaveCount(0)

  // Сообщение в открытый чат появляется мгновенно и бейдж не создаёт.
  await page.request.post(`${MOCK}/demo/emit`, { data: incomingMessage(`false_${TARGET_CHAT}_NOTIF3`, 'Проверка уведомления 3') })
  await expect(page.locator('.message-bubble', { hasText: 'Проверка уведомления 3' })).toBeVisible()
  await expect(targetRow.locator('.unread-badge')).toHaveCount(0)

  expect(consoleErrors).toEqual([])
})
