import { app, BrowserWindow, ipcMain, shell } from 'electron'
import { join } from 'path'
import { spawn, ChildProcess } from 'child_process'
import * as http from 'http'
import * as https from 'https'
import * as dotenv from 'dotenv'

// Load .env from app root
dotenv.config({ path: join(app.getAppPath(), '.env') })

// ── Embedded Express proxy (Claude API) ──────────────────────────────────────
let expressServer: http.Server | null = null

async function startExpressServer() {
  try {
    const express = (await import('express')).default
    const cors = (await import('cors')).default
    const Anthropic = (await import('@anthropic-ai/sdk')).default

    const multer = (await import('multer')).default
    const expressApp = express()
    const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 50 * 1024 * 1024 } })
    const OMNIVOICE = process.env.OMNIVOICE_HOST ?? 'http://localhost:8000'
    expressApp.use(cors({ origin: '*' }))
    expressApp.use(express.json({ limit: '2mb' }))

    const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY })

    expressApp.post('/api/claude/generate', async (req: any, res: any) => {
      try {
        const { systemPrompt, context } = req.body
        const message = await anthropic.messages.create({
          model: 'claude-haiku-4-5',
          max_tokens: 200,
          system: systemPrompt,
          messages: [{ role: 'user', content: context }]
        })
        const text = message.content[0].type === 'text' ? message.content[0].text : ''
        res.json({ dialogue: text.trim() })
      } catch (err: any) {
        console.error('[Claude] Error:', err.message)
        res.status(500).json({ error: err.message })
      }
    })

    // ── OmniVoice proxy routes ────────────────────────────────────────────
    expressApp.post('/api/voice/clone', upload.single('audio'), async (req: any, res: any) => {
      try {
        if (!req.file) return res.status(400).json({ error: 'No audio file' })
        const FormData = (await import('form-data')).default
        const { default: fetch } = await import('node-fetch')
        const form = new FormData()
        form.append('audio', req.file.buffer, { filename: req.file.originalname || 'voice.webm', contentType: req.file.mimetype })
        const r = await fetch(`${OMNIVOICE}/clone`, { method: 'POST', body: form, headers: form.getHeaders() })
        if (!r.ok) return res.status(r.status).json({ error: await r.text() })
        res.json(await r.json())
      } catch (e: any) {
        res.status(503).json({ error: 'OmniVoice 서버에 연결할 수 없습니다. 서버가 실행 중인지 확인해주세요.' })
      }
    })

    expressApp.post('/api/voice/tts', async (req: any, res: any) => {
      try {
        const { default: fetch } = await import('node-fetch')
        const r = await fetch(`${OMNIVOICE}/tts`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(req.body) })
        if (!r.ok) return res.status(r.status).json({ error: 'TTS failed' })
        res.setHeader('Content-Type', r.headers.get('content-type') || 'audio/wav')
        r.body?.pipe(res)
      } catch (e: any) {
        res.status(503).json({ error: 'TTS 실패' })
      }
    })

    expressApp.get('/api/voice/status', async (_req: any, res: any) => {
      try {
        const { default: fetch } = await import('node-fetch')
        const r = await fetch(`${OMNIVOICE}/`, { method: 'GET', signal: AbortSignal.timeout(2000) })
        res.json({ omnivoice: r.ok ? 'ok' : 'error' })
      } catch { res.json({ omnivoice: 'offline' }) }
    })

    expressApp.get('/api/health', (_req: any, res: any) => res.json({ status: 'ok' }))

    expressServer = expressApp.listen(3001, '127.0.0.1', () => {
      console.log('[Proxy] Server running on :3001 (Claude + OmniVoice proxy)')
    })
  } catch (err) {
    console.error('[Proxy] Failed to start Express server:', err)
  }
}

// ── OmniVoice Python server ──────────────────────────────────────────────────
let omniVoiceProcess: ChildProcess | null = null

function isOmniVoiceRunning(): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.request(
      { host: '127.0.0.1', port: 8000, path: '/', method: 'GET', timeout: 1000 },
      () => resolve(true)
    )
    req.on('error', () => resolve(false))
    req.on('timeout', () => { req.destroy(); resolve(false) })
    req.end()
  })
}

async function waitForOmniVoice(maxWaitMs = 60000): Promise<boolean> {
  const start = Date.now()
  while (Date.now() - start < maxWaitMs) {
    if (await isOmniVoiceRunning()) return true
    await new Promise(r => setTimeout(r, 1500))
  }
  return false
}

async function startOmniVoice() {
  const already = await isOmniVoiceRunning()
  if (already) {
    console.log('[OmniVoice] Already running on :8000')
    mainWindow?.webContents.send('omnivoice:status', 'ready')
    return
  }
  const startCmd = process.env.OMNIVOICE_START_CMD?.trim()
  if (!startCmd) {
    console.warn('[OmniVoice] OMNIVOICE_START_CMD not set — skipping auto-start')
    return
  }

  console.log('[OmniVoice] Starting server...')
  mainWindow?.webContents.send('omnivoice:status', 'loading')

  // Parse: first token is exe, rest are args (handles paths with spaces if quoted)
  const parts = startCmd.match(/(?:[^\s"]+|"[^"]*")+/g) ?? [startCmd]
  const exe = parts[0].replace(/^"|"$/g, '')
  const args = parts.slice(1).map((a: string) => a.replace(/^"|"$/g, ''))

  omniVoiceProcess = spawn(exe, args, {
    detached: false,
    stdio: ['ignore', 'pipe', 'pipe'],
    cwd: require('path').dirname(exe)
  })

  omniVoiceProcess.stdout?.on('data', (d: Buffer) => console.log('[OmniVoice]', d.toString().trim()))
  omniVoiceProcess.stderr?.on('data', (d: Buffer) => console.log('[OmniVoice]', d.toString().trim()))
  omniVoiceProcess.on('error', (err) => {
    console.error('[OmniVoice] Spawn error:', err)
    mainWindow?.webContents.send('omnivoice:status', 'error')
  })
  omniVoiceProcess.on('exit', (code) => {
    console.log('[OmniVoice] Exited with code', code)
    if (code !== 0) mainWindow?.webContents.send('omnivoice:status', 'error')
  })

  // Wait for server to be ready (model loading takes time)
  const ready = await waitForOmniVoice(90000)
  if (ready) {
    console.log('[OmniVoice] ✅ Server ready on :8000')
    mainWindow?.webContents.send('omnivoice:status', 'ready')
  } else {
    console.error('[OmniVoice] ❌ Server did not start within 90s')
    mainWindow?.webContents.send('omnivoice:status', 'timeout')
  }
}


// ── BrowserWindow ─────────────────────────────────────────────────────────────
let mainWindow: BrowserWindow | null = null

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 960,
    minHeight: 600,
    backgroundColor: '#0A0E1A',
    titleBarStyle: 'hiddenInset',
    frame: false,
    show: false,
    webPreferences: {
      preload: join(__dirname, '../preload/preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  })

  mainWindow.once('ready-to-show', () => {
    mainWindow!.show()
    mainWindow!.maximize()
  })

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url)
    return { action: 'deny' }
  })

  if (!app.isPackaged && process.env.NODE_ENV === 'development') {
    mainWindow.loadURL('http://localhost:5173')
    mainWindow.webContents.openDevTools()
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

// ── IPC ───────────────────────────────────────────────────────────────────────
ipcMain.on('window:minimize', () => mainWindow?.minimize())
ipcMain.on('window:maximize', () => {
  if (mainWindow?.isMaximized()) mainWindow.unmaximize()
  else mainWindow?.maximize()
})
ipcMain.on('window:close', () => mainWindow?.close())
ipcMain.handle('app:getVersion', () => app.getVersion())
ipcMain.handle('env:get', (_e, key: string) => {
  const allowed = ['OMNIVOICE_HOST', 'PROXY_PORT']
  return allowed.includes(key) ? (process.env[key] ?? null) : null
})

// ── Lifecycle ─────────────────────────────────────────────────────────────────
app.whenReady().then(async () => {
  // Express proxy starts immediately (fast)
  await startExpressServer()

  // Window shows first, then OmniVoice starts in background
  createWindow()

  // OmniVoice takes time to load model — run after window is ready
  mainWindow!.once('ready-to-show', () => {
    startOmniVoice()  // non-blocking, sends IPC when ready
  })

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})


app.on('window-all-closed', () => {
  expressServer?.close()
  if (omniVoiceProcess && !omniVoiceProcess.killed) omniVoiceProcess.kill()
  if (process.platform !== 'darwin') app.quit()
})
