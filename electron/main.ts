import { app, BrowserWindow, clipboard, dialog, ipcMain, shell } from 'electron'
import { autoUpdater } from 'electron-updater'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { get as httpsGet } from 'node:https'
import path from 'node:path'
import { AuthStore } from './services/auth-store.js'
import { resolveFfmpegLocation } from './services/binaries.js'
import { DownloadManager } from './services/download-manager.js'
import { HistoryStore } from './services/history-store.js'
import { SettingsStore } from './services/settings-store.js'
import { reportError, sendBugReport, sendInstallTelemetry, sendUpdateSuccess } from './services/telemetry.js'
import { YtDlpService } from './services/yt-dlp-service.js'
import { VideoInfoService } from './services/video-info-service.js'
import type {
  DiagnosticsCheck,
  DiagnosticsReport,
  DownloadTask,
  StartDownloadInput,
  SystemNotification,
  UpdateStatus,
} from './types.js'

app.setPath('sessionData', path.join(app.getPath('userData'), 'session-data'))

let mainWindow: InstanceType<typeof BrowserWindow> | null = null

const settingsStore = new SettingsStore()
const authStore = new AuthStore()
const historyStore = new HistoryStore()
const ytDlpService = new YtDlpService(
  () => authStore.materializeCookies(),
  () => authStore.hasCookiesFile(),
)
const videoInfoService = new VideoInfoService(
  () => authStore.materializeCookies(),
  () => authStore.hasCookiesFile(),
)
const notifications: SystemNotification[] = []
const taskStatusSnapshot = new Map<string, DownloadTask['status']>()

let autoUpdateRunning = false

const downloadManager = new DownloadManager(
  settingsStore,
  ytDlpService,
  historyStore,
  (tasks: DownloadTask[]) => {
    detectTaskTransitions(tasks)

    if (!mainWindow || mainWindow.isDestroyed()) {
      return
    }

    mainWindow.webContents.send('downloads:changed', tasks)
  },
)

function toErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message
  }

  return String(error)
}

// Report an error to Telegram (respects the telemetry toggle, includes identity).
function maybeReportError(context: string, message: string): void {
  const settings = settingsStore.get()
  if (!settings.telemetryEnabled) {
    return
  }

  reportError({
    context,
    message,
    userName: settings.userName,
    appVersion: app.getVersion(),
  })
}

function sendUpdateStatus(status: UpdateStatus): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('update:status', status)
  }
}

process.on('uncaughtException', (error) => {
  maybeReportError('main-uncaught', toErrorMessage(error))
})

process.on('unhandledRejection', (reason) => {
  maybeReportError('main-rejection', toErrorMessage(reason))
})

function pushNotification(
  notification: Omit<SystemNotification, 'id' | 'timestamp'>,
): SystemNotification {
  const entry: SystemNotification = {
    id: randomUUID(),
    timestamp: Date.now(),
    ...notification,
  }

  notifications.unshift(entry)
  notifications.splice(80)

  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('notifications:changed', notifications)
  }

  return entry
}

function publishOutputDirWarning(): void {
  const warning = settingsStore.takeOutputDirWarning()
  if (warning) {
    pushNotification({ level: 'warning', source: 'system', message: warning })
  }
}

function detectTaskTransitions(tasks: DownloadTask[]): void {
  for (const task of tasks) {
    const previous = taskStatusSnapshot.get(task.id)
    if (previous === task.status) {
      continue
    }

    taskStatusSnapshot.set(task.id, task.status)

    if (task.status === 'completed') {
      const title = task.request.title?.trim() || task.platform.toUpperCase()
      pushNotification({
        level: 'success',
        source: 'download',
        message: task.reused
          ? `Đã dùng lại bản đã tải (không tải lại): ${title}`
          : `Download xong: ${title}`,
      })
      continue
    }

    if (task.status === 'failed') {
      const title = task.request.title?.trim() || task.platform.toUpperCase()
      pushNotification({
        level: 'error',
        source: 'download',
        message: `Download loi: ${title}`,
      })
      continue
    }

    if (task.status === 'cancelled' && previous) {
      const title = task.request.title?.trim() || task.platform.toUpperCase()
      pushNotification({
        level: 'warning',
        source: 'download',
        message: `Da huy: ${title}`,
      })
    }
  }

  const currentIds = new Set(tasks.map((task) => task.id))
  for (const id of taskStatusSnapshot.keys()) {
    if (!currentIds.has(id)) {
      taskStatusSnapshot.delete(id)
    }
  }
}

function shouldRunAutoUpdate(lastSuccessfulUpdateAt: number | null): boolean {
  if (lastSuccessfulUpdateAt === null) {
    return true
  }

  const oneDayMs = 24 * 60 * 60 * 1000
  return Date.now() - lastSuccessfulUpdateAt >= oneDayMs
}

async function runScheduledAutoUpdate(force = false): Promise<void> {
  if (autoUpdateRunning) {
    return
  }

  const settings = settingsStore.get()
  if (!force && !shouldRunAutoUpdate(settings.lastYtDlpAutoUpdateAt)) {
    return
  }

  autoUpdateRunning = true

  try {
    const result = await ytDlpService.updateBinary()

    if (result.ok) {
      const updated = settingsStore.update({
        lastYtDlpAutoUpdateAt: Date.now(),
      })
      mainWindow?.webContents.send('settings:changed', updated)

      pushNotification({
        level: 'info',
        source: 'yt-dlp',
        message: `Auto update yt-dlp thanh cong (${result.version ?? 'unknown'})`,
      })
      return
    }

    pushNotification({
      level: 'warning',
      source: 'yt-dlp',
      message: `Auto update yt-dlp that bai: ${result.message}`,
    })
  } catch (error) {
    pushNotification({
      level: 'error',
      source: 'yt-dlp',
      message: `Auto update yt-dlp loi: ${toErrorMessage(error)}`,
    })
  } finally {
    autoUpdateRunning = false
  }
}

function checkFfmpegAvailability(): DiagnosticsCheck {
  const ffmpegLocation = resolveFfmpegLocation()
  const bundled = ffmpegLocation ? path.join(ffmpegLocation, 'ffmpeg.exe') : null
  const executable = bundled ?? 'ffmpeg'
  try {
    const result = spawnSync(executable, ['-version'], {
      windowsHide: true,
      timeout: 5000,
      encoding: 'utf8',
    })

    if (result.status === 0) {
      return {
        ok: true,
        message: bundled ? 'ffmpeg di kem ung dung' : 'ffmpeg co san trong PATH',
      }
    }

    const stderr = result.stderr.trim()
    return {
      ok: false,
      message: stderr || 'Khong tim thay ffmpeg.',
    }
  } catch (error) {
    return {
      ok: false,
      message: `Khong the kiem tra ffmpeg: ${toErrorMessage(error)}`,
    }
  }
}

function checkNodeRuntime(): DiagnosticsCheck {
  const nodePath = ytDlpService.getNodeRuntimePath()
  if (!nodePath) {
    return {
      ok: false,
      message: 'Khong tim thay Node.js (can cho YouTube).',
    }
  }

  return {
    ok: true,
    message: `Node.js san sang (${nodePath})`,
  }
}

async function checkNetworkConnectivity(): Promise<DiagnosticsCheck> {
  return new Promise((resolve) => {
    const request = httpsGet('https://www.google.com/generate_204', (response) => {
      const statusCode = response.statusCode ?? 0
      response.resume()

      if (statusCode >= 200 && statusCode < 400) {
        resolve({ ok: true, message: `Mang on (HTTP ${statusCode})` })
        return
      }

      resolve({ ok: false, message: `Network test tra ve HTTP ${statusCode}` })
    })

    request.setTimeout(6000, () => {
      request.destroy(new Error('timeout'))
    })

    request.on('error', (error) => {
      resolve({ ok: false, message: `Network test loi: ${toErrorMessage(error)}` })
    })
  })
}

async function runDiagnostics(): Promise<DiagnosticsReport> {
  const ytProbe = await ytDlpService.probe()
  const ffmpeg = checkFfmpegAvailability()
  const node = checkNodeRuntime()
  const network = await checkNetworkConnectivity()

  const report: DiagnosticsReport = {
    generatedAt: Date.now(),
    ytDlp: {
      ok: ytProbe.available,
      message: ytProbe.available
        ? `yt-dlp san sang (${ytProbe.version ?? 'unknown'})`
        : ytProbe.error || 'yt-dlp chua san sang.',
      version: ytProbe.version,
    },
    ffmpeg,
    node,
    network,
  }

  if ([report.ytDlp.ok, report.ffmpeg.ok, report.node.ok, report.network.ok].every(Boolean)) {
    pushNotification({
      level: 'success',
      source: 'diagnostics',
      message: 'Diagnostics: moi kiem tra deu OK.',
    })
  } else {
    pushNotification({
      level: 'warning',
      source: 'diagnostics',
      message: 'Diagnostics phat hien van de, mo tab Diagnostics de xem chi tiet.',
    })
  }

  return report
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1140,
    height: 640,
    minWidth: 760,
    minHeight: 560,
    title: 'FLASH MEDIA',
    icon: path.join(__dirname, '..', 'dist', 'icon.ico'),
    autoHideMenuBar: true,
    backgroundColor: '#0f0f1e',
    titleBarStyle: 'hidden',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })

  mainWindow.on('closed', () => {
    mainWindow = null
  })

  mainWindow.on('maximize', () => {
    mainWindow?.webContents.send('window:maximized-changed', true)
  })
  mainWindow.on('unmaximize', () => {
    mainWindow?.webContents.send('window:maximized-changed', false)
  })

  mainWindow.webContents.on('did-finish-load', async () => {
    const hasBridge = await mainWindow?.webContents.executeJavaScript(
      'typeof window.electronAPI !== "undefined"',
      true,
    )
    console.log(`[FLASH MEDIA] preload bridge available: ${String(hasBridge)}`)
  })

  mainWindow.webContents.on(
    'did-fail-load',
    (_event: Electron.Event, code: number, description: string, url: string) => {
    console.error(`[FLASH MEDIA] load failed: ${code} ${description} ${url}`)
    },
  )

  mainWindow.webContents.setWindowOpenHandler(({ url }: { url: string }) => {
    if (/^https?:\/\//i.test(url)) {
      shell.openExternal(url)
    }
    return { action: 'deny' }
  })

  // The app is a single page: refuse top-level navigation away from it (e.g. a
  // link or file dropped onto the window), which would hand that page the bridge.
  mainWindow.webContents.on('will-navigate', (event: Electron.Event, url: string) => {
    if (url !== mainWindow?.webContents.getURL()) {
      event.preventDefault()
    }
  })

  const devServerUrl = process.env.VITE_DEV_SERVER_URL
  if (devServerUrl) {
    mainWindow.loadURL(devServerUrl).catch(() => {
      mainWindow?.loadFile(path.join(process.cwd(), 'dist', 'index.html'))
    })
    // DevTools disabled for clean dev interface
    // Uncomment line below to enable: mainWindow.webContents.openDevTools({ mode: 'detach' })
    mainWindow.show()
    return
  }

  mainWindow.loadFile(path.join(__dirname, '..', 'dist', 'index.html'))
  mainWindow.show()
}

function registerIpcHandlers(): void {
  ipcMain.handle('settings:get', async () => settingsStore.get())

  ipcMain.handle('settings:update', async (_event, payload) => {
    const updated = settingsStore.update(payload)
    publishOutputDirWarning()
    mainWindow?.webContents.send('settings:changed', updated)
    return updated
  })

  ipcMain.handle('downloads:start', async (_event, input: StartDownloadInput) => {
    return downloadManager.enqueueMany(input.downloads)
  })

  ipcMain.handle('downloads:list', async () => downloadManager.getQueue())

  ipcMain.handle('downloads:control-state', async () => downloadManager.getControlState())

  ipcMain.handle('downloads:pause', async () => {
    const state = downloadManager.pause()
    mainWindow?.webContents.send('downloads:control-state-changed', state)
    return state
  })

  ipcMain.handle('downloads:resume', async () => {
    const state = downloadManager.resume()
    mainWindow?.webContents.send('downloads:control-state-changed', state)
    return state
  })

  ipcMain.handle('downloads:reorder', async (_event, sourceId: string, targetId: string) => {
    return downloadManager.reorder(sourceId, targetId)
  })

  ipcMain.handle('downloads:cancel', async (_event, id: string) => {
    return downloadManager.cancel(id)
  })

  ipcMain.handle('downloads:retry', async (_event, id: string) => {
    return downloadManager.retry(id)
  })

  ipcMain.handle('downloads:clear-completed', async () => {
    return downloadManager.clearCompleted()
  })

  ipcMain.handle('downloads:open-folder', async (_event, id: string) => {
    const task = downloadManager.getQueue().find((item) => item.id === id)
    if (!task) {
      return false
    }

    if (task.outputFile && existsSync(task.outputFile)) {
      shell.showItemInFolder(task.outputFile)
      return true
    }

    const outputDir = task.request.outputDir?.trim() || settingsStore.get().outputDir
    if (!existsSync(outputDir)) {
      return false
    }

    const openError = await shell.openPath(outputDir)
    return !openError
  })

  ipcMain.handle('settings:pick-output-dir', async () => {
    const picked = await dialog.showOpenDialog({
      title: 'Choose output folder',
      properties: ['openDirectory', 'createDirectory'],
      defaultPath: settingsStore.get().outputDir,
    })
    if (picked.canceled || picked.filePaths.length === 0) {
      return null
    }

    const updated = settingsStore.update({
      outputDir: picked.filePaths[0],
    })
    publishOutputDirWarning()
    return updated
  })

  ipcMain.handle('yt-dlp:probe', async () => ytDlpService.probe())

  ipcMain.handle('yt-dlp:update', async () => {
    const result = await ytDlpService.updateBinary()
    if (result.ok) {
      pushNotification({
        level: 'info',
        source: 'yt-dlp',
        message: `Cap nhat yt-dlp thanh cong (${result.version ?? 'unknown'})`,
      })
    } else {
      pushNotification({
        level: 'error',
        source: 'yt-dlp',
        message: `Cap nhat yt-dlp that bai: ${result.message}`,
      })
    }

    return result
  })

  ipcMain.handle('diagnostics:run', async () => runDiagnostics())

  ipcMain.handle('notifications:list', async () => {
    // The renderer treats its first list as already seen and only toasts later
    // changes, so the startup output-folder warning is published right after it.
    setImmediate(publishOutputDirWarning)
    return notifications
  })

  ipcMain.handle('notifications:clear', async () => {
    notifications.length = 0
    mainWindow?.webContents.send('notifications:changed', notifications)
    return notifications
  })

  ipcMain.handle('clipboard:read', () => clipboard.readText())

  ipcMain.handle('network:ping', async () => {
    const endpoints = [
      'https://www.google.com/generate_204',
      'https://cp.cloudflare.com/generate_204',
      'https://www.youtube.com/generate_204',
    ]

    const pingEndpoint = (url: string) => new Promise<{ ok: boolean; latencyMs: number }>((resolve) => {
      const start = Date.now()
      const request = httpsGet(url, (response) => {
        const statusCode = response.statusCode ?? 0
        response.resume()
        const ok = statusCode >= 200 && statusCode < 400
        resolve({ ok, latencyMs: ok ? Date.now() - start : -1 })
      })
      request.setTimeout(3000, () => request.destroy(new Error('timeout')))
      request.on('error', () => resolve({ ok: false, latencyMs: -1 }))
    })

    for (const endpoint of endpoints) {
      const result = await pingEndpoint(endpoint)
      if (result.ok) return result
    }
    return { ok: false, latencyMs: -1 }
  })

  ipcMain.handle('report:error', async (_event, context: string, message: string) => {
    maybeReportError(`renderer-${context}`, message)
  })

  ipcMain.handle('report:bug', async (_event, name: string, email: string, message: string) => {
    const persisted = settingsStore.update({ userName: name, userEmail: email })
    sendBugReport({ name, email, message, appVersion: app.getVersion() })
    mainWindow?.webContents.send('settings:changed', persisted)
    return true
  })

  ipcMain.handle('update:install', async () => {
    // Running bundled yt-dlp/ffmpeg would block the installer from replacing them.
    downloadManager.pause()
    autoUpdater.quitAndInstall()
  })

  ipcMain.handle('update:retry', async () => {
    try {
      await autoUpdater.checkForUpdates()
    } catch {
      // Errors surface via the autoUpdater 'error' event.
    }
  })

  ipcMain.handle('update:open-releases', async () => {
    await shell.openExternal('https://github.com/lavie142857/goda-yt/releases/latest')
  })

  ipcMain.handle('auth:status', async () => authStore.hasCookiesFile())

  ipcMain.handle('auth:open-login', async () => {
    const result = await authStore.loginViaBrowser()

    if (result.ok) {
      const updated = settingsStore.update({ authMode: 'auto', cookiesBrowser: 'none' })
      mainWindow?.webContents.send('settings:changed', updated)
      pushNotification({
        level: 'success',
        source: 'system',
        message: 'Đã đăng nhập tài khoản, cookies đã được lưu.',
      })
    } else {
      const reason =
        result.error === 'no-browser'
          ? 'Không tìm thấy Chrome hoặc Edge trên máy.'
          : result.error === 'no-cookies'
            ? 'Chưa lấy được cookies. Hãy đăng nhập rồi đóng cửa sổ trình duyệt.'
            : 'Không mở được trình duyệt để đăng nhập.'
      pushNotification({ level: 'warning', source: 'system', message: reason })
    }

    return authStore.hasCookiesFile()
  })

  ipcMain.handle('auth:import-cookies', async () => {
    const picked = await dialog.showOpenDialog({
      title: 'Chọn file cookies.txt',
      properties: ['openFile'],
      filters: [{ name: 'cookies.txt', extensions: ['txt'] }],
    })

    if (picked.canceled || picked.filePaths.length === 0) {
      return authStore.hasCookiesFile()
    }

    const imported = authStore.importCookiesFile(picked.filePaths[0])
    if (imported) {
      const updated = settingsStore.update({ authMode: 'auto', cookiesBrowser: 'none' })
      mainWindow?.webContents.send('settings:changed', updated)
      pushNotification({
        level: 'success',
        source: 'system',
        message: 'Đã nhập cookies đăng nhập.',
      })
    } else {
      pushNotification({
        level: 'warning',
        source: 'system',
        message: 'File cookies không có phiên đăng nhập còn hạn cho nền tảng được hỗ trợ.',
      })
    }
    return authStore.hasCookiesFile()
  })

  ipcMain.handle('auth:logout', async () => {
    authStore.logout()
    const updated = settingsStore.update({ authMode: 'public', cookiesBrowser: 'none' })
    mainWindow?.webContents.send('settings:changed', updated)
    return false
  })

  ipcMain.handle('video:probe-info', async (_event, url: string) => {
    const settings = settingsStore.get()
    return videoInfoService.probeVideoInfo(url, settings.authMode, settings.cookiesBrowser)
  })

  ipcMain.handle('video:probe-stream', async (_event, urls: string[]) => {
    const settings = settingsStore.get()
    await videoInfoService.probeStream(urls, settings.authMode, settings.cookiesBrowser, (metadata) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('video:probe-result', metadata)
      }
    })
  })

  ipcMain.handle('window:minimize', () => {
    mainWindow?.minimize()
  })

  ipcMain.handle('window:maximize-toggle', () => {
    if (!mainWindow) return false
    if (mainWindow.isMaximized()) {
      mainWindow.unmaximize()
      return false
    }
    mainWindow.maximize()
    return true
  })

  ipcMain.handle('window:close', () => {
    mainWindow?.close()
  })

  ipcMain.handle('window:is-maximized', () => {
    return mainWindow?.isMaximized() ?? false
  })
}

function setupAppAutoUpdate(): void {
  if (!app.isPackaged) {
    return
  }

  autoUpdater.autoDownload = true
  autoUpdater.autoInstallOnAppQuit = true

  // Only block the app once an update is actually found. A failed update *check*
  // (offline, GitHub unreachable, no release yet) must NOT lock out a working app.
  let updateActive = false
  let retryCount = 0
  const MAX_RETRIES = 5

  const scheduleRetry = () => {
    if (retryCount >= MAX_RETRIES) {
      return
    }
    retryCount += 1
    // 30s, 60s, 2m, 4m, capped at 5m.
    const delay = Math.min(300_000, 30_000 * 2 ** (retryCount - 1))
    setTimeout(() => {
      autoUpdater.checkForUpdates().catch(() => undefined)
    }, delay)
  }

  autoUpdater.on('update-available', (info) => {
    updateActive = true
    retryCount = 0
    sendUpdateStatus({ state: 'downloading', version: info.version, percent: 0 })
  })

  autoUpdater.on('download-progress', (progress) => {
    sendUpdateStatus({ state: 'downloading', percent: Math.round(progress.percent) })
  })

  autoUpdater.on('update-downloaded', (info) => {
    retryCount = 0
    sendUpdateStatus({ state: 'ready', version: info.version })
  })

  autoUpdater.on('error', (error) => {
    console.error('[FLASH MEDIA] auto-update error:', toErrorMessage(error))
    // Show the (non-blocking) error banner only if a real update was underway,
    // then auto-retry in the background so a transient failure self-heals.
    if (updateActive) {
      sendUpdateStatus({ state: 'error' })
    }
    scheduleRetry()
  })

  autoUpdater.checkForUpdates().catch((error) => {
    console.error('[FLASH MEDIA] update check failed:', toErrorMessage(error))
  })
}

// Allow only one running instance of the *packaged* app — a second launch
// focuses the existing window. Skipped in dev so a dev build can run alongside an
// installed copy and rapid restarts don't collide on the lock.
const isSecondInstance = app.isPackaged && !app.requestSingleInstanceLock()
if (isSecondInstance) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) {
        mainWindow.restore()
      }
      mainWindow.focus()
    }
  })

  app.whenReady().then(() => {
    if (process.platform === 'win32') {
      app.setAppUserModelId('com.flashmedia.app')
    }
    authStore.removeStaleCookieFiles()
    registerIpcHandlers()
    createWindow()
    const currentVersion = app.getVersion()
    const startupSettings = settingsStore.get()
    const appWasUpdated = Boolean(
      startupSettings.lastVersion
      && startupSettings.lastVersion !== currentVersion,
    )
    void runScheduledAutoUpdate(appWasUpdated)
    setupAppAutoUpdate()

    // Guarded internally by a persistent registry marker (written only on a
    // successful send), so calling every launch safely retries if it failed.
    sendInstallTelemetry(settingsStore.get())

    // Detect a completed update: the stored version differs from the running one
    // (and it isn't a first install, where lastVersion is still empty).
    if (
      startupSettings.telemetryEnabled
      && startupSettings.lastVersion
      && startupSettings.lastVersion !== currentVersion
    ) {
      sendUpdateSuccess({
        from: startupSettings.lastVersion,
        to: currentVersion,
        userName: startupSettings.userName,
      })
    }
    if (startupSettings.lastVersion !== currentVersion) {
      settingsStore.update({ lastVersion: currentVersion })
    }

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        createWindow()
      }
    })
  })
}

// Spawned yt-dlp/ffmpeg children outlive the app on Windows; stop them on quit.
app.on('before-quit', () => {
  downloadManager.pause()
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})
