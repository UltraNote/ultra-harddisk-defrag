import path from 'node:path'
import type { Settings, VolumeInfo } from '../../shared/types'

export type AutomationMode = 'scheduled' | 'idle'

export function eligibleVolume(volume: VolumeInfo, settings: Settings): boolean {
  return volume.kind === 'fixed' && volume.fileSystem.toUpperCase() === 'NTFS' && !!volume.letter &&
    !settings.defrag.excludeList.some((entry) => entry.trim().slice(0, 1).toUpperCase() === volume.letter)
}

export function automationBlockReason(
  mode: AutomationMode,
  settings: Settings,
  state: { onBattery: boolean; idleSeconds: number; processes: string | null }
): string | null {
  if (!(mode === 'idle' ? settings.autoDefrag.enabled : settings.scheduled.enabled)) return 'Automation was disabled.'
  if (state.onBattery && settings.defrag.batteryGuard) return 'Battery guard is active.'
  if (mode === 'idle' && state.idleSeconds < settings.autoDefrag.idleMinutes * 60) return 'The PC is no longer idle.'
  if (settings.silentMode.enabled && settings.silentMode.programs.length) {
    if (state.processes === null) return 'Windows could not verify which programs are running.'
    const running = new Set(state.processes.split(/\r?\n/).map((line) => line.trim().toLowerCase()))
    const match = settings.silentMode.programs.find((program) => {
      const name = path.win32.basename(program.trim()).replace(/\.exe$/i, '').toLowerCase()
      return name && running.has(name)
    })
    if (match) return `Silent mode is active for ${match}.`
  }
  return null
}
