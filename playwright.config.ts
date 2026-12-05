import 'dotenv/config'
import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: './tests',
  timeout: 90_000,
  fullyParallel: false,
  workers: 1,
  use: {
    baseURL: 'http://127.0.0.1:17100',
    viewport: { width: 1440, height: 960 },
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
  },
  webServer: {
    // Полностью изолированный стенд: не использует реальные подключения и порты разработки.
    command: 'rm -rf .test-data && DATA_DIR=.test-data PORT=18787 MOCK_PORT=13000 WAHA_WS_MODE=on VITE_BACKEND_URL=http://127.0.0.1:18787 APP_ACCESS_TOKEN=test-browser-token APP_SECRET=test-browser-app-secret WEBHOOK_SECRET=test-browser-webhook-secret LOG_LEVEL=silent npx concurrently -k "npm:mock:waha" "npm run dev -- --port 17100 --strictPort"',
    url: 'http://127.0.0.1:17100',
    reuseExistingServer: false,
    timeout: 30_000,
  },
})
