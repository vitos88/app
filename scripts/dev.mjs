import { spawn } from 'node:child_process'

const args = process.argv.slice(2)
const allowed = []
for (let index = 0; index < args.length; index += 1) {
  const arg = args[index]
  if (arg === '--host' || arg === '--port' || arg === '--strictPort') {
    allowed.push(arg)
    if (arg !== '--strictPort' && args[index + 1] && !args[index + 1].startsWith('--')) allowed.push(args[++index])
  }
}

const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
const server = spawn(npm, ['run', 'dev:server'], { stdio: 'inherit', env: process.env })
const client = spawn(npm, ['run', 'dev:client', '--', ...allowed], { stdio: 'inherit', env: process.env })
let closing = false

function close(code = 0) {
  if (closing) return
  closing = true
  server.kill('SIGTERM')
  client.kill('SIGTERM')
  setTimeout(() => process.exit(code), 300).unref()
}

server.on('exit', (code) => { if (!closing && code) close(code) })
client.on('exit', (code) => { if (!closing && code) close(code) })
process.on('SIGINT', () => close(0))
process.on('SIGTERM', () => close(0))
