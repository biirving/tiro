import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  net,
  protocol,
  shell,
  type IpcMainInvokeEvent,
} from 'electron'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { basename, join, normalize, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import type {
  AskEvent,
  AskRequest,
  Concept,
  DocPayload,
  Failure,
  MenuAction,
  OpenedPdf,
  ProviderId,
} from '@shared/types'
import { getDoc, putDoc } from './docs'
import { MissingDocError } from './providers'
import {
  ask,
  cancelAsk,
  describeError,
  extractConcepts,
  listModels,
  providerState,
  sessionTotals,
} from './providers'
import { configureUsageLog, reportDocument, reportProvider } from './providers/usage'
import { chunkCode, chunkDocument } from './index/chunks'
import { indexPassages, indexedScope } from './index/local'
import { linkRepo, matchCode, repoFor } from './repo/match'
import { readCode } from './repo/read'
import { clearApiKey, setApiKey, setOllamaHost, setProvider } from './settings'

const isDev = !app.isPackaged
/** Diagnostics in a packaged build: TIRO_DEBUG=1 to see why a window came up blank. */
const isDebug = isDev || process.env.TIRO_DEBUG === '1'
const isMac = process.platform === 'darwin'
const RENDERER_ROOT = join(__dirname, '../renderer')

/**
 * Production loads the renderer over app:// rather than file://. A real origin
 * keeps module workers — pdf.js runs on one — and fetch behaving normally.
 */
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'app',
    privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true },
  },
])

/**
 * Every open window, with the documents its tabs hold.
 *
 * A document lives in one window at a time. Its notes and conversation are
 * saved per document, so two windows holding it would overwrite each other.
 */
const owned = new Map<BrowserWindow, Set<string>>()
/** PDFs handed to us before the app was ready to open a window. */
let queuedFiles: string[] = []
let lastFocused: BrowserWindow | null = null
/** A tab dragged onto another window: its path, and the window it goes to. */
const handOffs = new Map<string, BrowserWindow>()

/** Where menu commands and files from Finder go: the window in front. */
function frontWindow(): BrowserWindow | null {
  const focused = BrowserWindow.getFocusedWindow()
  if (focused && owned.has(focused)) return focused
  if (lastFocused && owned.has(lastFocused)) return lastFocused
  return [...owned.keys()].at(-1) ?? null
}

function ownerOf(path: string): BrowserWindow | null {
  for (const [win, paths] of owned) if (paths.has(path)) return win
  return null
}

function bringForward(win: BrowserWindow): void {
  if (win.isMinimized()) win.restore()
  win.focus()
}

const CSP =
  "default-src 'self'; " +
  "script-src 'self'; " +
  "style-src 'self' 'unsafe-inline'; " +
  "img-src 'self' data: blob:; " +
  "font-src 'self' data:; " +
  "connect-src 'self'; " +
  "worker-src 'self' blob:; " +
  "object-src 'none'; " +
  "frame-src 'none'"

function serveRenderer(): void {
  protocol.handle('app', async (request) => {
    const { pathname } = new URL(request.url)
    const relative = decodeURIComponent(pathname === '/' ? '/index.html' : pathname)
    const filePath = normalize(join(RENDERER_ROOT, relative))

    if (filePath !== RENDERER_ROOT && !filePath.startsWith(RENDERER_ROOT + sep)) {
      return new Response('Forbidden', { status: 403 })
    }

    const response = await net.fetch(pathToFileURL(filePath).toString())
    const headers = new Headers(response.headers)
    headers.set('Content-Security-Policy', CSP)
    return new Response(response.body, { status: response.status, headers })
  })
}

async function readPdf(path: string): Promise<OpenedPdf | null> {
  try {
    const bytes = new Uint8Array(await readFile(path))
    return { path, name: basename(path), bytes }
  } catch {
    return null
  }
}

function sendMenu(action: MenuAction): void {
  frontWindow()?.webContents.send('tiro:menu', action)
}

async function openViaDialog(): Promise<OpenedPdf | null> {
  const result = await dialog.showOpenDialog({
    title: 'Open a PDF',
    properties: ['openFile'],
    filters: [{ name: 'PDF', extensions: ['pdf'] }],
  })
  const path = result.filePaths[0]
  return result.canceled || !path ? null : readPdf(path)
}

async function pickViaDialog(): Promise<OpenedPdf[]> {
  const result = await dialog.showOpenDialog({
    title: 'Attach papers',
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: 'PDF', extensions: ['pdf'] }],
    buttonLabel: 'Attach',
  })
  if (result.canceled) return []
  const files = await Promise.all(result.filePaths.map(readPdf))
  return files.filter((file): file is OpenedPdf => file !== null)
}

/**
 * Hands a PDF to a window: the one already holding it, else the one asked for,
 * else the one in front. With no window open, it opens one for the file.
 */
async function deliverFile(path: string, to?: BrowserWindow): Promise<void> {
  if (!app.isReady()) {
    queuedFiles.push(path)
    return
  }
  const win = ownerOf(path) ?? to ?? frontWindow()
  if (!win) {
    createWindow({ files: [path] })
    return
  }
  const file = await readPdf(path)
  if (file && !win.isDestroyed()) {
    bringForward(win)
    win.webContents.send('tiro:open-file', file)
  }
}

/** Supports `tiro a.pdf b.pdf`, opening each as its own tab. */
function pdfsFromArgv(argv: string[]): string[] {
  return argv.slice(1).filter((arg) => arg.toLowerCase().endsWith('.pdf') && existsSync(arg))
}

function buildMenu(): void {
  const appMenu: Electron.MenuItemConstructorOptions[] = isMac
    ? [
        {
          role: 'appMenu',
          submenu: [
            { role: 'about' },
            { type: 'separator' },
            {
              label: 'Settings…',
              accelerator: 'CmdOrCtrl+,',
              click: () => sendMenu('settings'),
            },
            { type: 'separator' },
            { role: 'services' },
            { type: 'separator' },
            { role: 'hide' },
            { role: 'hideOthers' },
            { role: 'unhide' },
            { type: 'separator' },
            { role: 'quit' },
          ],
        },
      ]
    : []

  const template: Electron.MenuItemConstructorOptions[] = [
    ...appMenu,
    {
      label: 'File',
      submenu: [
        { label: 'Open PDF…', accelerator: 'CmdOrCtrl+O', click: () => sendMenu('open') },
        { label: 'New Tab', accelerator: 'CmdOrCtrl+T', click: () => sendMenu('new-tab') },
        { label: 'New Window', accelerator: 'CmdOrCtrl+Shift+N', click: () => createWindow() },
        { type: 'separator' },
        { label: 'Close Tab', accelerator: 'CmdOrCtrl+W', click: () => sendMenu('close-tab') },
        // ⌘W belongs to the tab now, so the window moves to ⌘⇧W.
        isMac
          ? { role: 'close', label: 'Close Window', accelerator: 'CmdOrCtrl+Shift+W' }
          : { role: 'quit' },
        // Settings lives in the app menu on macOS and here everywhere else.
        ...(isMac
          ? []
          : ([
              { type: 'separator' },
              {
                label: 'Settings…',
                accelerator: 'CmdOrCtrl+,',
                click: () => sendMenu('settings'),
              },
            ] as Electron.MenuItemConstructorOptions[])),
      ],
    },
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [
        { label: 'Find in Document', accelerator: 'CmdOrCtrl+F', click: () => sendMenu('find') },
        { type: 'separator' },
        { label: 'Zoom In', accelerator: 'CmdOrCtrl+Plus', click: () => sendMenu('zoom-in') },
        { label: 'Zoom Out', accelerator: 'CmdOrCtrl+-', click: () => sendMenu('zoom-out') },
        { label: 'Actual Size', accelerator: 'CmdOrCtrl+0', click: () => sendMenu('zoom-reset') },
        { type: 'separator' },
        { role: 'togglefullscreen' },
        ...(isDev
          ? ([{ role: 'toggleDevTools' }] as Electron.MenuItemConstructorOptions[])
          : []),
      ],
    },
    {
      label: 'Window',
      submenu: [
        {
          label: 'Next Tab',
          accelerator: 'CmdOrCtrl+Shift+]',
          click: () => sendMenu('next-tab'),
        },
        {
          label: 'Previous Tab',
          accelerator: 'CmdOrCtrl+Shift+[',
          click: () => sendMenu('prev-tab'),
        },
        { label: 'Move Tab to New Window', click: () => sendMenu('move-to-window') },
        { type: 'separator' },
        { role: 'minimize' },
        { role: 'zoom' },
        ...(isMac
          ? ([{ type: 'separator' }, { role: 'front' }] as Electron.MenuItemConstructorOptions[])
          : []),
      ],
    },
    {
      role: 'help',
      submenu: [
        {
          label: 'Get an Anthropic API key',
          click: () => shell.openExternal('https://console.anthropic.com/settings/keys'),
        },
      ],
    },
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

interface WindowOptions {
  /** PDFs to open as tabs once the window is ready, in order. */
  files?: string[]
  /** Screen point the window's top-left corner should land near. */
  at?: { x: number; y: number }
  /** Size to match, usually the window a tab was dragged out of. */
  size?: { width: number; height: number }
}

function createWindow({ files = [], at, size }: WindowOptions = {}): BrowserWindow {
  const win = new BrowserWindow({
    width: size?.width ?? 1440,
    height: size?.height ?? 940,
    ...(at ? { x: Math.round(at.x), y: Math.round(at.y) } : {}),
    minWidth: 900,
    minHeight: 600,
    show: false,
    backgroundColor: '#0b0f16',
    // The inset title bar is a macOS affordance; elsewhere keep the native frame.
    ...(isMac
      ? { titleBarStyle: 'hiddenInset' as const, trafficLightPosition: { x: 18, y: 20 } }
      : {}),
    icon: process.platform === 'linux' ? join(__dirname, '../../build/icon.png') : undefined,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  })

  owned.set(win, new Set())
  win.on('focus', () => {
    lastFocused = win
  })
  // A reload starts the renderer with no tabs, so it holds nothing.
  win.webContents.on('did-start-loading', () => {
    if (owned.has(win)) owned.set(win, new Set())
  })

  win.once('ready-to-show', () => {
    win.show()
    // Sequential so the renderer builds the tabs in the order given.
    void files.reduce<Promise<void>>(
      (chain, path) => chain.then(() => deliverFile(path, win)),
      Promise.resolve(),
    )
  })

  // If `ready-to-show` never arrives, show the window anyway. A blank frame with
  // an explanation beats an invisible failure the user can only call "frozen".
  const showFallback = setTimeout(() => {
    if (!win.isDestroyed() && !win.isVisible()) {
      console.error('[tiro] renderer never became ready — showing the window anyway')
      win.show()
    }
  }, 10_000)
  win.once('show', () => clearTimeout(showFallback))
  win.on('closed', () => {
    clearTimeout(showFallback)
    owned.delete(win)
    if (lastFocused === win) lastFocused = null
    for (const [path, target] of handOffs) if (target === win) handOffs.delete(path)
  })

  if (isDebug) {
    // A preload that throws leaves window.tiro undefined, and the renderer dies
    // on its first line. This is the event that says so.
    win.webContents.on('preload-error', (_event, path, error) => {
      console.error(`[preload-error] ${path}: ${error.message}`)
      if (error.stack) console.error(error.stack)
    })
    win.webContents.on('console-message', (details) => {
      if (details.level === 'error' || details.level === 'warning') {
        const where = details.sourceId ? ` (${details.sourceId}:${details.lineNumber})` : ''
        console.log(`[renderer:${details.level}] ${details.message}${where}`)
      }
    })
    win.webContents.on('render-process-gone', (_event, details) => {
      console.error('[renderer gone]', details.reason, details.exitCode)
    })
    win.webContents.on('unresponsive', () => {
      console.error('[renderer unresponsive]')
    })
  }

  // External links open in the browser, never in the app window.
  win.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url)
    return { action: 'deny' }
  })

  win.webContents.on('did-fail-load', (_event, code, desc, url) => {
    console.error('[did-fail-load]', code, desc, url)
    win.show()
    dialog.showErrorBox(
      'Tiro could not start',
      `The interface failed to load (${desc}).\n\n${url}\n\n` +
        'If Tiro was just rebuilt or reinstalled while it was running, quit it ' +
        'completely — Tiro → Quit, not just closing the window — and open it again.',
    )
  })

  const devUrl = process.env.ELECTRON_RENDERER_URL
  if (isDev && devUrl) {
    void win.loadURL(devUrl)
  } else {
    void win.loadURL('app://tiro/index.html')
  }
  return win
}

function fail(error: unknown): Failure {
  return { ok: false, ...describeError(error) }
}

function registerIpc(): void {
  ipcMain.handle('tiro:open-pdf', () => openViaDialog())
  ipcMain.handle('tiro:pick-pdfs', () => pickViaDialog())

  /**
   * A window asks to open a document. Granted unless another window holds it,
   * in which case that window comes forward with its tab instead.
   */
  ipcMain.handle('tiro:claim-doc', (event, path: string) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win || !owned.has(win)) return false
    const owner = ownerOf(path)
    if (owner && owner !== win) {
      void deliverFile(path, owner)
      return false
    }
    owned.get(win)?.add(path)
    return true
  })

  ipcMain.on('tiro:release-doc', (event, path: string) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    if (win) owned.get(win)?.delete(path)
    // The window it was dragged onto opens it now that it is free.
    const target = handOffs.get(path)
    if (target) {
      handOffs.delete(path)
      if (!target.isDestroyed()) void deliverFile(path, target)
    }
  })

  /** A tab dropped outside every window: it becomes a window of its own. */
  ipcMain.on('tiro:tab-to-window', (event, path: string, at?: { x: number; y: number }) => {
    const source = BrowserWindow.fromWebContents(event.sender)
    if (source) owned.get(source)?.delete(path)
    const [width, height] = source?.getSize() ?? []
    createWindow({ files: [path], at, size: width ? { width, height } : undefined })
  })

  /** A tab dropped on this window from another: its owner lets go, then it opens here. */
  ipcMain.on('tiro:take-tab', (event, path: string) => {
    const target = BrowserWindow.fromWebContents(event.sender)
    const owner = ownerOf(path)
    if (!target || owner === target) return
    if (!owner) {
      void deliverFile(path, target)
      return
    }
    handOffs.set(path, target)
    owner.webContents.send('tiro:give-up-tab', path)
  })
  ipcMain.handle('tiro:read-pdf', (_event, path: string) => readPdf(path))

  ipcMain.handle('tiro:register-doc', (_event, payload: DocPayload) => {
    try {
      const doc = putDoc(payload)
      const state = providerState()
      reportDocument({
        title: doc.title,
        pages: doc.pages.length,
        chars: doc.text.length,
        provider: state.provider,
        model: state.model,
      })
      return { ok: true as const }
    } catch (error) {
      return fail(error)
    }
  })

  ipcMain.handle('tiro:concepts', async (_event, docId: string) => {
    try {
      return { ok: true as const, concepts: await extractConcepts(docId) }
    } catch (error) {
      return fail(error)
    }
  })

  ipcMain.handle(
    'tiro:ask',
    async (event: IpcMainInvokeEvent, streamId: string, request: AskRequest) => {
      const channel = `tiro:ask:${streamId}`
      const emit = (askEvent: AskEvent) => {
        if (!event.sender.isDestroyed()) event.sender.send(channel, askEvent)
      }
      try {
        await ask(streamId, request, emit)
      } catch (error) {
        emit({ type: 'error', ...describeError(error) })
      }
    },
  )

  ipcMain.on('tiro:cancel-ask', (_event, streamId: string) => cancelAsk(streamId))

  ipcMain.on('tiro:open-external', (_event, url: string) => {
    // Only ever a link the PDF itself carries, and only over the web.
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url)
  })

  ipcMain.handle('tiro:pick-repo', async () => {
    const result = await dialog.showOpenDialog({
      title: 'Choose the repository for this paper',
      properties: ['openDirectory'],
      buttonLabel: 'Link repository',
    })
    const path = result.filePaths[0]
    if (result.canceled || !path) return null
    try {
      return await linkRepo(path)
    } catch {
      // The renderer links explicitly next, which reports the real reason.
      return { path, name: path.split('/').pop() ?? path, fileCount: 0 }
    }
  })

  ipcMain.handle('tiro:link-repo', async (_event, path: string) => {
    try {
      return { ok: true as const, repo: await linkRepo(path) }
    } catch (error) {
      return fail(error)
    }
  })

  ipcMain.handle(
    'tiro:match-code',
    async (_event, docId: string, repoPath: string, concepts: Concept[]) => {
      try {
        return { ok: true as const, matches: await matchCode(docId, repoPath, concepts) }
      } catch (error) {
        return fail(error)
      }
    },
  )

  ipcMain.handle('tiro:read-code', async (_event, repoPath: string, filePath: string) => {
    try {
      return { ok: true as const, file: await readCode(repoPath, filePath) }
    } catch (error) {
      return fail(error)
    }
  })

  ipcMain.handle('tiro:indexed-scope', (_event, scopeId: string) => indexedScope(scopeId))

  /** Indexes the open document's own text, page numbers included. */
  ipcMain.handle('tiro:index-document', async (event, docId: string) => {
    const doc = getDoc(docId)
    if (!doc) return fail(new MissingDocError())

    const passages = chunkDocument(doc.pages).map((chunk) => ({
      id: `${docId}#p${chunk.page}#${chunk.ordinal}`,
      page: chunk.page,
      text: chunk.text,
    }))

    const failure = await indexPassages(docId, doc.title, 'document', passages, (progress) => {
      if (!event.sender.isDestroyed()) {
        event.sender.send('tiro:index-progress', { scopeId: docId, ...progress })
      }
    })
    return failure ? { ok: false as const, message: failure } : { ok: true as const }
  })

  /** Indexes a linked repository, by declaration rather than by blind window. */
  ipcMain.handle('tiro:index-repo', async (event, repoPath: string) => {
    try {
      const repo = await repoFor(repoPath, true)
      const byPath = new Map<string, { name: string; line: number }[]>()
      for (const symbol of repo.symbols) {
        const list = byPath.get(symbol.path) ?? []
        list.push({ name: symbol.name, line: symbol.line })
        byPath.set(symbol.path, list)
      }
      const files = [...repo.files.values()].map((file) => ({
        path: file.path,
        lines: file.lines,
      }))

      const passages = chunkCode(files, byPath).map((chunk) => ({
        id: `${repoPath}#${chunk.path}#${chunk.startLine}`,
        path: chunk.path,
        start_line: chunk.startLine,
        end_line: chunk.endLine,
        symbol: chunk.symbol ?? '',
        text: chunk.text,
      }))

      const failure = await indexPassages(repoPath, repo.name, 'code', passages, (progress) => {
        if (!event.sender.isDestroyed()) {
          event.sender.send('tiro:index-progress', { scopeId: repoPath, ...progress })
        }
      })
      return failure ? { ok: false as const, message: failure } : { ok: true as const }
    } catch (error) {
      return fail(error)
    }
  })

  ipcMain.handle('tiro:provider-state', () => providerState())

  ipcMain.handle('tiro:set-provider', (_event, provider: ProviderId, model: string) => {
    setProvider(provider, model)
    return providerState()
  })

  ipcMain.handle('tiro:set-ollama-host', (_event, host: string) => {
    setOllamaHost(host)
    return providerState()
  })

  ipcMain.handle('tiro:list-models', async (_event, provider: ProviderId) => {
    try {
      return { ok: true as const, models: await listModels(provider) }
    } catch (error) {
      return fail(error)
    }
  })

  ipcMain.handle('tiro:set-key', (_event, provider: ProviderId, key: string) => {
    try {
      setApiKey(provider, key)
      return { ok: true as const }
    } catch (error) {
      return fail(error)
    }
  })

  ipcMain.handle('tiro:clear-key', (_event, provider: ProviderId) => {
    clearApiKey(provider)
    return providerState()
  })
}

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', (_event, argv) => {
    // On macOS the app outlives its last window, so a relaunch often arrives
    // with nothing to focus. Without this, opening Tiro again does nothing at all.
    const files = pdfsFromArgv(argv)
    const win = frontWindow()
    if (!win) {
      createWindow({ files })
      return
    }
    bringForward(win)
    for (const path of files) void deliverFile(path)
  })

  // Fires before `ready` when the app is launched by double-clicking a PDF.
  app.on('open-file', (event, path) => {
    event.preventDefault()
    void deliverFile(path)
  })

  void app.whenReady().then(() => {
    configureUsageLog(
      isDev || process.env.TIRO_USAGE_LOG === '1' || process.env.TIRO_CACHE_LOG === '1',
    )
    reportProvider(providerState())
    serveRenderer()
    registerIpc()
    buildMenu()

    const files = [...pdfsFromArgv(process.argv), ...queuedFiles]
    queuedFiles = []
    createWindow({ files })

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow()
    })
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })

  app.on('before-quit', () => {
    const { requests, cost, unpriced } = sessionTotals()
    if (requests === 0) return
    const unpricedNote = unpriced > 0 ? ` (${unpriced} not priced)` : ''
    console.log(
      `[tiro] session total — ${requests} request${requests === 1 ? '' : 's'}, ` +
        `$${cost.toFixed(4)}${unpricedNote}`,
    )
  })
}
