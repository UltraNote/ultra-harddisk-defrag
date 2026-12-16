import React from 'react'
import { FileSearch, FolderOpen, Loader2, Play, ScanLine } from 'lucide-react'
import type { LargeFileScan } from '@shared/types'
import { api } from '../api'
import { useApp } from '../lib/context'
import { basename, formatBytes, formatDate } from '../lib/format'
import { EmptyState, Pill } from '../components/ui'

const SIZES = [10, 100, 500, 1024, 5120]

export default function LargeFilesPage(): React.JSX.Element {
  const { status, runJob, pushToast, busy } = useApp()
  const volumes = (status?.volumes ?? []).filter((v) => v.letter && v.kind !== 'cdrom')
  const [volume, setVolume] = React.useState(volumes[0]?.letter ?? 'C:')
  const [minSize, setMinSize] = React.useState(1024)
  const [report, setReport] = React.useState<LargeFileScan | null>(null)
  const [selected, setSelected] = React.useState<Set<string>>(new Set())
  const [loading, setLoading] = React.useState(false)
  const [stopping, setStopping] = React.useState(false)
  const [folder, setFolder] = React.useState<string | null>(null)
  const active = React.useRef(false)
  const mounted = React.useRef(false)
  const files = report?.files ?? []

  React.useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      if (active.current) void api.cancelLargeFileScan().catch(() => undefined)
    }
  }, [])

  React.useEffect(() => {
    if (!volumes.some((v) => v.letter === volume) && volumes[0]?.letter) setVolume(volumes[0].letter)
  }, [volumes, volume])

  const scan = async (): Promise<void> => {
    if (active.current) return
    active.current = true
    setLoading(true)
    setStopping(false)
    setReport(null)
    setSelected(new Set())
    try {
      const result = await api.scanLargeFiles({ volume, root: folder ?? undefined, minSizeMb: minSize, limit: 300 })
      if (mounted.current) setReport(result)
    } catch (err) {
      if (mounted.current) pushToast({ title: 'Scan failed', body: err instanceof Error ? err.message : String(err), level: 'error' })
    } finally {
      active.current = false
      if (mounted.current) setLoading(false)
    }
  }

  const stop = async (): Promise<void> => {
    setStopping(true)
    try {
      if (!await api.cancelLargeFileScan()) setStopping(false)
    } catch (err) {
      setStopping(false)
      pushToast({ title: 'Could not stop the scan', body: String(err), level: 'error' })
    }
  }

  const clearResults = (): void => {
    setReport(null)
    setSelected(new Set())
  }

  const toggle = (target: string): void => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(target)) next.delete(target)
      else next.add(target)
      return next
    })
  }

  const selectedFiles = files.filter((file) => selected.has(file.path))
  const selectedSize = selectedFiles.reduce((sum, file) => sum + file.sizeBytes, 0)
  const targetVolume = selectedFiles[0]?.volumeLetter
  const canDefrag = targetVolume && selectedFiles.every((file) => file.volumeLetter === targetVolume) &&
    volumes.some((entry) => entry.letter === targetVolume && entry.mediaType === 'HDD')

  return (
    <div className="fade-in">
      <div className="page-head">
        <div>
          <h1>Large files</h1>
          <p>
            Find large files on a drive or in a folder. You can defragment selected files on a detected hard drive.
          </p>
        </div>
        <div className="actions">
          <button className="btn ghost" disabled={loading} onClick={async () => {
            try {
              const picked = await api.pickFiles('folder')
              if (picked[0]) {
                setFolder(picked[0])
                clearResults()
              }
            } catch (error) {
              pushToast({ title: 'Could not open the folder picker', body: String(error), level: 'error' })
            }
          }}>
            <FolderOpen size={14} /> {folder ? basename(folder) : 'Pick a folder'}
          </button>
          {loading ? (
            <button className="btn" disabled={stopping} onClick={() => void stop()}>
              <Loader2 size={14} className="spin" /> {stopping ? 'Stopping…' : 'Stop scan'}
            </button>
          ) : (
            <button className="btn primary" disabled={!folder && !volumes.length} onClick={() => void scan()}>
              <ScanLine size={14} /> Scan {folder ? 'folder' : volume}
            </button>
          )}
        </div>
      </div>

      <div className="card" style={{ marginBottom: 16 }}>
        <div className="card-head">
          <h3>Scope</h3>
          <div className="right">
            <div className="chip-set">
              {volumes.map((v) => (
                <button
                  key={v.id}
                  className={`chip ${!folder && volume === v.letter ? 'on' : ''}`}
                  disabled={loading}
                  onClick={() => {
                    setFolder(null)
                    setVolume(v.letter!)
                    clearResults()
                  }}
                >
                  {v.letter} · {v.mediaType}
                </button>
              ))}
            </div>
            <span className="dim small">minimum size</span>
            <select className="input" aria-label="Minimum file size" disabled={loading} style={{ width: 130 }} value={minSize} onChange={(e) => { setMinSize(Number(e.target.value)); clearResults() }}>
              {SIZES.map((size) => (
                <option key={size} value={size}>
                  {size >= 1024 ? `${size / 1024} GB` : `${size} MB`}
                </option>
              ))}
            </select>
          </div>
        </div>
        {folder ? (
          <div style={{ padding: '10px 18px' }} className="dim small">
            Folder scope: {folder}{' '}
            <button className="btn sm ghost" disabled={loading} style={{ marginLeft: 8 }} onClick={() => { setFolder(null); clearResults() }}>Clear folder</button>
          </div>
        ) : null}
      </div>

      <div className="card">
        <div className="card-head">
          <h3>Results</h3>
          <span className="sub" role="status">{loading ? 'Scanning…' : report
            ? `${files.length} ${files.length === 1 ? 'match' : 'matches'} · ${report.scannedFiles.toLocaleString()} ${report.scannedFiles === 1 ? 'file' : 'files'} checked`
            : 'Ready to scan'}</span>
          <div className="right">
            {selected.size > 0 ? <Pill tone="amber">{selected.size} selected · {formatBytes(selectedSize)}</Pill> : null}
            <button
              className="btn sm"
              disabled={files.length === 0}
              onClick={() => setSelected(new Set(files.map((f) => f.path)))}
            >
              Select all
            </button>
            <button
              className="btn sm primary"
              disabled={!canDefrag || !status?.elevated || busy || loading}
              title="Requires Administrator rights and selected files on a single detected HDD"
              onClick={async () => {
                const target = [...selected]
                if (!targetVolume || target.length === 0) return
                await runJob({ action: 'files', volume: targetVolume, files: target })
              }}
            >
              <Play size={13} /> Defrag selected
            </button>
          </div>
        </div>

        {report?.cancelled || report?.truncated ? (
          <div className="scan-notice" role="status">
            {report.cancelled ? 'Scan stopped.' : 'The scan reached its 25-second limit.'} Results cover the files checked so far.
          </div>
        ) : null}
        {files.length === 0 ? (
          <EmptyState
            icon={<FileSearch size={24} />}
            title={loading ? 'Looking for large files' : report ? 'No matching files found' : 'No scan results'}
            detail={loading ? 'The scan can run for up to 25 seconds.' : 'Choose a location and minimum file size to scan.'}
          />
        ) : (
          <div className="table-scroll">
            <table className="table">
              <thead>
                <tr>
                  <th style={{ width: 34 }}></th>
                  <th>File</th>
                  <th className="num">Size</th>
                  <th>Modified</th>
                  <th style={{ width: 70 }}></th>
                </tr>
              </thead>
              <tbody>
                {files.map((file) => (
                  <tr key={file.path}>
                    <td>
                      <input
                        type="checkbox"
                        checked={selected.has(file.path)}
                        onChange={() => toggle(file.path)}
                        style={{ accentColor: '#f5b041' }}
                      />
                    </td>
                    <td>
                      <div className="name ellipsis" title={file.path}>{basename(file.path)}</div>
                      <div className="path ellipsis" title={file.path}>{file.path}</div>
                    </td>
                    <td className="num mono">{formatBytes(file.sizeBytes)}</td>
                    <td className="dim">{formatDate(file.modifiedAt)}</td>
                    <td>
                      <button className="btn sm ghost" onClick={() => void api.showInFolder(file.path)}>Show</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>


    </div>
  )
}
