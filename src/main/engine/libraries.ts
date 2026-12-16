import { promises as fs } from 'node:fs'
import { existsSync } from 'node:fs'
import path from 'node:path'
import type { LargeFileEntry, LargeFileScan, LibraryEntry, MediaType, VolumeInfo } from '../../shared/types'
import { normaliseVolume } from './defrag'
import { run, systemExecutable } from './shell'

const SKIP_DIRS = new Set([
  'windows', 'winsxs', 'servicing', 'system volume information', '$recycle.bin', 'recovery',
  'node_modules', '.git', 'drivers', 'driverstore', 'assembly'
])

interface SteamLibrary {
  path: string
}

function steamRoots(): string[] {
  const roots = new Set<string>()
  for (const base of [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, 'C:\\Program Files (x86)', 'C:\\Program Files']) {
    if (base) roots.add(path.join(base, 'Steam'))
  }
  return [...roots]
}

/** Valve keeps library paths in libraryfolders.vdf as `"path"  "D:\\SteamLibrary"` lines. */
async function readSteamLibraries(): Promise<SteamLibrary[]> {
  const libraries: SteamLibrary[] = []
  const seen = new Set<string>()

  const registry = await run(systemExecutable('reg.exe'), ['query', 'HKCU\\Software\\Valve\\Steam', '/v', 'SteamPath'], 3000)
  const regPath = registry.stdout.match(/SteamPath\s+REG_SZ\s+(.+)/i)?.[1]?.trim()
  const roots = [...(regPath ? [regPath.replace(/\//g, '\\')] : []), ...steamRoots()]

  for (const root of roots) {
    for (const file of [path.join(root, 'steamapps', 'libraryfolders.vdf'), path.join(root, 'config', 'libraryfolders.vdf')]) {
      try {
        const text = await fs.readFile(file, 'utf8')
        for (const match of text.matchAll(/"path"\s+"([^"]+)"/gi)) {
          const value = match[1].replace(/\\\\/g, '\\')
          if (!seen.has(value.toLowerCase()) && existsSync(value)) {
            seen.add(value.toLowerCase())
            libraries.push({ path: value })
          }
        }
      } catch {
        /* no library file here */
      }
    }
  }
  return libraries
}

interface EpicManifest {
  DisplayName?: string
  InstallLocation?: string
  AppName?: string
}

async function readEpicLibraries(): Promise<Array<{ name: string; path: string }>> {
  const manifests = path.join(process.env.PROGRAMDATA ?? 'C:\\ProgramData', 'Epic', 'EpicGamesLauncher', 'Data', 'Manifests')
  const found: Array<{ name: string; path: string }> = []
  try {
    const files = await fs.readdir(manifests)
    for (const file of files.filter((name) => name.endsWith('.item'))) {
      try {
        const manifest = JSON.parse(await fs.readFile(path.join(manifests, file), 'utf8')) as EpicManifest
        if (manifest.InstallLocation && existsSync(manifest.InstallLocation)) {
          found.push({ name: manifest.DisplayName ?? manifest.AppName ?? file, path: manifest.InstallLocation })
        }
      } catch {
        /* malformed manifest */
      }
    }
  } catch {
    /* launcher not installed */
  }
  return found
}

async function* walkFiles(folder: string, stop: () => boolean, options: { skipProgramData: boolean; required: boolean }): AsyncGenerator<string> {
  if (stop()) return
  try {
    const directory = await fs.opendir(folder)
    for await (const entry of directory) {
      if (stop()) return
      const target = path.join(folder, entry.name)
      if (entry.isFile()) {
        yield target
      } else if (entry.isDirectory()) {
        const name = entry.name.toLowerCase()
        if (SKIP_DIRS.has(name)) continue
        if (options.skipProgramData && name === 'microsoft' && path.basename(folder).toLowerCase() === 'programdata') continue
        yield* walkFiles(target, stop, { ...options, required: false })
      }
    }
  } catch {
    if (options.required) throw new Error(`Cannot read folder: ${folder}`)
  }
}

async function directorySize(target: string, deadline: number): Promise<number> {
  let total = 0
  for await (const file of walkFiles(target, () => Date.now() >= deadline, { skipProgramData: false, required: false })) {
    const stat = await fs.stat(file).catch(() => null)
    if (stat) total += stat.size
  }
  return total
}

export async function detectLibraries(volumes: VolumeInfo[], manual: string[], budgetMs = 8000): Promise<LibraryEntry[]> {
  const deadline = Date.now() + budgetMs
  const byLetter = new Map(volumes.filter((v) => v.letter).map((v) => [v.letter!.toUpperCase(), v]))
  const results: LibraryEntry[] = []

  const push = async (name: string, provider: LibraryEntry['provider'], target: string): Promise<void> => {
    const letter = path.parse(target).root.slice(0, 1).toUpperCase() || null
    const volume = letter ? byLetter.get(letter) : undefined
    const media: MediaType = volume?.mediaType ?? 'Unspecified'
    results.push({
      id: `${provider}:${target}`.toLowerCase(),
      name,
      provider,
      path: target,
      volumeLetter: volume?.letter ?? null,
      sizeBytes: await directorySize(target, deadline),
      mediaType: media,
      onSsd: media === 'SSD'
    })
  }

  for (const library of await readSteamLibraries()) {
    if (Date.now() > deadline) break
    await push(`Steam library ${library.path}`, 'Steam', library.path)
  }
  for (const library of await readEpicLibraries()) {
    if (Date.now() > deadline) break
    await push(library.name, 'Epic', library.path)
  }
  for (const target of manual) {
    if (Date.now() > deadline) break
    if (existsSync(target)) await push(path.basename(target), 'Manual', target)
  }
  return results
}

/**
 * Finds the largest files on a volume. Bounded by a time budget so the UI never
 * hangs on an 8 TB disk; the log records when the walk was cut short.
 */
export interface LargeFileOptions {
  volume?: string
  /** Scan a specific folder instead of a whole volume. */
  root?: string
  minSizeMb: number
  limit: number
  budgetMs?: number
}

export async function scanLargeFiles(options: LargeFileOptions, signal?: AbortSignal): Promise<LargeFileScan> {
  const { minSizeMb, limit } = options
  if (!Number.isFinite(minSizeMb) || !Number.isInteger(limit) || limit < 1 || limit > 2000) {
    throw new Error('Choose a valid size and a result limit between 1 and 2,000.')
  }
  const budgetMs = options.budgetMs ?? 25_000
  const drive = options.root ? null : normaliseVolume(options.volume ?? process.env.SystemDrive ?? 'C:')
  const root = options.root ?? `${drive!.replace(/\\$/, '')}\\`
  if (!path.isAbsolute(root)) throw new Error('Choose an absolute folder path.')
  const threshold = Math.max(1, minSizeMb) * 1024 * 1024
  const deadline = Date.now() + budgetMs
  const all: LargeFileEntry[] = []
  let scanned = 0
  let truncated = false
  const stop = (): boolean => {
    if (signal?.aborted) return true
    truncated = Date.now() >= deadline
    return truncated
  }
  const bySize = (a: LargeFileEntry, b: LargeFileEntry): number => b.sizeBytes - a.sizeBytes
  for await (const file of walkFiles(root, stop, { skipProgramData: true, required: true })) {
    const stat = await fs.stat(file).catch(() => null)
    if (stop()) break
    if (!stat?.isFile()) continue
    scanned++
    if (stat.size < threshold) continue
    all.push({
      path: file,
      sizeBytes: stat.size,
      modifiedAt: stat.mtime.toISOString(),
      volumeLetter: path.parse(file).root.match(/^([A-Z]):/i)?.[1]?.toUpperCase() ?? null
    })
    if (all.length >= 2 * limit) {
      all.sort(bySize)
      all.length = limit
    }
  }

  return { files: all.sort(bySize).slice(0, limit), truncated, cancelled: signal?.aborted ?? false, scannedFiles: scanned }
}
