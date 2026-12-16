import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, Notification, powerMonitor, screen, shell, Tray } from 'electron'
import { existsSync } from 'node:fs'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { productName, version } from '../../package.json'
import { createPaths, ensureDirs } from './engine/runtime'
import { Store } from './engine/store'
import { automationBlockReason, eligibleVolume, type AutomationMode } from './engine/automation'
import { DefragRunner, ACTION_LABELS, engineInfo } from './engine/defrag'
import { diskHealth, listVolumes } from './engine/volumes'
import { detectLibraries, scanLargeFiles } from './engine/libraries'
import { isElevated, run, runPowerShell, systemExecutable } from './engine/shell'
import {
  DEFAULT_SETTINGS,
  type ActionCenterIssue,
  type AppStatus,
  type DefragAction,
  type DefragCommand,
  type DefragJob,
  type DefragRequest,
  type DeepPartial,
  type DiskHealth,
  type LogEntry,
  type OptimizeHistoryEntry,
  type Settings,
  type VolumeInfo
} from '../shared/types'

app.setName(productName)
// Keep the existing Windows profile shared by installed and portable builds.
if (process.platform === 'win32' && !app.commandLine.hasSwitch('user-data-dir')) {
  app.setPath('userData', path.join(app.getPath('appData'), 'Ultra Harddisk Defrag'))
}

const isDev = !app.isPackaged

let mainWindow: BrowserWindow | null = null
let tray: Tray | null = null
let store: Store
let runner: DefragRunner
let env = { host: '', os: '', elevated: false }
let engineAvailable = false
let engineText = ''
let volumes: VolumeInfo[] = []
let health: DiskHealth | null = null
let lastJob: DefragJob | null = null
let quitting = false
let schedulerTimer: NodeJS.Timeout | null = null
let refreshTimer: NodeJS.Timeout | null = null
let schedulerRunning = false
let batchRunning = false
let batchCancelled = false
type PowerAction = NonNullable<AppStatus['pendingPowerAction']>['action']
let pendingPowerAction: { action: PowerAction; dueAt: number; timer: NodeJS.Timeout } | null = null
let volumesRefreshedAt = 0
let healthRefreshedAt = 0
let warnedDisks = new Set<string>()
let volumeRefresh: Promise<void> | null = null
let healthRefresh: Promise<void> | null = null
let largeFileScan: AbortController | null = null
const APP_ID = 'work.selman.ultra-harddisk-defrag'

function broadcast(channel: string, payload: unknown): void {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload)
}

/** build/ is not packed into the asar, so the packaged build reads the copied resource. */
function nativeIcon(): Electron.NativeImage {
  const candidates = app.isPackaged
    ? [path.join(process.resourcesPath, 'icon.png'), path.join(app.getAppPath(), 'build', 'icon.png')]
    : [path.join(app.getAppPath(), 'build', 'icon.png')]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return nativeImage.createFromPath(candidate)
  }
  return nativeImage.createEmpty()
}

function notify(title: string, body: string): void {
  if (!Notification.isSupported()) return
  new Notification({ title, body }).show()
}

async function detectEnv(): Promise<void> {
  const { hostname, type, release, arch } = await import('node:os').then((os) => ({
    hostname: os.hostname(),
    type: os.type(),
    release: os.release(),
    arch: os.arch()
  }))
  const elevated = await isElevated()
  env = { host: hostname, os: `${type} ${release} ${arch}`.trim(), elevated }
}

async function refreshVolumes(force = false): Promise<void> {
  if (volumeRefresh) return volumeRefresh
  if (!force && Date.now() - volumesRefreshedAt < 15_000 && volumes.length) return
  volumeRefresh = loadVolumes().finally(() => { volumeRefresh = null })
  return volumeRefresh
}

async function loadVolumes(): Promise<void> {
  const fresh = await listVolumes()
  const memory = store.volumeState()
  for (const volume of fresh) {
    if (!volume.letter) continue
    const record = memory[volume.id]
    const legacy = memory[volume.letter]
    volume.lastOptimizedAt = record?.lastOptimizedAt ?? legacy?.lastOptimizedAt ?? null
    volume.lastAction = record?.lastAction ?? legacy?.lastAction ?? null
    volume.fragmentation = record?.fragmentation ?? null
    if (volume.fileSystem.toUpperCase() === 'NTFS' && volume.mediaType === 'SSD') volume.trimSupported = health?.trimEnabled ?? null
  }
  const topology = (items: VolumeInfo[]): string =>
    JSON.stringify(items.map((volume) => [volume.id, volume.letter, volume.physicalDeviceId]))
  if (topology(volumes) !== topology(fresh)) healthRefreshedAt = 0
  volumes = fresh
  volumesRefreshedAt = Date.now()
}

async function refreshHealth(force = false): Promise<void> {
  if (healthRefresh) return healthRefresh
  if (!force && health && Date.now() - healthRefreshedAt < 5 * 60_000) return
  healthRefresh = loadHealth().finally(() => { healthRefresh = null })
  return healthRefresh
}

async function loadHealth(): Promise<void> {
  const measuredVolumes = volumes
  health = await diskHealth(measuredVolumes, env.elevated)
  healthRefreshedAt = measuredVolumes === volumes ? Date.now() : 0
  for (const volume of volumes) {
    if (volume.fileSystem.toUpperCase() === 'NTFS' && volume.mediaType === 'SSD') volume.trimSupported = health.trimEnabled
  }
  const diskIssues = actionCenterIssues().filter((issue) => issue.id.startsWith('health-'))
  if (store.settings().notifications.healthWarning) {
    for (const issue of diskIssues) {
      if (!warnedDisks.has(issue.title)) notify(issue.title, issue.detail)
    }
    warnedDisks = new Set(diskIssues.map((issue) => issue.title))
  }
}

async function refreshStorage(force = false): Promise<void> {
  await refreshVolumes(force)
  await refreshHealth(force)
}

function refreshStorageInBackground(): void {
  if (quitting) return
  void refreshStorage().then(emitStatus).catch((err: unknown) =>
    store.addLog('health', 'error', 'Unable to refresh storage', String(err)))
}

function scheduledNextRun(): string | null {
  const schedule = store.settings().scheduled
  if (!schedule.enabled) return null
  const now = new Date()
  const next = new Date(now)
  next.setHours(schedule.hour, schedule.minute, 0, 0)
  if (schedule.cadence === 'daily') {
    if (next <= now) next.setDate(next.getDate() + 1)
  } else if (schedule.cadence === 'weekly') {
    const delta = (schedule.weekday - now.getDay() + 7) % 7
    next.setDate(now.getDate() + delta)
    if (next <= now) next.setDate(next.getDate() + 7)
  } else {
    next.setDate(schedule.dayOfMonth)
    if (next <= now) next.setMonth(next.getMonth() + 1, schedule.dayOfMonth)
  }
  return next.toISOString()
}

function actionCenterIssues(): ActionCenterIssue[] {
  const settings = store.settings()
  const issues: ActionCenterIssue[] = []

  if (!env.elevated) {
    issues.push({
      id: 'not-elevated',
      title: 'Analyze and optimize need Administrator',
      detail: 'Windows refuses all storage-optimizer operations without elevation (0x89000024). Relaunch elevated to use the real engine.',
      severity: 'high',
      fixId: 'elevate'
    })
  }
  if (!engineAvailable) {
    issues.push({
      id: 'engine-missing',
      title: 'The Windows storage optimizer is unavailable',
      detail: 'defrag.exe did not answer its usage request. Analysis and optimization cannot run.',
      severity: 'high',
      fixId: 'none'
    })
  }
  const analyzed = volumes.some((v) => v.fragmentation)
  if (env.elevated && !analyzed) {
    issues.push({
      id: 'never-analyzed',
      title: 'No volume has been analyzed yet',
      detail: 'Run Analyze on a volume to see its fragmentation level, then optimize if it is above the threshold.',
      severity: 'medium',
      fixId: 'analyze'
    })
  }
  for (const volume of volumes) {
    if (!volume.letter || volume.kind !== 'fixed') continue
    const percent = volume.fragmentation?.totalFragmentedSpacePercent ?? null
    if (percent !== null && percent >= settings.autoDefrag.thresholdPercent && volume.mediaType !== 'SSD') {
      issues.push({
        id: `fragmented-${volume.letter}`,
        title: `${volume.letter} is ${percent}% fragmented`,
        detail: `Threshold is ${settings.autoDefrag.thresholdPercent}%. A defrag pass should bring it down.`,
        severity: percent >= 20 ? 'high' : 'medium',
        fixId: `optimize:${volume.letter}`
      })
    }
    if (volume.mediaType === 'SSD' && (!volume.lastOptimizedAt || Date.now() - new Date(volume.lastOptimizedAt).getTime() > 30 * 86_400_000)) {
      issues.push({
        id: `ssd-trim-${volume.letter}`,
        title: `${volume.letter} (SSD) has not been retrimmed recently`,
        detail: 'SSDs should be trimmed, not defragmented. Trim & Intelligent Optimize releases free blocks and keeps write performance.',
        severity: 'low',
        fixId: `retrim:${volume.letter}`
      })
    }
  }
  if (!settings.autoDefrag.enabled && !settings.scheduled.enabled) {
    issues.push({
      id: 'no-automation',
      title: 'Nothing is scheduled',
      detail: 'Auto Defrag (idle) and Scheduled Defrag are both off, so the disks only get attention when you ask.',
      severity: 'low',
      fixId: 'enable-automation'
    })
  }
  for (const disk of health?.physicalDisks ?? []) {
    const unhealthy = /^(warning|unhealthy)$/i.test(disk.health.trim())
    const wornOut = disk.wear !== null && disk.wear >= 90
    if (unhealthy || wornOut) {
      issues.push({
        id: `health-${disk.deviceId}`,
        title: `${disk.name} reports ${unhealthy ? disk.health : `wear ${disk.wear}%`}`,
        detail: 'Back up important data and consider replacing the disk.',
        severity: 'high',
        fixId: 'none'
      })
    }
  }
  return issues
}

async function appStatus(): Promise<AppStatus> {
  const history = store.historyEntries()
  return {
    appVersion: version,
    host: env.host,
    os: env.os,
    elevated: env.elevated,
    defragEngine: engineAvailable ? (engineText.split(/\r?\n/).find((line) => /Defrag/i.test(line))?.trim() ?? 'defrag.exe') : 'unavailable',
    engineAvailable,
    volumes: store.settings().general.hideRemovable ? volumes.filter((volume) => volume.kind !== 'removable') : volumes,
    health,
    lastJob,
    lastOptimize: history.find((entry) => entry.action !== 'analyze' && entry.state === 'completed' && !entry.dryRun && entry.exitCode === 0) ?? null,
    onBattery: powerMonitor.isOnBatteryPower?.() ?? false,
    scheduledNext: scheduledNextRun(),
    pendingPowerAction: pendingPowerAction && { action: pendingPowerAction.action, dueAt: pendingPowerAction.dueAt },
    issues: actionCenterIssues(),
    stats: store.stats()
  }
}

async function emitStatus(): Promise<void> {
  broadcast('ultra:status', await appStatus())
}

function applyVolumeResult(job: DefragJob, volumeId: string | undefined): void {
  if (!volumeId) return
  const record = store.recordVolumeResult(volumeId, job, ACTION_LABELS[job.action])
  const volume = volumes.find((candidate) => candidate.id === volumeId)
  if (!record || !volume) return
  volume.fragmentation = record.fragmentation ?? null
  volume.lastOptimizedAt = record.lastOptimizedAt ?? volume.lastOptimizedAt
  volume.lastAction = record.lastAction ?? volume.lastAction
}

function findVolume(identifier: string): VolumeInfo | undefined {
  const key = identifier.trim().replace(/[\\/]$/, '').toUpperCase()
  const drive = key.replace(/:$/, '')
  return volumes.find((volume) => volume.letter === drive || volume.id.replace(/\\$/, '').toUpperCase() === key)
}

function armPowerAction(action: PowerAction, delaySeconds: number): void {
  cancelPowerAction()
  const delay = Math.max(10, delaySeconds) * 1000
  const title = `PC will ${action} in ${Math.round(delay / 1000)}s`
  if (Notification.isSupported()) {
    const notification = new Notification({ title, body: 'Click to cancel this power action.' })
    notification.on('click', () => { if (pendingPowerAction?.timer === timer) cancelPowerAction() })
    notification.show()
  }
  const timer = setTimeout(() => {
    pendingPowerAction = null
    void emitStatus()
    void executePowerAction(action)
  }, delay)
  pendingPowerAction = { action, dueAt: Date.now() + delay, timer }
  void emitStatus()
}

function cancelPowerAction(): boolean {
  if (!pendingPowerAction) return false
  clearTimeout(pendingPowerAction.timer)
  pendingPowerAction = null
  void emitStatus()
  return true
}

async function executePowerAction(action: PowerAction): Promise<void> {
  const result = action === 'sleep'
    ? await runPowerShell("Add-Type -AssemblyName System.Windows.Forms -ErrorAction Stop; if (-not [Windows.Forms.Application]::SetSuspendState('Suspend', $false, $false)) { throw 'Windows refused to sleep' }", 30_000)
    : await run(systemExecutable('shutdown.exe'), action === 'hibernate' ? ['/h'] : [action === 'restart' ? '/r' : '/s', '/t', '0'], 30_000)
  if (!result.ok) {
    const message = (result.stderr || result.stdout).trim() || `Windows returned ${result.code}`
    store.addLog('app', 'error', `Power action failed: ${action}`, message)
    notify(`Could not ${action} the PC`, message)
  }
}

interface AutomationBatch {
  mode: AutomationMode
  volumeIds: Map<string, string>
  onStart?: () => void
}

async function checkAutomation(mode: AutomationMode): Promise<string | null> {
  const initial = store.settings()
  let processes: string | null = null
  if (initial.silentMode.enabled && initial.silentMode.programs.length) {
    const result = await runPowerShell('Get-Process -ErrorAction Stop | Select-Object -ExpandProperty ProcessName -Unique', 20_000)
    if (result.ok) processes = result.stdout
  }
  const settings = store.settings()
  return automationBlockReason(mode, settings, {
    onBattery: powerMonitor.isOnBatteryPower(),
    idleSeconds: powerMonitor.getSystemIdleTime(),
    processes
  })
}

async function startQueued(
  requests: DefragRequest[],
  options: { automation?: AutomationBatch; scheduledShutdown?: boolean } = {}
): Promise<DefragJob[]> {
  if (batchRunning) throw new Error('A disk operation is already running.')
  if (!Array.isArray(requests) || requests.some((request) => !request || typeof request.volume !== 'string' ||
      (request.dryRun !== undefined && typeof request.dryRun !== 'boolean') ||
      (request.files !== undefined && (!Array.isArray(request.files) || request.files.some((file) => typeof file !== 'string'))))) {
    throw new Error('Invalid disk operation request.')
  }
  batchRunning = true
  batchCancelled = false
  const realWork = requests.some((request) => !request.dryRun)
  const jobs: DefragJob[] = []
  try {
    for (const request of requests) {
      if (batchCancelled || quitting) break
      const blocked = options.automation ? await checkAutomation(options.automation.mode) : null
      if (batchCancelled || quitting) break
      const volume = findVolume(request.volume)
      if (options.automation) {
        const volumeChanged = !volume || volume.id !== options.automation.volumeIds.get(request.volume) || !eligibleVolume(volume, store.settings())
        const reason = blocked ?? (volumeChanged ? `Volume ${request.volume} changed or is excluded.` : null)
        if (reason) {
          if (jobs.length > 0) store.addLog('schedule', 'info', 'Stopped starting automatic operations', reason)
          break
        }
      }
      if (jobs.length === 0) {
        if (realWork) cancelPowerAction()
        options.automation?.onStart?.()
      }
      const job = await runner.run(request)
      applyVolumeResult(job, volume?.id)
      jobs.push(job)
      if (!options.automation && !job.dryRun && job.action !== 'analyze' && job.state === 'completed' && store.settings().notifications.optimizeComplete) {
        notify(`${ACTION_LABELS[job.action]} finished`, `${job.volume} completed`)
      }
    }
    if (realWork && !quitting && !batchCancelled && jobs.length === requests.length && jobs.every((job) => job.state === 'completed') && jobs.some((job) => !job.dryRun && job.action !== 'analyze')) {
      const { action, delaySeconds } = store.settings().afterTask
      if (options.scheduledShutdown && store.settings().scheduled.shutdownAfter) armPowerAction('shutdown', 60)
      else if (action !== 'none') armPowerAction(action, delaySeconds)
    }
    return jobs
  } finally {
    batchRunning = false
    await emitStatus()
  }
}

async function tickScheduler(): Promise<void> {
  if (schedulerRunning || batchRunning || !env.elevated || !engineAvailable || quitting) return
  schedulerRunning = true
  try {
    await runScheduledWork()
  } finally {
    schedulerRunning = false
  }
}

async function runScheduledWork(): Promise<void> {
  const settings = store.settings()
  const now = new Date()
  const dayKey = `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}`
  const schedule = settings.scheduled
  const scheduledToday = schedule.cadence === 'daily' ||
    (schedule.cadence === 'weekly' ? now.getDay() === schedule.weekday : now.getDate() === schedule.dayOfMonth)
  const due = schedule.enabled && scheduledToday && store.automationState().scheduledDay !== dayKey &&
    now.getHours() === schedule.hour && now.getMinutes() === schedule.minute
  const idle = settings.autoDefrag.enabled &&
    powerMonitor.getSystemIdleTime() >= settings.autoDefrag.idleMinutes * 60 &&
    Date.now() - store.automationState().autoAt >= 6 * 3_600_000
  if ((!due && !idle) || (settings.defrag.batteryGuard && powerMonitor.isOnBatteryPower())) return

  await refreshVolumes()
  if (batchRunning || quitting || store.settings() !== settings) return
  const fixed = volumes.filter((volume) => eligibleVolume(volume, settings))
  if (!fixed.length) return
  const volumeIds = new Map(fixed.map((volume) => [`${volume.letter}:`, volume.id]))
  const requestFor = (volume: VolumeInfo, action: DefragAction): DefragRequest => ({
    action: action === 'analyze' ? action : volume.mediaType === 'SSD' ? 'retrim' : action === 'traditional' && volume.mediaType !== 'HDD' ? 'optimize' : action,
    volume: `${volume.letter}:`
  })

  if (due) {
    const jobs = await startQueued(fixed.map((volume) => requestFor(volume, schedule.action)), {
      scheduledShutdown: schedule.shutdownAfter,
      automation: { mode: 'scheduled', volumeIds, onStart: () => {
        store.markAutomationRun({ scheduledDay: dayKey })
        store.addLog('schedule', 'info', 'Scheduled defrag started', `${schedule.action} on ${fixed.map((v) => v.letter).join(', ')}`)
      } }
    })
    if (jobs.length && schedule.notify && settings.general.trayNotifications) {
      notify('Scheduled defrag finished', `${jobs.filter((j) => j.state === 'completed').length}/${fixed.length} volume(s) completed`)
    }
    return
  }

  // Auto defrag while idle: analyze, then optimize anything above the threshold.
  if (idle) {
    const analyses = await startQueued(fixed.map((volume) => requestFor(volume, 'analyze')), {
      automation: { mode: 'idle', volumeIds, onStart: () => store.markAutomationRun({ autoAt: Date.now() }) }
    })
    if (analyses.length !== fixed.length || batchCancelled || batchRunning || quitting) return
    const current = store.settings()
    const targets = analyses
      .filter((job) => job.state === 'completed' && (job.statsAfter?.totalFragmentedSpacePercent ?? 0) >= current.autoDefrag.thresholdPercent)
      .flatMap((job) => {
        const volume = findVolume(job.volume)
        return volume ? [requestFor(volume, current.autoDefrag.action)] : []
      })
    if (targets.length) {
      const jobs = await startQueued(targets, {
        automation: { mode: 'idle', volumeIds, onStart: () =>
          store.addLog('schedule', 'info', 'Auto Defrag', `${targets.map((target) => target.volume).join(', ')} at or above ${current.autoDefrag.thresholdPercent}%`) }
      })
      if (jobs.length && current.autoDefrag.notify && current.general.trayNotifications) notify('Auto Defrag finished', `${jobs.filter((j) => j.state === 'completed').length}/${targets.length} volume(s) optimized`)
    }
  }
}

function openWindow(page?: 'defrag'): void {
  if (quitting || !tray) return
  if (!mainWindow) {
    createWindow(page)
    return
  }
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
  if (page) broadcast('ultra:navigate', page)
}

function createWindow(page?: 'defrag'): void {
  // Never open larger than the work area — a 1280x720 display must still see every row.
  const work = screen.getPrimaryDisplay().workAreaSize
  mainWindow = new BrowserWindow({
    width: Math.min(1180, work.width),
    height: Math.min(780, work.height),
    minWidth: Math.min(1060, work.width),
    minHeight: Math.min(620, work.height),
    show: false,
    frame: false,
    backgroundColor: '#0a0b0f',
    title: productName,
    icon: nativeIcon().isEmpty() ? undefined : nativeIcon(),
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false
    }
  })

  mainWindow.once('ready-to-show', () => mainWindow?.show())
  mainWindow.on('show', refreshStorageInBackground)
  mainWindow.on('closed', () => {
    mainWindow = null
    largeFileScan?.abort()
  })

  const rendererPath = path.join(__dirname, '../renderer/index.html')
  const devUrl = isDev ? process.env.ELECTRON_RENDERER_URL : undefined
  const rendererUrl = new URL(devUrl ?? pathToFileURL(rendererPath).href)
  const wc = mainWindow.webContents
  const preventNavigation = (event: Electron.Event): void => event.preventDefault()
  wc.on('will-frame-navigate', preventNavigation)
  wc.on('will-redirect', preventNavigation)

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//i.test(url)) void shell.openExternal(url).catch(console.error)
    return { action: 'deny' }
  })
  if (page) rendererUrl.searchParams.set('page', page)
  if (devUrl) void mainWindow.loadURL(rendererUrl.href)
  else void mainWindow.loadFile(rendererPath, page ? { query: { page } } : {})
}

function createTray(): void {
  tray = new Tray(nativeIcon())
  tray.setToolTip(`${productName} ${version}`)
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: `${productName} ${version}`, enabled: false },
      { type: 'separator' },
      {
        label: 'Open',
        click: () => openWindow()
      },
      {
        label: 'Analyze all volumes',
        click: () => {
          openWindow('defrag')
          if (!batchRunning) void startQueued(volumes.filter((v) => v.letter && v.kind === 'fixed').map((v) => ({ action: 'analyze', volume: v.letter! })))
        }
      },
      {
        label: 'Optimize all volumes',
        click: () => {
          openWindow('defrag')
          if (!batchRunning) void startQueued(volumes.filter((v) => v.letter && v.kind === 'fixed').map((v) => ({ action: 'optimize', volume: v.letter! })))
        }
      },
      { type: 'separator' },
      { label: 'Cancel pending power action', click: () => { cancelPowerAction() } },
      { label: 'Exit', click: () => app.quit() }
    ])
  )
  tray.on('double-click', () => openWindow())
}

async function relaunchElevated(): Promise<{ ok: boolean; message: string }> {
  if (env.elevated) return { ok: true, message: 'Already running elevated' }
  if (batchRunning) return { ok: false, message: 'Wait for the current disk operation to finish.' }
  const exe = process.execPath
  const args = [...(app.isPackaged ? [] : [`"${app.getAppPath()}"`]), `--wait-for-pid=${process.pid}`]
  const quotedExe = `'${exe.replace(/'/g, "''")}'`
  const argList = args.map((arg) => `'${arg.replace(/'/g, "''")}'`).join(',')
  const script = `Start-Process -FilePath ${quotedExe} -ArgumentList ${argList} -Verb RunAs -ErrorAction Stop`
  const result = await runPowerShell(script, 120_000)
  if (!result.ok) {
    const message = `${result.stderr || result.stdout}`.trim() || 'The elevation request was dismissed'
    store.addLog('app', 'warn', 'Elevation request failed', message)
    return { ok: false, message }
  }
  setTimeout(() => app.quit(), 100)
  return { ok: true, message: 'Elevated instance starting' }
}

function applySettingsChange(before: Settings, next: Settings): void {
  if (before.general.autoStart !== next.general.autoStart) {
    const args = app.isPackaged ? [] : [app.getAppPath()]
    app.setLoginItemSettings({ name: APP_ID, openAtLogin: next.general.autoStart, path: process.execPath, args })
  }
  if (before.afterTask.action !== next.afterTask.action || before.afterTask.delaySeconds !== next.afterTask.delaySeconds ||
      (before.scheduled.shutdownAfter && !next.scheduled.shutdownAfter)) cancelPowerAction()
}

function registerIpc(): void {
  const trusted = (event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent): boolean =>
    !!mainWindow && event.sender === mainWindow.webContents && event.senderFrame === event.sender.mainFrame
  const handle: typeof ipcMain.handle = (channel, listener) => {
    ipcMain.handle(channel, (event, ...args) => {
      if (!trusted(event)) throw new Error('Untrusted IPC sender')
      return listener(event, ...args)
    })
  }
  ipcMain.on('ultra:win', (event, action: 'minimize' | 'maximize' | 'close') => {
    if (!trusted(event)) return
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win) return
    if (action === 'minimize') win.minimize()
    else if (action === 'maximize') win.isMaximized() ? win.unmaximize() : win.maximize()
    else if (action === 'close') win.close()
  })

  handle('ultra:status', () => appStatus())
  handle('ultra:volumes:refresh', async () => {
    await refreshStorage(true)
    await emitStatus()
    return appStatus()
  })
  handle('ultra:settings', () => store.settings())
  handle('ultra:settings:save', async (_event, patch: DeepPartial<Settings>) => {
    const before = store.settings()
    const next = await store.updateSettings(patch)
    applySettingsChange(before, next)
    await emitStatus()
    return next
  })
  handle('ultra:settings:reset', async () => {
    const before = store.settings()
    const next = await store.resetSettings()
    applySettingsChange(before, next)
    await emitStatus()
    return next
  })
  handle('ultra:analyze', async (_event, volume: string, dryRun?: boolean) =>
    (await startQueued([{ action: 'analyze', volume, dryRun }]))[0])
  handle('ultra:job:start', async (_event, request: DefragRequest) => (await startQueued([request]))[0])
  handle('ultra:jobs:start', (_event, requests: DefragRequest[]) => startQueued(requests))
  handle('ultra:job:cancel', () => {
    if (batchRunning) batchCancelled = true
    runner.cancel()
  })
  handle('ultra:power:cancel', () => cancelPowerAction())
  handle('ultra:job:current', () => runner.current())
  handle('ultra:job:preview', (_e, request: DefragRequest): DefragCommand => runner.preview(request))
  handle('ultra:history', () => store.historyEntries())

  handle('ultra:health', async () => {
    await refreshStorage(true)
    await emitStatus()
    return health
  })
  handle('ultra:libraries', async () => detectLibraries(volumes, store.libraries()))
  handle('ultra:libraries:add', async (_e, target: string) => {
    await store.addLibrary(target)
    return store.libraries()
  })
  handle('ultra:libraries:remove', async (_e, target: string) => {
    await store.removeLibrary(target)
    return store.libraries()
  })
  handle('ultra:largefiles', async (_e, options: { volume?: string; root?: string; minSizeMb: number; limit: number }) => {
    if (largeFileScan) throw new Error('A large-file scan is already running.')
    const { volume, root, minSizeMb, limit } = options
    const controller = new AbortController()
    largeFileScan = controller
    try {
      const result = await scanLargeFiles({ volume, root, minSizeMb, limit }, controller.signal)
      const where = root ?? volume ?? process.env.SystemDrive ?? 'C:'
      const reason = result.cancelled ? ' (cancelled)' : result.truncated ? ' (time limit reached)' : ''
      store.addLog('analyze', 'info', `Large-file scan on ${where}`, `${result.files.length} file(s) ≥ ${minSizeMb} MB, ${result.scannedFiles} scanned${reason}`)
      return result
    } finally {
      largeFileScan = null
    }
  })
  handle('ultra:largefiles:cancel', () => {
    if (!largeFileScan) return false
    largeFileScan.abort()
    return true
  })
  handle('ultra:files:defrag', async (_event, volume: string, files: string[], dryRun?: boolean) =>
    (await startQueued([{ action: 'files', volume, files, dryRun }]))[0])

  handle('ultra:actioncenter', () => actionCenterIssues())
  handle('ultra:fixall', async () => {
    const issues = actionCenterIssues()
    const requests: DefragRequest[] = []
    if (env.elevated && engineAvailable) {
      for (const issue of issues) {
        if (issue.fixId === 'analyze') {
          requests.push(...volumes.filter((volume) => volume.letter && volume.kind === 'fixed')
            .map((volume): DefragRequest => ({ action: 'analyze', volume: volume.letter! })))
        } else {
          const [action, volume] = issue.fixId.split(':')
          if (volume && (action === 'retrim' || action === 'optimize')) requests.push({ action, volume })
        }
      }
    }
    const jobs = requests.length ? await startQueued(requests) : []
    let fixed = jobs.filter((job) => job.action !== 'analyze' && job.state === 'completed').length
    if (jobs.some((job) => job.action === 'analyze' && job.state === 'completed')) fixed++
    if (issues.some((issue) => issue.fixId === 'enable-automation')) {
      await store.updateSettings({ autoDefrag: { enabled: true }, scheduled: { enabled: true } })
      fixed++
    }
    store.addLog('app', 'info', 'Fix All completed', `${fixed} of ${issues.length} issue(s) addressed`)
    await emitStatus()
    return { fixed, issues: issues.length }
  })

  handle('ultra:logs', (_e, channel?: LogEntry['channel'], limit?: number) => {
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 5000)) {
      throw new Error('Choose a log limit between 1 and 5,000.')
    }
    return store.getLogs(channel, limit)
  })
  handle('ultra:logs:clear', () => store.clearLogs())

  handle('ultra:relaunch', () => relaunchElevated())
  handle('ultra:pick', async (_e, kind: 'file' | 'folder' | 'files') => {
    const result = await dialog.showOpenDialog(mainWindow ?? undefined!, {
      properties: kind === 'folder' ? ['openDirectory', 'multiSelections'] : kind === 'files' ? ['openFile', 'multiSelections'] : ['openFile'],
      title: kind === 'folder' ? 'Select a folder' : 'Select a file'
    })
    return result.canceled ? [] : result.filePaths
  })
  handle('ultra:open', async (_e, target: string) => {
    if (!path.isAbsolute(target) || !(await fs.stat(target)).isDirectory()) throw new Error('Choose an existing folder.')
    const error = await shell.openPath(target)
    if (error) throw new Error(error)
  })
  handle('ultra:show', (_e, target: string) => {
    shell.showItemInFolder(target)
  })
}

async function bootstrap(): Promise<void> {
  const paths = createPaths(app.getPath('userData'))
  await ensureDirs(paths)
  store = new Store(paths)
  await store.init()
  const [, info] = await Promise.all([detectEnv(), engineInfo()])
  engineAvailable = info.available
  engineText = info.text

  runner = new DefragRunner({
    get elevated() {
      return env.elevated
    },
    onProgress: (job) => {
      lastJob = job
      broadcast('ultra:job', job)
    },
    mediaForVolume: (volume) => findVolume(volume)?.mediaType ?? 'Unknown',
    onLog: (channel, level, message, detail) => store.addLog(channel, level, message, detail),
    onFinished: (_job, history: OptimizeHistoryEntry) => {
      void store.addHistory(history)
    }
  })

  try {
    await refreshStorage(true)
  } catch (error) {
    store.addLog('health', 'error', 'Unable to refresh storage at startup', String(error))
  }

  schedulerTimer = setInterval(() => {
    void tickScheduler().catch((err: unknown) => store.addLog('schedule', 'error', 'Scheduler tick failed', err instanceof Error ? err.message : String(err)))
  }, 30_000)
  schedulerTimer.unref?.()
  registerIpc()
  createWindow()
  createTray()
  await emitStatus()

  powerMonitor.on('on-ac', () => void emitStatus())
  powerMonitor.on('on-battery', () => void emitStatus())
  powerMonitor.on('resume', refreshStorageInBackground)

  refreshTimer = setInterval(() => {
    if ((mainWindow?.isVisible() && !mainWindow.isMinimized()) ||
        (store.settings().notifications.healthWarning && Date.now() - healthRefreshedAt >= 5 * 60_000)) {
      refreshStorageInBackground()
    }
  }, 120_000)
  refreshTimer.unref?.()
}

async function launch(): Promise<void> {
  const previousPid = Number(app.commandLine.getSwitchValue('wait-for-pid'))
  if (Number.isSafeInteger(previousPid) && previousPid > 0 && previousPid !== process.pid) {
    const deadline = Date.now() + 15_000
    while (Date.now() < deadline) {
      try {
        process.kill(previousPid, 0)
      } catch {
        break
      }
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
  }

  if (!app.requestSingleInstanceLock()) {
    app.quit()
    return
  }

  app.on('second-instance', () => openWindow())
  app.setAppUserModelId(APP_ID)

  let readyToQuit = false
  app.on('before-quit', (event) => {
    if (readyToQuit) return
    event.preventDefault()
    if (quitting) return
    quitting = true
    if (schedulerTimer) clearInterval(schedulerTimer)
    if (refreshTimer) clearInterval(refreshTimer)
    cancelPowerAction()
    runner?.cancel()
    void (store?.flush() ?? Promise.resolve()).finally(() => {
      readyToQuit = true
      app.quit()
    })
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin' && !store?.settings().general.minimizeToTray) app.quit()
  })

  await app.whenReady()
  await bootstrap()
  app.on('activate', () => openWindow())
}

void launch().catch((error: unknown) => {
  console.error(`Unable to start ${productName}`, error)
  dialog.showErrorBox(productName, error instanceof Error ? error.message : String(error))
  app.exit(1)
})
