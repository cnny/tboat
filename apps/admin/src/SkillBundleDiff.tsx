import { useEffect, useMemo, useState } from 'react'
import type {
  SkillBundleDiffResponse,
  SkillBundleFileDiff,
  SkillVersion,
} from '@tboat/protocol'
import {
  AlertTriangle,
  FileCode,
  FileImage,
  FileMinus,
  FilePlus,
  Layers,
  ShieldAlert,
  Terminal,
} from 'lucide-react'
import { getSkillDiff } from './api'
import { formatBundleBytes } from './SkillBundleEditor'
import { Select } from './Select'
import { number, tr } from './i18n'
import { Empty, ErrorMessage, Loading } from './ui'

function formatModeOctal(mode?: number | null): string {
  if (!mode) return '—'
  return mode.toString(8).padStart(4, '0')
}

function diffStatusLetter(status: SkillBundleFileDiff['status']): string {
  switch (status) {
    case 'added':
      return 'A'
    case 'removed':
      return 'D'
    case 'modified':
      return 'M'
    default:
      return '='
  }
}

function diffStatusLabel(status: SkillBundleFileDiff['status']): string {
  switch (status) {
    case 'added':
      return tr('bundleDiffStatusAdded')
    case 'removed':
      return tr('bundleDiffStatusRemoved')
    case 'modified':
      return tr('bundleDiffStatusModified')
    default:
      return tr('bundleDiffStatusUnchanged')
  }
}

function UnifiedDiffViewer({
  unifiedDiff,
  isScript,
  truncated,
}: {
  unifiedDiff: string
  isScript: boolean
  truncated?: boolean
}) {
  const lines = useMemo(() => unifiedDiff.split(/\r?\n/), [unifiedDiff])
  return (
    <div className={`bundle-diff-code-wrap${isScript ? ' is-script' : ''}`}>
      <pre className="bundle-diff-code">
        {lines.map((line, index) => {
          let cls = 'diff-line'
          if (line.startsWith('@@')) cls += ' diff-hunk'
          else if (line.startsWith('+++') || line.startsWith('---')) cls += ' diff-header'
          else if (line.startsWith('+')) cls += ' diff-add'
          else if (line.startsWith('-')) cls += ' diff-del'
          return (
            <div key={index} className={cls}>
              <span className="diff-ln">{index + 1}</span>
              <span className="diff-text">{line || ' '}</span>
            </div>
          )
        })}
      </pre>
      {truncated && (
        <div className="bundle-diff-truncated muted">
          <AlertTriangle size={13} />
          <span>{tr('bundleDiffTruncated')}</span>
        </div>
      )}
    </div>
  )
}

export function SkillBundleDiff({
  skillId,
  teamId,
  fromVersion,
  toVersion,
  versions,
  diff: preloadedDiff,
  onSelectRange,
}: {
  skillId: string
  teamId: string
  fromVersion?: number
  toVersion?: number
  versions?: SkillVersion[]
  diff?: SkillBundleDiffResponse | null
  onSelectRange?: (from: number, to: number) => void
}) {
  const [fetched, setFetched] = useState<{
    data?: SkillBundleDiffResponse
    loading: boolean
    error: string
  }>({ loading: false, error: '' })
  const [showUnchanged, setShowUnchanged] = useState(false)
  const [selectedPath, setSelectedPath] = useState<string | null>(null)

  useEffect(() => {
    if (preloadedDiff !== undefined) return
    let active = true
    setFetched((prev) => ({ ...prev, loading: true, error: '' }))
    getSkillDiff(skillId, teamId, {
      from: fromVersion,
      to: toVersion,
      manage: true,
    }).then(
      (data) => {
        if (active) setFetched({ data, loading: false, error: '' })
      },
      (err) => {
        if (active) {
          setFetched({
            loading: false,
            error: err instanceof Error ? err.message : tr('failed'),
          })
        }
      },
    )
    return () => {
      active = false
    }
  }, [skillId, teamId, fromVersion, toVersion, preloadedDiff])

  const diff = preloadedDiff !== undefined ? preloadedDiff : fetched.data

  const visibleFiles = useMemo(() => {
    if (!diff) return []
    const list = showUnchanged
      ? diff.files
      : diff.files.filter((f) => f.status !== 'unchanged' || f.modeChanged)
    return [...list].sort((a, b) => {
      const aChanged = a.status !== 'unchanged' || a.modeChanged
      const bChanged = b.status !== 'unchanged' || b.modeChanged
      if (aChanged !== bChanged) return aChanged ? -1 : 1
      if (a.isScript !== b.isScript) return a.isScript ? -1 : 1
      return a.path < b.path ? -1 : a.path > b.path ? 1 : 0
    })
  }, [diff, showUnchanged])

  useEffect(() => {
    if (!visibleFiles.length) {
      setSelectedPath(null)
      return
    }
    if (!selectedPath || !visibleFiles.some((f) => f.path === selectedPath)) {
      setSelectedPath(visibleFiles[0]!.path)
    }
  }, [visibleFiles, selectedPath])

  const selectedFile = useMemo(
    () => visibleFiles.find((f) => f.path === selectedPath) ?? visibleFiles[0] ?? null,
    [visibleFiles, selectedPath],
  )

  const hasScriptOrModeRisk = Boolean(
    diff &&
      (diff.scriptsChanged ||
        diff.modeChangedCount > 0 ||
        diff.files.some((f) => (f.status !== 'unchanged' || f.modeChanged) && f.isScript)),
  )

  const fromOptions = useMemo(() => {
    if (!versions?.length) return []
    return [
      { value: '0', label: tr('bundleDiffInitial') },
      ...versions.map((item) => ({
        value: String(item.version),
        label: `v${item.version}`,
      })),
    ]
  }, [versions])

  const toOptions = useMemo(() => {
    if (!versions?.length) return []
    return versions.map((item) => ({
      value: String(item.version),
      label: `v${item.version}`,
    }))
  }, [versions])

  return (
    <div className="bundle-diff stack">
      {versions && versions.length > 0 && onSelectRange && diff && (
        <div className="bundle-diff-controls row">
          <label className="bundle-diff-select-inline">
            <span>{tr('bundleDiffFrom')}</span>
            <Select
              aria-label={tr('bundleDiffFrom')}
              value={String(fromVersion ?? diff.fromVersion)}
              onChange={(next) => onSelectRange(Number(next), toVersion ?? diff.toVersion)}
              options={fromOptions}
            />
          </label>
          <span className="muted">→</span>
          <label className="bundle-diff-select-inline">
            <span>{tr('bundleDiffTo')}</span>
            <Select
              aria-label={tr('bundleDiffTo')}
              value={String(toVersion ?? diff.toVersion)}
              onChange={(next) => onSelectRange(fromVersion ?? diff.fromVersion, Number(next))}
              options={toOptions}
            />
          </label>
        </div>
      )}

      {fetched.error && <ErrorMessage error={fetched.error} />}
      {fetched.loading && !diff && <Loading />}

      {diff && (
        <>
          {hasScriptOrModeRisk && (
            <div className="auth-status-card" data-tone="warn" role="alert">
              <div className="row">
                <ShieldAlert size={16} />
                <strong>{tr('bundleDiffScriptsWarningTitle')}</strong>
              </div>
              <p>{tr('bundleDiffScriptsWarningBody')}</p>
            </div>
          )}

          <div className="bundle-diff-summary toolbar">
            <div className="row">
              <strong>
                {diff.fromVersion === 0 ? tr('bundleDiffInitial') : `v${diff.fromVersion}`} → v
                {diff.toVersion}
              </strong>
              {diff.addedCount > 0 && (
                <span className="badge diff-badge-add">
                  {tr('bundleDiffAdded', { count: number(diff.addedCount) })}
                </span>
              )}
              {diff.removedCount > 0 && (
                <span className="badge diff-badge-del">
                  {tr('bundleDiffRemoved', { count: number(diff.removedCount) })}
                </span>
              )}
              {diff.modifiedCount > 0 && (
                <span className="badge diff-badge-mod">
                  {tr('bundleDiffModified', { count: number(diff.modifiedCount) })}
                </span>
              )}
              {diff.modeChangedCount > 0 && (
                <span className="badge badge-warn">
                  {tr('bundleDiffModeChanged', { count: number(diff.modeChangedCount) })}
                </span>
              )}
              {diff.unchangedCount > 0 && (
                <span className="badge badge-muted">
                  {tr('bundleDiffUnchanged', { count: number(diff.unchangedCount) })}
                </span>
              )}
            </div>
            {diff.unchangedCount > 0 && (
              <label className="check bundle-diff-toggle">
                <input
                  type="checkbox"
                  checked={showUnchanged}
                  onChange={(e) => setShowUnchanged(e.target.checked)}
                />
                <span>{tr('bundleDiffShowUnchanged')}</span>
              </label>
            )}
          </div>

          {visibleFiles.length === 0 ? (
            <Empty text={tr('bundleDiffNoChanges')} />
          ) : (
            <div className="bundle-workspace bundle-diff-workspace">
              <aside className="bundle-sidebar">
                {visibleFiles.map((file) => {
                  const active = selectedFile?.path === file.path
                  return (
                    <button
                      key={file.path}
                      type="button"
                      className={`bundle-tree-item bundle-diff-file${active ? ' is-active' : ''}${file.isScript && (file.status !== 'unchanged' || file.modeChanged) ? ' is-script-change' : ''}`}
                      onClick={() => setSelectedPath(file.path)}
                      title={file.path}
                    >
                      <span className={`diff-status-dot diff-status-${file.status}`}>
                        {diffStatusLetter(file.status)}
                      </span>
                      {file.isScript ? (
                        <Terminal size={13} className="bundle-icon-script" />
                      ) : file.isBinary ? (
                        <FileImage size={13} />
                      ) : file.isSubSkill ? (
                        <Layers size={13} className="bundle-icon-subskill" />
                      ) : file.status === 'added' ? (
                        <FilePlus size={13} />
                      ) : file.status === 'removed' ? (
                        <FileMinus size={13} />
                      ) : (
                        <FileCode size={13} />
                      )}
                      <span className="bundle-tree-name">{file.path}</span>
                      <span className="bundle-tree-tags">
                        {file.modeChanged && (
                          <span className="bundle-pill bundle-pill-exec">
                            {formatModeOctal(file.newMode)}
                          </span>
                        )}
                        {file.isScript && (
                          <span className="bundle-pill bundle-pill-script">
                            {tr('bundleScriptTag')}
                          </span>
                        )}
                      </span>
                    </button>
                  )
                })}
              </aside>

              <section className="bundle-pane">
                {selectedFile && (
                  <>
                    <div className="bundle-pane-header">
                      <div className="bundle-pane-path">
                        <code className="bundle-file-title">{selectedFile.path}</code>
                        <span className={`badge diff-badge-${selectedFile.status}`}>
                          {diffStatusLabel(selectedFile.status)}
                        </span>
                        {selectedFile.isScript && (
                          <span className="badge badge-warn">
                            <Terminal size={11} />
                            {tr('bundleScriptTag')}
                          </span>
                        )}
                        {selectedFile.isSubSkill && (
                          <span className="badge">{tr('bundleSubSkillTag')}</span>
                        )}
                        {selectedFile.isBinary && (
                          <span className="badge">{tr('bundleBinaryTag')}</span>
                        )}
                      </div>
                      <div className="row muted">
                        {selectedFile.modeChanged && (
                          <span className="badge badge-warn">
                            {tr('bundleDiffModeDelta', {
                              oldMode: formatModeOctal(selectedFile.oldMode),
                              newMode: formatModeOctal(selectedFile.newMode),
                            })}
                          </span>
                        )}
                        <small>
                          {selectedFile.oldSize != null ? formatBundleBytes(selectedFile.oldSize) : '—'} →{' '}
                          {selectedFile.newSize != null ? formatBundleBytes(selectedFile.newSize) : '—'}
                        </small>
                      </div>
                    </div>

                    {selectedFile.isBinary ? (
                      <div className="bundle-binary-view">
                        <p className="muted">
                          {tr('bundleDiffBinaryChanged', {
                            oldSize:
                              selectedFile.oldSize != null
                                ? formatBundleBytes(selectedFile.oldSize)
                                : '—',
                            newSize:
                              selectedFile.newSize != null
                                ? formatBundleBytes(selectedFile.newSize)
                                : '—',
                          })}
                        </p>
                        {selectedFile.oldSha256 && (
                          <small className="resource-id">Old: {selectedFile.oldSha256}</small>
                        )}
                        {selectedFile.newSha256 && (
                          <small className="resource-id">New: {selectedFile.newSha256}</small>
                        )}
                      </div>
                    ) : selectedFile.unifiedDiff ? (
                      <UnifiedDiffViewer
                        unifiedDiff={selectedFile.unifiedDiff}
                        isScript={selectedFile.isScript}
                        truncated={selectedFile.truncated}
                      />
                    ) : (
                      <div className="bundle-empty-pane muted">{tr('bundleDiffFileUnchanged')}</div>
                    )}
                  </>
                )}
              </section>
            </div>
          )}
        </>
      )}
    </div>
  )
}
