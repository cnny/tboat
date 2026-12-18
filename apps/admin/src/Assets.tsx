import { DateField } from './DateField'
import { Select, namedOptions, options } from './Select'
import { tr, joinNames, number, locale } from './i18n'
import { useEffect, useState, type FormEvent } from 'react'
import {
  MEMORY_SUMMARY_MAX_CHARS,
  SKILL_BUNDLE_ENTRY_PATH,
  isEmbeddedSubSkillPath,
  isScriptBundleFile,
  type AgentKind,
  type MemoryListQuery,
  type KnowledgeCatalog,
  type Memory,
  type MemoryRevision,
  type MemoryStatus,
  type Project,
  type Skill,
  type SkillBundleFile,
  type SkillEnforcementMode,
  type SkillVersion,
  type TeamMember,
  type UpdateMemoryRequest,
} from '@tboat/protocol'
import {
  AlertTriangle,
  FileCode,
  FileImage,
  FileText,
  Files,
  Layers,
  Link2,
  Lock,
  Plus,
  RotateCcw,
  ShieldAlert,
  Terminal,
  Unlock,
} from 'lucide-react'
import {
  api,
  createSkill,
  getSkillVersionFileContent,
  getSkillVersionFiles,
  useAdmin,
  useData,
  useMutation,
  type SkillVersionFileContentResponse,
  type SkillVersionFilesResponse,
} from './api'
import { Loading, Empty, ErrorMessage, Modal, formatTime } from './ui'
import { TermsInput, termValues, useCatalog } from './Catalog'
import {
  SkillBundleEditor,
  computeDraftBundleSummary,
  createInitialBundleFiles,
  formatBundleBytes,
  uploadMissingBundleBlobs,
  type DraftBundleFile,
  type SuggestedSkillMetadata,
} from './SkillBundleEditor'
import { SkillBundleDiff } from './SkillBundleDiff'
import './assets.css'

type AssetsView = { catalog: KnowledgeCatalog; unclassified: boolean }

export function Assets({
  page,
  unclassified,
  projectId,
  skillId,
}: {
  page: 'skills' | 'memories'
  unclassified: boolean
  projectId: string | null
  skillId: string | null
}) {
  const catalog = useCatalog()
  if (catalog.error) return <ErrorMessage error={catalog.error} />
  if (!catalog.data) return <Loading />
  const view = { catalog: catalog.data, unclassified }
  return (
    <div className="stack">
      {unclassified && (
        <div className="toolbar panel asset-context">
          <div>
            <h3>{tr('unclassified')}</h3>
            <small>{page === 'skills' ? tr('skillClassHint') : tr('memoryClassHint')}</small>
          </div>
          <div className="row">
            <a href="#catalog">{tr('catalog')}</a>
            <a href={'#' + page}>{tr('showAll')}</a>
          </div>
        </div>
      )}
      {page === 'skills' ? (
        <Skills {...view} skillId={skillId} />
      ) : (
        <Memories {...view} projectId={projectId} />
      )}
    </div>
  )
}

function Classification({
  catalog,
  current,
}: {
  catalog: KnowledgeCatalog
  current?: { domains?: string[]; tags?: string[] } | null
}) {
  return (
    <>
      <TermsInput field="domains" label={tr('domain')} options={catalog.domains} initial={current?.domains} />
      <TermsInput field="tags" label={tr('tags')} options={catalog.tags} initial={current?.tags} />
    </>
  )
}

function department(catalog: KnowledgeCatalog, id?: string | null) {
  return id ? catalog.departments.find((d) => d.id === id)?.name || tr('unknown') : tr('teamWide')
}

const versionLabel = () => ({
  draft: tr('draft'),
  published: tr('published'),
  superseded: tr('historical'),
  rejected: tr('rejected'),
})
const enforcement = () => ({ optional: tr('onDemand'), mandatory: tr('mandatory') })
const skillStates = () => ({ active: tr('active'), deprecated: tr('disabled'), archived: tr('archived') })
const textValue = (form: FormData, name: string) => String(form.get(name) ?? '').trim()
type Done = { saved: () => void }

function Skills({ catalog, unclassified, skillId }: AssetsView & { skillId: string | null }) {
  const { teamId } = useAdmin()
  const [filter, setFilter] = useState('')
  const [search, setSearch] = useState('')
  const [dept, setDept] = useState('')
  const [open, setOpen] = useState<string | null>(skillId)
  const list = useData<{ skills: Skill[] }>('/skills?teamId=' + teamId + '&scope=team&manage=1')
  const all = list.data?.skills || []
  const pending = all.filter((s) => s.latestVersionStatus === 'draft').length
  const shown = all.filter((s) => {
    if (
      unclassified &&
      (s.status !== 'active' ||
        !s.publishedVersion ||
        (s.learning?.domains.length && s.learning.tags.length && s.learning.actions?.length))
    )
      return false
    if (dept && (s.departmentId || 'team') !== dept) return false
    if (filter === 'draft' && s.latestVersionStatus !== 'draft') return false
    if (filter === 'published' && (!s.publishedVersion || s.status !== 'active')) return false
    if (filter === 'inactive' && s.status === 'active') return false
    return [
      s.name,
      s.slug,
      s.description,
      ...(s.learning?.domains ?? []),
      ...(s.learning?.tags ?? []),
      ...(s.learning?.actions ?? []),
      ...(s.subSkills?.flatMap((sub) => [sub.name, sub.slug, sub.path]) ?? []),
      ...(s.requires?.flatMap((dep) => [dep.slug, dep.raw]) ?? []),
    ].some((value) => value.toLowerCase().includes(search.trim().toLowerCase()))
  })
  function saved() {
    setOpen(null)
    list.reload()
  }
  return (
    <div className="stack">
      <div className="toolbar">
        <div className="row">
          {!unclassified && (
            <Select
              value={filter}
              onChange={setFilter}
              aria-label={tr('status')}
              options={options({
                '': tr('skills') + ' · ' + number(all.length),
                draft: tr('draft') + ' · ' + number(pending),
                published: tr('published'),
                inactive: tr('inactive'),
              })}
            />
          )}
          <Select
            value={dept}
            onChange={setDept}
            aria-label={tr('scope')}
            options={[
              { value: '', label: tr('allScopes') },
              { value: 'team', label: tr('teamWide') },
              ...namedOptions(catalog.departments),
            ]}
          />
          <input
            type="search"
            placeholder={tr('searchSkills')}
            aria-label={tr('searchSkills')}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
        {!unclassified && (
          <button className="primary" onClick={() => setOpen('new')}>
            <Plus size={16} />
            {tr('newSkill')}{' '}
          </button>
        )}
      </div>
      {list.error ? (
        <ErrorMessage error={list.error} />
      ) : list.loading ? (
        <Loading />
      ) : !shown.length ? (
        <Empty text={tr('noResults')} />
      ) : (
        <div className="panel table-wrap">
          <table className="records">
            <thead>
              <tr>
                <th>{tr('skills')}</th>
                <th>{tr('scope')}</th>
                <th>{tr('publishedVersion')}</th>
                <th>{tr('policy')}</th>
                <th>{tr('status')}</th>
                <th>{tr('modified')}</th>
                <th>{tr('actions')}</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((s) => (
                <tr key={s.id}>
                  <td>
                    <strong>{s.name}</strong>
                    <div className="muted asset-caption">{s.slug}</div>
                    {((s.fileCount ?? 1) > 1 ||
                      s.containsScripts ||
                      (s.subSkills?.length ?? 0) > 0 ||
                      (s.requires?.length ?? 0) > 0) && (
                      <div className="row bundle-meta-badges">
                        {(s.fileCount ?? 1) > 1 && (
                          <span className="badge">
                            <Files size={11} />
                            {tr('bundleFileCount', { count: number(s.fileCount!) })}
                          </span>
                        )}
                        {s.containsScripts && (
                          <span className="badge badge-warn">
                            <Terminal size={11} />
                            {s.scriptCount
                              ? tr('bundleScriptsBadge', { count: number(s.scriptCount) })
                              : tr('bundleContainsScripts')}
                          </span>
                        )}
                        {(s.subSkills?.length ?? 0) > 0 && (
                          <span
                            className="badge"
                            title={s.subSkills!.map((sub) => sub.path).join(', ')}
                          >
                            <Layers size={11} />
                            {tr('bundleSubSkillsBadge', { count: number(s.subSkills!.length) })}
                          </span>
                        )}
                        {(s.requires?.length ?? 0) > 0 && (
                          <span
                            className="badge"
                            title={s.requires!.map((dep) => dep.raw).join(', ')}
                          >
                            <Link2 size={11} />
                            {tr('bundleRequiresBadge', { count: number(s.requires!.length) })}
                          </span>
                        )}
                      </div>
                    )}
                    {s.learning && (
                      <div className="asset-caption">
                        {[...s.learning.domains, ...s.learning.tags, ...(s.learning.actions ?? [])].join(
                          ' · ',
                        )}
                      </div>
                    )}
                  </td>
                  <td data-label={tr('scope')}>{department(catalog, s.departmentId)}</td>
                  <td data-label={tr('publishedVersion')}>
                    {s.publishedVersion ? 'v' + s.publishedVersion : tr('unpublished')}
                  </td>
                  <td data-label={tr('policy')}>{enforcement()[s.enforcementMode]}</td>
                  <td data-label={tr('status')}>
                    <span
                      className="badge"
                      data-status={s.status === 'active' ? s.latestVersionStatus : s.status}
                    >
                      {s.status === 'active' && s.latestVersionStatus
                        ? versionLabel()[s.latestVersionStatus]
                        : skillStates()[s.status]}
                    </span>
                  </td>
                  <td data-label={tr('modified')}>{formatTime(s.updatedAt)}</td>
                  <td>
                    <button
                      className={s.latestVersionStatus === 'draft' ? 'primary' : ''}
                      onClick={() => setOpen(s.id)}
                    >
                      {s.latestVersionStatus === 'draft' ? tr('review') : tr('manage')}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {open && (
        <Modal title={open === 'new' ? tr('newSkill') : tr('versions')} onClose={() => setOpen(null)}>
          {open === 'new' ? (
            <SkillForm
              catalog={catalog}
              saved={() => {
                setFilter('')
                setSearch('')
                setDept('')
                saved()
              }}
            />
          ) : (
            <SkillDetail id={open} saved={saved} catalog={catalog} />
          )}
        </Modal>
      )}
    </div>
  )
}

function SkillForm({
  skill,
  baseVersion,
  saved,
  catalog,
}: Done & { skill?: Skill; baseVersion?: SkillVersion; catalog: KnowledgeCatalog }) {
  const { teamId, notify } = useAdmin()
  const mutation = useMutation()
  const [agents, setAgents] = useState<AgentKind[]>(skill?.targetAgents ?? ['codex', 'antigravity'])
  const [name, setName] = useState(skill?.name ?? '')
  const [slug, setSlug] = useState(skill?.slug ?? '')
  const [description, setDescription] = useState(skill?.description ?? '')
  const [bundleFiles, setBundleFiles] = useState<DraftBundleFile[]>(() =>
    createInitialBundleFiles(baseVersion?.content ?? skill?.content ?? '', baseVersion?.bundleFiles),
  )
  const needsHydration = Boolean(
    skill && baseVersion && !baseVersion.bundleFiles?.length && (baseVersion.fileCount ?? 1) > 1,
  )
  const [uploadStatus, setUploadStatus] = useState('')
  const [hydrating, setHydrating] = useState(needsHydration)
  const [hydrationError, setHydrationError] = useState('')
  const [hydrationAttempt, setHydrationAttempt] = useState(0)

  // If editing an existing multi-file version whose bundleFiles wasn't embedded on SkillVersion, fetch manifest.
  // Gate editing & saving until hydration succeeds so a multi-file skill can never be overwritten with SKILL.md only.
  useEffect(() => {
    if (!needsHydration || !skill || !baseVersion) {
      setHydrating(false)
      setHydrationError('')
      return
    }
    let active = true
    setHydrating(true)
    setHydrationError('')
    getSkillVersionFiles(skill.id, baseVersion.version, teamId)
      .then((res) => {
        if (!active) return
        if (res.files.length === 0) {
          setHydrationError(tr('bundleHydrationFailed'))
          return
        }
        setBundleFiles(createInitialBundleFiles(baseVersion.content, res.files))
      })
      .catch((err) => {
        if (active) setHydrationError(err instanceof Error ? err.message : tr('bundleHydrationFailed'))
      })
      .finally(() => {
        if (active) setHydrating(false)
      })
    return () => {
      active = false
    }
  }, [needsHydration, skill, baseVersion, teamId, hydrationAttempt])

  const bundleSummary = computeDraftBundleSummary(bundleFiles)
  const rootContent =
    bundleFiles.find((f) => f.path === SKILL_BUNDLE_ENTRY_PATH)?.contentText ?? ''
  const hydrationBlocked = hydrating || Boolean(hydrationError)

  function handleMetadataSuggested(meta: SuggestedSkillMetadata) {
    if (skill) return
    if (meta.name && !name.trim()) setName(meta.name)
    if (meta.slug && !slug.trim()) setSlug(meta.slug)
    if (meta.description && !description.trim()) setDescription(meta.description)
  }

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (!bundleSummary.canSubmit || hydrationBlocked) return
    const form = new FormData(e.currentTarget)
    const publish = form.has('publish')
    const changeSummary = textValue(form, 'changeSummary')
    const ok = await mutation.run(async () => {
      try {
        const prepared = await uploadMissingBundleBlobs({
          teamId,
          files: bundleFiles,
          existingSkillId: skill?.id,
          existingVersion: baseVersion?.version,
          onProgress: (stage, done, total) => {
            if (stage === 'checking') {
              setUploadStatus(tr('bundleCheckingBlobs'))
            } else {
              setUploadStatus(tr('bundleUploadingBlobs', { done, total }))
            }
          },
        })
        const result = await createSkill(teamId, {
          name: name.trim(),
          slug: (skill ? skill.slug : slug).trim().toLowerCase(),
          description: description.trim(),
          content: prepared.content,
          bundleFiles: prepared.bundleFiles,
          bundleHash: prepared.bundleHash,
          requires: prepared.requires,
          targetAgents: agents,
          scope: 'team',
          departmentId: skill ? (skill.departmentId ?? null) : String(form.get('departmentId') || '') || null,
          domains: termValues(form, 'domains'),
          tags: termValues(form, 'tags'),
          actions: termValues(form, 'actions'),
          enforcementMode: (form.get('mode') as SkillEnforcementMode) || 'optional',
          publishImmediately: publish,
          ...(changeSummary ? { changeSummary } : {}),
        })
        notify(versionLabel()[result.version.status] + ' · v' + result.version.version)
      } finally {
        setUploadStatus('')
      }
    })
    if (ok) saved()
  }

  return (
    <form className="form-grid" onSubmit={submit}>
      <label>
        {tr('name')}{' '}
        <input
          name="name"
          minLength={2}
          maxLength={200}
          required
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
      </label>
      <label>
        {tr('slug')}{' '}
        <input
          name="slug"
          placeholder="review-code"
          required
          minLength={2}
          maxLength={100}
          readOnly={!!skill}
          value={skill ? skill.slug : slug}
          onChange={skill ? undefined : (e) => setSlug(e.target.value.toLowerCase())}
          pattern="[a-z0-9][a-z0-9_\-]{1,99}"
          title={
            locale.startsWith('zh')
              ? '仅支持小写字母、数字、下划线和连字符，且须以字母或数字开头（2-100 字符）'
              : 'Use 2-100 lowercase letters, numbers, underscores, or hyphens, starting with a letter or number.'
          }
        />
      </label>
      <label className="wide">
        {tr('fixedScope')}{' '}
        {skill ? (
          <strong>{department(catalog, skill.departmentId)}</strong>
        ) : (
          <Select
            name="departmentId"
            options={[
              { value: '', label: tr('teamWide') },
              ...catalog.departments.map((d) => ({ value: d.id, label: tr('department') + ' · ' + d.name })),
            ]}
          />
        )}
      </label>
      <Classification catalog={catalog} current={skill?.learning} />
      <div className="wide">
        <TermsInput
          field="actions"
          label={tr('tasks')}
          initial={skill?.learning?.actions}
          placeholder={tr('termHint')}
        />
      </div>
      <label className="wide">
        {tr('description')}{' '}
        <input
          name="description"
          required
          minLength={5}
          maxLength={600}
          value={description}
          onChange={(e) => setDescription(e.target.value)}
        />
      </label>
      {skill && (
        <label className="wide">
          {tr('bundleChangeSummary')}{' '}
          <input
            name="changeSummary"
            maxLength={1000}
            placeholder={tr('bundleChangeSummaryPlaceholder')}
          />
        </label>
      )}
      <div className="wide stack">
        <label>{tr('bundleFilesLabel')}</label>
        {hydrating && <div className="info-hint">{tr('bundleHydratingFiles')}</div>}
        {hydrationError && (
          <div className="auth-status-card" data-tone="danger" role="alert">
            <div className="toolbar">
              <div className="row">
                <AlertTriangle size={15} />
                <span>{hydrationError}</span>
              </div>
              <button
                type="button"
                disabled={hydrating}
                onClick={() => setHydrationAttempt((n) => n + 1)}
              >
                {tr('bundleRetryLoad')}
              </button>
            </div>
          </div>
        )}
        <SkillBundleEditor
          teamId={teamId}
          files={bundleFiles}
          onChange={setBundleFiles}
          existingSkillId={skill?.id}
          existingVersion={baseVersion?.version}
          onMetadataSuggested={handleMetadataSuggested}
          disabled={mutation.pending || hydrationBlocked}
        />
      </div>
      <label>
        {tr('policy')}{' '}
        <Select
          name="mode"
          defaultValue={skill?.enforcementMode || 'optional'}
          options={options(enforcement())}
        />
      </label>
      <div className="asset-checks">
        {(['codex', 'antigravity'] as const).map((agent) => (
          <label key={agent}>
            <input
              type="checkbox"
              name="agents"
              value={agent}
              checked={agents.includes(agent)}
              onChange={(e) =>
                setAgents(e.target.checked ? [...agents, agent] : agents.filter((a) => a !== agent))
              }
            />
            {agent === 'codex' ? 'Codex' : 'Antigravity'}
          </label>
        ))}
      </div>
      <div className="wide asset-checks">
        <label>
          <input type="checkbox" name="publish" />
          {tr('publishNow')}{' '}
        </label>
      </div>
      {uploadStatus && (
        <div className="wide muted">
          <small>{uploadStatus}</small>
        </div>
      )}
      <div className="wide">
        <ErrorMessage error={mutation.error} />
      </div>
      {!agents.length && (
        <div className="wide">
          <ErrorMessage error={tr('oneEngine')} />
        </div>
      )}
      <button
        className="wide primary"
        disabled={
          mutation.pending ||
          hydrationBlocked ||
          !agents.length ||
          !bundleSummary.canSubmit ||
          rootContent.trim().length === 0
        }
      >
        {uploadStatus || (hydrating ? tr('bundleHydratingFiles') : skill ? tr('saveVersion') : tr('save'))}
      </button>
    </form>
  )
}

function SkillVersionFileBrowser({
  skillId,
  teamId,
  version,
}: {
  skillId: string
  teamId: string
  version: SkillVersion
}) {
  const [manifest, setManifest] = useState<SkillVersionFilesResponse | null>(null)
  const [manifestError, setManifestError] = useState('')
  const [selectedPath, setSelectedPath] = useState<string>(SKILL_BUNDLE_ENTRY_PATH)
  const [fileCache, setFileCache] = useState<Record<string, SkillVersionFileContentResponse>>({})
  const [loadingPath, setLoadingPath] = useState<string | null>(null)
  const [fileError, setFileError] = useState('')

  const needsManifestFetch =
    !version.bundleFiles?.length && ((version.fileCount ?? 1) > 1 || Boolean(version.bundleHash))

  useEffect(() => {
    setSelectedPath(SKILL_BUNDLE_ENTRY_PATH)
    setFileCache({})
    setFileError('')
    setManifest(null)
    setManifestError('')
    if (!needsManifestFetch) return
    let active = true
    getSkillVersionFiles(skillId, version.version, teamId)
      .then((res) => {
        if (active) setManifest(res)
      })
      .catch((err) => {
        if (active) setManifestError(err instanceof Error ? err.message : tr('failed'))
      })
    return () => {
      active = false
    }
  }, [skillId, teamId, version.version, needsManifestFetch])

  const files: SkillBundleFile[] = manifest?.files?.length
    ? manifest.files
    : version.bundleFiles?.length
      ? version.bundleFiles
      : [
          {
            path: SKILL_BUNDLE_ENTRY_PATH,
            sha256: version.contentHash,
            size: new TextEncoder().encode(version.content).byteLength,
            mode: 420,
            isExecutable: false,
            mimeType: 'text/markdown',
          },
        ]

  useEffect(() => {
    if (selectedPath === SKILL_BUNDLE_ENTRY_PATH) return
    if (fileCache[selectedPath]) return
    let active = true
    setLoadingPath(selectedPath)
    setFileError('')
    getSkillVersionFileContent(skillId, version.version, selectedPath, teamId)
      .then((res) => {
        if (active) {
          setFileCache((prev) => ({ ...prev, [selectedPath]: res }))
        }
      })
      .catch((err) => {
        if (active) setFileError(err instanceof Error ? err.message : tr('failed'))
      })
      .finally(() => {
        if (active) setLoadingPath((cur) => (cur === selectedPath ? null : cur))
      })
    return () => {
      active = false
    }
  }, [skillId, teamId, version.version, selectedPath, fileCache])

  if (files.length <= 1 && files[0]?.path === SKILL_BUNDLE_ENTRY_PATH && !manifestError) {
    return <pre className="asset-content">{version.content}</pre>
  }

  const sortedFiles = [...files].sort((a, b) => {
    if (a.path === SKILL_BUNDLE_ENTRY_PATH) return -1
    if (b.path === SKILL_BUNDLE_ENTRY_PATH) return 1
    return a.path < b.path ? -1 : a.path > b.path ? 1 : 0
  })
  const activeFile = sortedFiles.find((f) => f.path === selectedPath) ?? sortedFiles[0]
  const loaded = activeFile ? fileCache[activeFile.path] : undefined
  const activeIsScript = activeFile ? isScriptBundleFile(activeFile) : false
  const isImage = Boolean(
    loaded?.isBinary &&
      loaded.contentBase64 &&
      loaded.mimeType &&
      ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/x-icon'].includes(
        loaded.mimeType,
      ),
  )

  return (
    <div className="stack">
      <ErrorMessage error={manifestError || fileError} />
      <div className="bundle-workspace bundle-viewer-workspace">
        <aside className="bundle-sidebar" aria-label={tr('bundleFilesLabel')}>
          {sortedFiles.map((file) => {
            const isRoot = file.path === SKILL_BUNDLE_ENTRY_PATH
            const isSub = isEmbeddedSubSkillPath(file.path)
            const isScript = isScriptBundleFile(file)
            const isBin = Boolean(
              file.mimeType &&
                (file.mimeType.startsWith('image/') ||
                  file.mimeType === 'application/pdf' ||
                  file.mimeType.startsWith('font/')) &&
                file.mimeType !== 'image/svg+xml',
            )
            return (
              <button
                key={file.path}
                type="button"
                className={`bundle-tree-item${activeFile?.path === file.path ? ' is-active' : ''}`}
                onClick={() => setSelectedPath(file.path)}
                title={file.path}
              >
                {isBin ? (
                  <FileImage size={14} />
                ) : isScript ? (
                  <Terminal size={14} className="bundle-icon-script" />
                ) : isSub ? (
                  <Layers size={14} className="bundle-icon-subskill" />
                ) : isRoot ? (
                  <FileText size={14} className="bundle-icon-entry" />
                ) : (
                  <FileCode size={14} />
                )}
                <span className="bundle-tree-name">{file.path}</span>
                <span className="bundle-tree-tags">
                  {file.isExecutable && (
                    <span className="bundle-pill bundle-pill-exec">{tr('bundleExecTag')}</span>
                  )}
                  {isScript && !file.isExecutable && (
                    <span className="bundle-pill bundle-pill-script">{tr('bundleScriptTag')}</span>
                  )}
                  {isSub && <span className="bundle-pill bundle-pill-sub">{tr('bundleSubSkillTag')}</span>}
                </span>
              </button>
            )
          })}
        </aside>
        <section className="bundle-pane">
          {activeFile && (
            <>
              <div className="bundle-pane-header">
                <div className="bundle-pane-path">
                  <code className="bundle-file-title">{activeFile.path}</code>
                  <small className="muted">
                    {formatBundleBytes(activeFile.size)} · {activeFile.mode.toString(8).padStart(4, '0')}
                  </small>
                  {activeIsScript && (
                    <span className="badge badge-warn">
                      <Terminal size={11} />
                      {tr('bundleScriptTag')}
                    </span>
                  )}
                </div>
              </div>
              {activeFile.path === SKILL_BUNDLE_ENTRY_PATH ? (
                <pre className="asset-content bundle-viewer-code">{version.content}</pre>
              ) : loadingPath === activeFile.path ? (
                <div className="bundle-empty-pane muted">{tr('bundleLoadingFile')}</div>
              ) : loaded?.isBinary ? (
                <div className="bundle-binary-view">
                  {isImage && loaded.contentBase64 ? (
                    <img
                      className="bundle-binary-img"
                      src={`data:${loaded.mimeType};base64,${loaded.contentBase64}`}
                      alt={activeFile.path}
                    />
                  ) : null}
                  <p className="muted">
                    {tr('bundleBinaryPreviewHint', {
                      mime: loaded.mimeType || 'application/octet-stream',
                      size: formatBundleBytes(loaded.size),
                    })}
                  </p>
                  <small className="resource-id">SHA-256: {loaded.sha256}</small>
                </div>
              ) : (
                <pre className="asset-content bundle-viewer-code">{loaded?.contentText ?? ''}</pre>
              )}
            </>
          )}
        </section>
      </div>
    </div>
  )
}

function SkillDetail({ id, saved, catalog }: { id: string; catalog: KnowledgeCatalog } & Done) {
  const { teamId, userId } = useAdmin()
  const detail = useData<{ skill: Skill; versions: SkillVersion[] }>(
    '/skills/' + id + '?manage=1&teamId=' + teamId,
  )
  const members = useData<{ members: TeamMember[] }>('/teams/' + teamId + '/members')
  const [version, setVersion] = useState<number | null>(null)
  const [edit, setEdit] = useState(false)
  const [reason, setReason] = useState('')
  const [activeTab, setActiveTab] = useState<'files' | 'diff'>('files')
  const [diffRange, setDiffRange] = useState<{ from: number; to: number } | null>(null)
  const mutation = useMutation()

  if (detail.error) return <ErrorMessage error={detail.error} />
  if (!detail.data) return <Loading />
  const { skill, versions } = detail.data
  const v = versions.find((item) => item.version === version) || versions[0]
  const active = skill.status === 'active'
  if (edit)
    return (
      <SkillForm
        skill={
          v
            ? {
                ...skill,
                name: v.name,
                description: v.description,
                content: v.content,
                learning: v.learning,
                targetAgents: v.targetAgents,
                enforcementMode: v.enforcementMode,
              }
            : skill
        }
        baseVersion={v}
        saved={saved}
        catalog={catalog}
      />
    )
  const base = '/skills/' + id
  async function change(path: string, body: unknown, message: string, method = 'POST') {
    if (await mutation.run(() => api(base + path + '?teamId=' + teamId, method, body), message)) saved()
  }
  const path = v && '/versions/' + v.version
  const draft = v?.status === 'draft'
  const versionContainsScripts = Boolean(
    v && (v.containsScripts || (v.scriptCount ?? 0) > 0 || v.bundleFiles?.some((f) => isScriptBundleFile(f))),
  )
  const versionScriptCount =
    v?.scriptCount ?? v?.bundleFiles?.filter((f) => isScriptBundleFile(f)).length ?? 0
  const versionFileCount = v?.fileCount ?? v?.bundleFiles?.length ?? 1
  const versionSubSkills = v?.subSkills ?? skill.subSkills ?? []
  const versionRequires = v?.requires ?? skill.requires ?? []
  const defaultDiffFrom = v
    ? skill.publishedVersion && skill.publishedVersion !== v.version
      ? skill.publishedVersion
      : v.version > 1
        ? v.version - 1
        : 0
    : 0
  const effectiveDiffFrom = diffRange?.from ?? defaultDiffFrom
  const effectiveDiffTo = diffRange?.to ?? (v?.version ?? 1)
  const showTabs = Boolean(v && (versions.length > 1 || draft || versionFileCount > 1))
  const failedChecks = v ? v.gateReport.structureChecks.filter((c) => !c.passed) : []

  return (
    <div className="stack">
      <div className="toolbar">
        <h3>{skill.name}</h3>
        <span className="muted">{skill.slug}</span>
      </div>
      <div className="row">
        <span className="badge">{skillStates()[skill.status]}</span>
        <span>{department(catalog, skill.departmentId)}</span>
        <span>
          {skill.publishedVersion ? tr('published') + ' · v' + skill.publishedVersion : tr('unpublished')}
        </span>
        <span>{enforcement()[skill.enforcementMode]}</span>
        {versionFileCount > 1 && (
          <span className="badge">
            <Files size={11} />
            {tr('bundleFileCount', { count: number(versionFileCount) })}
            {v?.totalSize ? ` · ${formatBundleBytes(v.totalSize)}` : ''}
          </span>
        )}
        {versionContainsScripts && (
          <span className="badge badge-warn">
            <Terminal size={11} />
            {versionScriptCount
              ? tr('bundleScriptsBadge', { count: number(versionScriptCount) })
              : tr('bundleContainsScripts')}
          </span>
        )}
      </div>
      {v && (
        <>
          <label>
            {tr('versions')}{' '}
            <Select
              value={String(v.version)}
              onChange={(next) => {
                setVersion(+next)
                setDiffRange(null)
                setReason('')
              }}
              options={versions.map((item) => ({
                value: String(item.version),
                label: [
                  'v' + item.version,
                  versionLabel()[item.status],
                  (item.fileCount ?? 1) > 1
                    ? tr('bundleFileCount', { count: number(item.fileCount!) })
                    : null,
                  item.containsScripts ? tr('bundleContainsScripts') : null,
                  formatTime(item.createdAt),
                ]
                  .filter(Boolean)
                  .join(' · '),
              }))}
            />
          </label>
          <div className="row">
            <strong>{v.name}</strong>
            <span>
              {members.data?.members.find((m) => m.userId === v.createdByUserId)?.displayName ||
                tr('unknown')}
            </span>
            <span>{v.targetAgents.join(' / ')}</span>
            <span>{enforcement()[v.enforcementMode]}</span>
            <span className="badge" data-status={v.gateReport.passed ? 'active' : 'rejected'}>
              {v.gateReport.passed ? tr('passed') : tr('notPassed')}
            </span>
          </div>
          <div>{v.description}</div>

          {draft && versionContainsScripts && (
            <div className="auth-status-card" data-tone="warn" role="alert">
              <div className="toolbar">
                <div className="row">
                  <ShieldAlert size={16} />
                  <strong>
                    {tr('scriptReviewBannerTitle', { count: number(Math.max(1, versionScriptCount)) })}
                  </strong>
                </div>
                {showTabs && activeTab !== 'diff' && (
                  <button type="button" onClick={() => setActiveTab('diff')}>
                    {tr('bundleTabDiff')}
                  </button>
                )}
              </div>
              <p>{tr('scriptReviewBannerBody')}</p>
              {v.createdByUserId && v.createdByUserId === userId && (
                <small>{tr('scriptReviewSelfNotice')}</small>
              )}
            </div>
          )}

          {(!v.gateReport.passed &&
            (v.gateReport.secretFindings.length > 0 || failedChecks.length > 0)) && (
            <div className="auth-status-card" data-tone="danger">
              <div className="row">
                <AlertTriangle size={15} />
                <strong>{tr('gateFindingsTitle')}</strong>
              </div>
              <ul className="bundle-issue-list">
                {v.gateReport.secretFindings.map((finding, idx) => (
                  <li key={`secret-${idx}`}>
                    {finding.filePath ? (
                      <code>
                        {finding.filePath}
                        {finding.line ? `:${finding.line}` : ''}
                      </code>
                    ) : null}
                    {finding.filePath ? ' — ' : ''}
                    {finding.label}
                  </li>
                ))}
                {failedChecks.map((check) => (
                  <li key={check.checkId}>{check.message}</li>
                ))}
              </ul>
            </div>
          )}

          <div className="asset-topics">
            <div>
              {tr('domain')} · {joinNames(v.learning?.domains ?? []) || '—'}
            </div>
            <div>
              {tr('tags')} · {joinNames(v.learning?.tags ?? []) || '—'}
            </div>
            <div>
              {tr('tasks')} · {joinNames(v.learning?.actions ?? []) || '—'}
            </div>
            {versionSubSkills.length > 0 && (
              <div className="row bundle-detail-meta-row">
                <span>
                  <Layers size={12} /> {tr('bundleSubSkillsTitle')} ·
                </span>
                {versionSubSkills.map((sub) => (
                  <span key={sub.path} className="badge" title={sub.description || sub.path}>
                    {sub.slug} ({sub.path})
                  </span>
                ))}
              </div>
            )}
            {versionRequires.length > 0 && (
              <div className="row bundle-detail-meta-row">
                <span>
                  <Link2 size={12} /> {tr('bundleRequiresTitle')} ·
                </span>
                {versionRequires.map((dep) => (
                  <span key={dep.slug} className="badge">
                    {dep.raw}
                  </span>
                ))}
              </div>
            )}
          </div>
          {v.changeSummary && <div className="muted">{v.changeSummary}</div>}
          {v.rejectionReason && (
            <div>
              {tr('rejectReason')} · {v.rejectionReason}
            </div>
          )}
          {v.decision === 'merge' && (
            <div>
              {tr('merged')} · {joinNames(v.mergedSkillIds)}
            </div>
          )}

          {showTabs && (
            <div className="bundle-tabs" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'files'}
                className={`bundle-tab${activeTab === 'files' ? ' is-active' : ''}`}
                onClick={() => setActiveTab('files')}
              >
                <Files size={14} />
                {tr('bundleTabFiles')} ({number(versionFileCount)})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'diff'}
                className={`bundle-tab${activeTab === 'diff' ? ' is-active' : ''}`}
                onClick={() => setActiveTab('diff')}
              >
                <Terminal size={14} />
                {tr('bundleTabDiff')}
                {draft && versionContainsScripts && <span className="bundle-pill bundle-pill-script">!</span>}
              </button>
            </div>
          )}

          {activeTab === 'diff' && showTabs ? (
            <SkillBundleDiff
              skillId={skill.id}
              teamId={teamId}
              fromVersion={effectiveDiffFrom}
              toVersion={effectiveDiffTo}
              versions={versions}
              onSelectRange={(from, to) => setDiffRange({ from, to })}
            />
          ) : (
            <SkillVersionFileBrowser skillId={skill.id} teamId={teamId} version={v} />
          )}

          {draft && (
            <div className="stack">
              <label>
                {tr('rejectReason')}{' '}
                <input
                  value={reason}
                  placeholder={tr('rejectHint')}
                  maxLength={1000}
                  onChange={(e) => setReason(e.target.value)}
                />
              </label>
              <div className="row">
                <button
                  className="primary"
                  disabled={
                    mutation.pending || !active || !v.gateReport.passed || v.version !== skill.currentVersion
                  }
                  onClick={() => change(path + '/publish', {}, tr('published') + ' · v' + v.version)}
                >
                  {tr('publish')} v{v.version}
                </button>
                <button
                  className="danger"
                  disabled={mutation.pending || !reason.trim()}
                  onClick={() => change(path + '/reject', { reason: reason.trim() }, tr('rejected'))}
                >
                  {tr('reject')}{' '}
                </button>
              </div>
            </div>
          )}
          {active && v.status === 'superseded' && v.publishedAt && (
            <button
              disabled={mutation.pending}
              onClick={() => {
                const promptText =
                  skill.latestVersionStatus === 'draft'
                    ? tr('republish', { n: v.version }) + ' ' + tr('replaceDraft')
                    : tr('republish', { n: v.version })
                if (confirm(promptText))
                  void change('/rollback', { targetVersion: v.version }, tr('rolledBack'))
              }}
            >
              {tr('rollback')} · v{v.version}
            </button>
          )}
        </>
      )}
      <ErrorMessage error={mutation.error} />
      <div className="row">
        {active && skill.latestVersionStatus !== 'draft' && (
          <button onClick={() => setEdit(true)}>{tr('newVersion')}</button>
        )}
        {active && skill.publishedVersion && (
          <button
            disabled={mutation.pending}
            onClick={() =>
              change(
                '',
                { enforcementMode: skill.enforcementMode === 'mandatory' ? 'optional' : 'mandatory' },
                tr('updated'),
                'PATCH',
              )
            }
          >
            {skill.enforcementMode === 'mandatory' ? tr('setOptional') : tr('setMandatory')}
          </button>
        )}
        {active ? (
          <>
            <button disabled={mutation.pending} onClick={() => change('/deprecate', {}, tr('disabled'))}>
              {tr('disable')}{' '}
            </button>
            <button
              className="danger"
              disabled={mutation.pending}
              onClick={() => {
                if (confirm(tr('archiveSkill', { name: skill.name })))
                  void change('', { status: 'archived' }, tr('archived'), 'PATCH')
              }}
            >
              {tr('archive')}{' '}
            </button>
          </>
        ) : (
          <button disabled={mutation.pending} onClick={() => change('/restore', {}, tr('restored'))}>
            {tr('restore')}{' '}
          </button>
        )}
      </div>
    </div>
  )
}

const scopes = () => ({ company: tr('company'), department: tr('department'), project: tr('project') })
const categories = () => ({
  architecture: tr('architecture'),
  pitfall: tr('pitfall'),
  domain_rule: tr('domainRule'),
  convention: tr('convention'),
  environment: tr('environment'),
  decision: tr('decision'),
  general: tr('general'),
})
const statuses = () => ({
  active: tr('active'),
  stale: tr('stale'),
  conflicted: tr('conflictStatus'),
  archived: tr('archived'),
  superseded: tr('superseded'),
})
type MemoryFilter = '' | MemoryStatus | NonNullable<MemoryListQuery['review']>

function isExpired(memory: Pick<Memory, 'validUntil'>, now = Date.now()): boolean {
  if (!memory.validUntil) return false
  const time = Date.parse(memory.validUntil)
  return Number.isFinite(time) && time <= now
}

function toDateTimeLocalValue(iso?: string | null): string {
  if (!iso) return ''
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function fromDateTimeLocalValue(value: string): string | null {
  const trimmed = value.trim()
  if (!trimmed) return null
  const date = new Date(trimmed)
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

type Scope = keyof ReturnType<typeof scopes>
type SharedMemory = Memory & { scope: Scope }
type Spaces = { projects: Project[]; catalog: KnowledgeCatalog }

const MEMORY_PAGE_SIZE = 50

function Memories({ catalog, unclassified, projectId }: AssetsView & { projectId: string | null }) {
  const { teamId } = useAdmin()
  const [scope, setScope] = useState<Scope>(projectId ? 'project' : 'company')
  const [target, setTarget] = useState(projectId ?? '')
  const [status, setStatus] = useState<MemoryFilter>(projectId ? 'active' : '')
  const [category, setCategory] = useState('')
  const [page, setPage] = useState(0)
  const [opened, setOpened] = useState<SharedMemory | 'new' | null>(null)
  const projects = useData<{ projects: Project[] }>('/teams/' + teamId + '/projects')
  const spaces = { projects: projects.data?.projects || [], catalog }
  const targets = scope === 'department' ? catalog.departments : spaces.projects
  const noTargets = scope !== 'company' && !projects.loading && !targets.length
  const query = new URLSearchParams({
    teamId,
    manage: '1',
    sharedOnly: 'true',
    offset: String(page * MEMORY_PAGE_SIZE),
    limit: String(MEMORY_PAGE_SIZE + 1),
  })
  if (unclassified) {
    query.set('unclassified', '1')
  } else {
    query.set('scope', scope)
    if (target) query.set(scope + 'Id', target)
    if (category) query.set('category', category)
    const review = !Object.hasOwn(statuses(), status)
    if (status) query.set(review ? 'review' : 'status', status)
    if (review) query.set('includeStale', 'true')
  }
  const list = useData<{ memories: SharedMemory[] }>('/memories?' + query)
  const rows = list.data?.memories.slice(0, MEMORY_PAGE_SIZE) ?? []
  const hasNextPage = (list.data?.memories.length ?? 0) > MEMORY_PAGE_SIZE
  useEffect(() => {
    if (page && list.data?.memories.length === 0) setPage(page - 1)
  }, [list.data, page])
  const now = Date.now()
  const error = list.error || projects.error
  return (
    <div className="stack">
      {!unclassified && (
        <div className="toolbar">
          <div className="row">
            <Select
              aria-label={tr('scope')}
              value={scope}
              onChange={(next) => {
                setScope(next as Scope)
                setTarget('')
                setPage(0)
              }}
              options={options(scopes())}
            />
            {scope !== 'company' && (
              <Select
                aria-label={scopes()[scope]}
                value={target}
                onChange={(next) => {
                  setTarget(next)
                  setPage(0)
                }}
                options={[
                  { value: '', label: scope === 'department' ? tr('allDepts') : tr('allProjects') },
                  ...namedOptions(targets),
                ]}
              />
            )}
            <Select
              aria-label={tr('status')}
              value={status}
              onChange={(next) => {
                setStatus(next as MemoryFilter)
                setPage(0)
              }}
              options={[
                { value: '', label: tr('currentMemories') },
                ...options(
                  {
                    stale_or_expired: tr('needsReview'),
                    expired: tr('expired'),
                    has_conflict: tr('disputed'),
                    locked: tr('locked'),
                  },
                  tr('reviewGroup'),
                ),
                ...options(statuses(), tr('status')),
              ]}
            />
            <Select
              aria-label={tr('kind')}
              value={category}
              onChange={(next) => {
                setCategory(next)
                setPage(0)
              }}
              options={[{ value: '', label: tr('allCategories') }, ...options(categories())]}
            />
          </div>
          <button
            disabled={noTargets || (scope === 'project' && projects.loading)}
            className="primary"
            onClick={() => setOpened('new')}
          >
            <Plus size={16} />
            {tr('newMemory')} · {scopes()[scope]}
          </button>
        </div>
      )}
      {error ? (
        <ErrorMessage error={error} />
      ) : noTargets && !unclassified ? (
        <div className="empty">
          <a href={scope === 'project' ? '#projects' : '#departments'}>{tr('noTarget')} ↗</a>
        </div>
      ) : list.loading && !list.data ? (
        <Loading />
      ) : !rows.length ? (
        <Empty text={tr('noResults')} />
      ) : (
        <div className="panel table-wrap">
          <table className="records">
            <thead>
              <tr>
                <th>{tr('memories')}</th>
                <th>{tr('scope')}</th>
                <th>{tr('kind')}</th>
                <th>{tr('status')}</th>
                <th>{tr('modified')}</th>
                <th>{tr('actions')}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((m) => {
                const expired = isExpired(m, now)
                const needsAdjudication = Boolean(m.conflictNote) || m.status === 'conflicted'
                return (
                  <tr key={m.id}>
                    <td>
                      <div className="row">
                        <strong>{m.title}</strong>
                        {m.locked && (
                          <span className="badge badge-lock" title={tr('lockedHint')}>
                            <Lock size={11} />
                            {tr('locked')}{' '}
                          </span>
                        )}
                        {m.conflictNote && (
                          <span className="badge badge-warn" title={m.conflictNote.claim}>
                            <AlertTriangle size={11} />
                            {tr('disputed')}{' '}
                          </span>
                        )}
                      </div>
                      <div className="muted asset-caption">
                        {[...(m.domains ?? []), ...m.tags].join(' · ')}
                      </div>
                      {m.validUntil && (
                        <div className={expired ? 'asset-caption asset-warn-text' : 'muted asset-caption'}>
                          {expired
                            ? tr('expired') + ' · ' + formatTime(m.validUntil)
                            : tr('expires') + ' · ' + formatTime(m.validUntil)}
                        </div>
                      )}
                    </td>
                    <td data-label={tr('scope')}>
                      {m.scope === 'company'
                        ? tr('company')
                        : m.scope === 'project'
                          ? spaces.projects.find((p) => p.id === m.projectId)?.name || tr('unknown')
                          : catalog.departments.find((d) => d.id === m.departmentId)?.name || tr('unknown')}
                    </td>
                    <td data-label={tr('kind')}>{categories()[m.category]}</td>
                    <td data-label={tr('status')}>
                      <div className="row">
                        <span
                          className={
                            m.status === 'stale'
                              ? 'badge badge-muted'
                              : m.status === 'conflicted'
                                ? 'badge badge-warn'
                                : 'badge'
                          }
                        >
                          {statuses()[m.status]}
                        </span>
                        {expired && <span className="badge badge-warn">{tr('expired')}</span>}
                      </div>
                    </td>
                    <td data-label={tr('modified')}>{formatTime(m.updatedAt)}</td>
                    <td>
                      <button className={needsAdjudication ? 'primary' : ''} onClick={() => setOpened(m)}>
                        {needsAdjudication ? tr('resolve') : tr('view')}
                      </button>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
      {(page > 0 || hasNextPage) && (
        <div className="row">
          <button disabled={page === 0} onClick={() => setPage(page - 1)}>
            {tr('prev')}{' '}
          </button>
          <span>{tr('page', { n: number(page + 1) })}</span>
          <button disabled={!hasNextPage} onClick={() => setPage(page + 1)}>
            {tr('next')}{' '}
          </button>
        </div>
      )}
      {opened && (
        <Modal
          title={opened === 'new' ? tr('newMemory') + ' · ' + scopes()[scope] : tr('memoryDetails')}
          onClose={() => setOpened(null)}
        >
          <MemoryEditor
            {...spaces}
            scope={opened === 'new' ? scope : opened.scope}
            target={target}
            memory={opened === 'new' ? undefined : opened}
            changed={list.reload}
            saved={() => {
              setOpened(null)
              if (opened === 'new') {
                setPage(0)
                setStatus('')
                setCategory('')
              }
              list.reload()
            }}
          />
        </Modal>
      )}
    </div>
  )
}

function MemoryEditor({
  scope,
  target,
  catalog,
  projects,
  memory,
  saved,
  changed,
}: Done &
  Spaces & {
    scope: Scope
    target: string
    memory?: Memory
    changed: () => void
  }) {
  const { teamId } = useAdmin()
  const { departments } = catalog
  const mutation = useMutation()
  const [editing, setEditing] = useState(!memory)
  const [promote, setPromote] = useState('')
  const path = memory ? '/memories/' + memory.id : null
  const detail = useData<{ memory: Memory }>(path ? path + '?manage=1&teamId=' + teamId : null)
  const history = useData<{ revisions: MemoryRevision[] }>(
    path ? path + '/revisions?manage=1&teamId=' + teamId : null,
  )
  const current = detail.data?.memory || memory
  const expired = current ? isExpired(current) : false
  const hasConflict = Boolean(current?.conflictNote) || current?.status === 'conflicted'
  const initialValidUntil = toDateTimeLocalValue(current?.validUntil)

  async function patchMemory(body: UpdateMemoryRequest, message: string, closeOnSuccess = true) {
    if (!path) return
    if (await mutation.run(() => api(path + '?teamId=' + teamId, 'PATCH', body), message)) {
      if (closeOnSuccess) {
        saved()
      } else {
        detail.reload()
        history.reload()
        changed()
      }
    }
  }

  async function rollbackMemory(targetVersion?: number, reason?: string) {
    if (!path) return
    const ok = await mutation.run(
      () =>
        api(path + '/rollback?teamId=' + teamId, 'POST', {
          ...(targetVersion ? { targetVersion } : {}),
          ...(reason ? { reason } : {}),
        }),
      targetVersion ? tr('restored') + ' · v' + targetVersion : tr('restored'),
    )
    if (ok) saved()
  }

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const form = new FormData(e.currentTarget)
    const rawValidUntil = textValue(form, 'validUntil')
    const validUntil = fromDateTimeLocalValue(rawValidUntil)
    const rawSummary = textValue(form, 'summary')
    const payload = {
      title: textValue(form, 'title'),
      ...(rawSummary ? { summary: rawSummary } : current?.summary ? { summary: '' } : {}),
      content: textValue(form, 'content'),
      category: form.get('category'),
      tags: termValues(form, 'tags'),
      domains: termValues(form, 'domains'),
    }
    const ok = await mutation.run(
      () =>
        path && current
          ? api(path + '?teamId=' + teamId, 'PATCH', {
              ...payload,
              ...(rawValidUntil !== initialValidUntil ? { validUntil } : {}),
              expectedVersion: current.version,
              changeReason: textValue(form, 'reason') || undefined,
              clearConflict: current.conflictNote ? true : undefined,
              status: current.status === 'conflicted' ? 'active' : undefined,
            })
          : api('/memories?teamId=' + teamId, 'POST', {
              ...payload,
              ...(validUntil ? { validUntil } : {}),
              scope,
              projectId: scope === 'project' ? form.get('target') : null,
              departmentId: scope === 'department' ? form.get('target') : null,
            }),
      hasConflict ? tr('resolved') : tr('saved'),
    )
    if (ok) saved()
  }

  if (!current || editing)
    return (
      <form className="form-grid" onSubmit={submit}>
        {current?.conflictNote && (
          <section className="conflict-box stack wide">
            <div className="toolbar">
              <h4>
                <AlertTriangle size={15} />
                {tr('disputed')}{' '}
              </h4>
              <span className="muted">
                {current.conflictNote.authorName || tr('member')} ·{' '}
                {formatTime(current.conflictNote.createdAt)}
              </span>
            </div>
            <div className="conflict-claim">{current.conflictNote.claim}</div>
            {current.conflictNote.reason && (
              <div className="muted">
                {tr('details')} · {current.conflictNote.reason}
              </div>
            )}
          </section>
        )}
        {!memory && scope !== 'company' && (
          <label className="wide">
            {scopes()[scope]}
            <Select
              name="target"
              defaultValue={target}
              required
              options={[
                { value: '', label: tr('choose') },
                ...namedOptions(scope === 'department' ? departments : projects),
              ]}
            />
          </label>
        )}
        <label>
          {tr('title')} <input required name="title" maxLength={200} defaultValue={current?.title} />
        </label>
        <label>
          {tr('memorySummary')}{' '}
          <input
            name="summary"
            maxLength={MEMORY_SUMMARY_MAX_CHARS}
            placeholder={tr('memorySummaryHint')}
            defaultValue={current?.summary ?? ''}
          />
        </label>
        <label>
          {tr('kind')}{' '}
          <Select
            name="category"
            defaultValue={current?.category || 'general'}
            options={options(categories())}
          />
        </label>
        <label className="wide">
          {hasConflict ? tr('finalText') : tr('content')}
          <textarea name="content" rows={8} maxLength={20000} required defaultValue={current?.content} />
        </label>
        <Classification catalog={catalog} current={current} />
        <label className="wide">
          {tr('expires')}{' '}
          <DateField label={tr('expires')} withTime name="validUntil" defaultValue={initialValidUntil} />
          <small className={expired ? 'asset-warn-text' : undefined}>
            {expired ? tr('renewHint') : tr('expiryHint')}
          </small>
        </label>
        {current && (
          <label className="wide">
            {tr('reason')} <input name="reason" maxLength={500} />
          </label>
        )}
        <div className="wide">
          <ErrorMessage error={mutation.error} />
        </div>
        <div className="row wide">
          <button className="primary" disabled={mutation.pending}>
            {hasConflict ? tr('resolveSave') : tr('save')}
          </button>
          {current && (
            <button type="button" disabled={mutation.pending} onClick={() => setEditing(false)}>
              {tr('cancel')}{' '}
            </button>
          )}
        </div>
      </form>
    )
  async function act(suffix: string, payload: unknown, message: string) {
    if (
      path &&
      (await mutation.run(
        () => api(path + suffix + '?teamId=' + teamId, suffix ? 'POST' : 'DELETE', payload),
        message,
      ))
    )
      saved()
  }
  const evidence = current.evidence || []
  const immutable = current.status === 'superseded'
  return (
    <div className="stack">
      <h3>{current.title}</h3>
      <div className="row">
        <span className="badge">v{current.version}</span>
        <span
          className={
            current.status === 'stale'
              ? 'badge badge-muted'
              : current.status === 'conflicted'
                ? 'badge badge-warn'
                : 'badge'
          }
        >
          {statuses()[current.status]}
        </span>
        {expired && <span className="badge badge-warn">{tr('expired')}</span>}
        {current.locked && (
          <span className="badge badge-lock">
            <Lock size={12} />
            {tr('locked')}{' '}
          </span>
        )}
        {current.conflictNote && (
          <span className="badge badge-warn">
            <AlertTriangle size={12} />
            {tr('disputed')}{' '}
          </span>
        )}
        <span>{categories()[current.category]}</span>
        <span>{scopes()[scope]}</span>
        <span className="muted">{formatTime(current.updatedAt)}</span>
        {current.validUntil && (
          <span className={expired ? 'asset-warn-text' : 'muted'}>
            {expired ? tr('expired') + ' · ' : tr('expires') + ' · '}
            {formatTime(current.validUntil)}
          </span>
        )}
      </div>
      {current.conflictNote && (
        <section className="conflict-box stack">
          <div className="toolbar">
            <h4>
              <AlertTriangle size={15} />
              {tr('disputed')}{' '}
            </h4>
            <span className="muted">
              {current.conflictNote.authorName || tr('member')} · {formatTime(current.conflictNote.createdAt)}
            </span>
          </div>
          <div className="conflict-claim">
            <strong>{tr('claim')}</strong>
            {current.conflictNote.claim}
          </div>
          {current.conflictNote.reason && (
            <div className="muted">
              {tr('details')} · {current.conflictNote.reason}
            </div>
          )}
          {!immutable && !detail.loading && !detail.error && (
            <div className="row">
              <button
                className="primary"
                disabled={mutation.pending}
                onClick={() =>
                  patchMemory(
                    {
                      clearConflict: true,
                      expectedVersion: current.version,
                      changeReason: tr('kept'),
                    },
                    tr('kept'),
                  )
                }
              >
                {tr('keep')}{' '}
              </button>
              {current.version > 1 && (
                <button
                  disabled={mutation.pending}
                  onClick={() => {
                    if (confirm(tr('revertConflict'))) void rollbackMemory(undefined, tr('previousVersion'))
                  }}
                >
                  <RotateCcw size={14} />
                  {tr('previousVersion')}{' '}
                </button>
              )}
              <button disabled={mutation.pending} onClick={() => setEditing(true)}>
                {tr('editFinal')}{' '}
              </button>
            </div>
          )}
        </section>
      )}
      <div className="asset-content">{current.content}</div>
      {current.domains?.length || current.tags.length ? (
        <div className="row">
          {[...(current.domains ?? []), ...current.tags].map((item, i) => (
            <span className="badge" key={i}>
              {item}
            </span>
          ))}
        </div>
      ) : null}
      <ErrorMessage error={detail.error || history.error || mutation.error} />
      {evidence.length > 0 && (
        <details>
          <summary>
            {tr('evidence')} · {number(evidence.length)}
          </summary>
          {evidence.map((e) => (
            <div className="asset-content" key={e.id}>
              <div className="muted">
                {e.kind} ·{' '}
                {e.withdrawnAt
                  ? tr('withdrawn')
                  : e.retiredAt
                    ? tr('unavailable')
                    : e.verified
                      ? tr('verified')
                      : tr('notVerified')}
              </div>
              {e.quote}
            </div>
          ))}
        </details>
      )}
      <details>
        <summary>
          {tr('history')} · {number(history.data?.revisions.length || 0)}
        </summary>
        {history.data?.revisions.map((r) => (
          <div className="asset-content" key={r.id}>
            <div className="revision-head">
              <span className="muted">
                v{r.version} · {r.actorDisplayName || tr('unknown')} · {formatTime(r.createdAt)} ·{' '}
                {statuses()[r.status]}
              </span>
              {!immutable && !detail.loading && !detail.error && r.version < current.version && (
                <button
                  type="button"
                  disabled={mutation.pending}
                  onClick={() => {
                    if (confirm(tr('restoreVersion', { n: r.version })))
                      void rollbackMemory(r.version, tr('rollback') + ' · v' + r.version)
                  }}
                >
                  <RotateCcw size={12} />
                  {tr('rollback')}{' '}
                </button>
              )}
            </div>
            {r.changeReason && <strong>{r.changeReason}</strong>}
            <div>{r.content}</div>
          </div>
        ))}
      </details>
      {!immutable && !detail.loading && !detail.error && (
        <div className="row">
          <button className="primary" disabled={mutation.pending} onClick={() => setEditing(true)}>
            {hasConflict ? tr('editFinal') : tr('edit')}
          </button>
          <button
            disabled={mutation.pending}
            title={current.locked ? tr('lockedHint') : tr('lockHint')}
            onClick={() =>
              patchMemory(
                {
                  locked: !current.locked,
                  expectedVersion: current.version,
                  changeReason: current.locked ? tr('unlocked') : tr('locked'),
                },
                current.locked ? tr('unlocked') : tr('locked'),
                false,
              )
            }
          >
            {current.locked ? <Unlock size={14} /> : <Lock size={14} />}
            {current.locked ? tr('unlock') : tr('lock')}
          </button>
          {expired && (
            <button
              disabled={mutation.pending}
              onClick={() =>
                patchMemory(
                  {
                    validUntil: null,
                    expectedVersion: current.version,
                    changeReason: tr('renewed'),
                  },
                  tr('renewed'),
                  false,
                )
              }
            >
              {tr('clearExpiry')}{' '}
            </button>
          )}
          {current.version > 1 && !current.conflictNote && (
            <button
              disabled={mutation.pending}
              onClick={() => {
                if (confirm(tr('confirmRollback'))) void rollbackMemory(undefined, tr('previousVersion'))
              }}
            >
              <RotateCcw size={14} />
              {tr('previousVersion')}{' '}
            </button>
          )}
          {current.status !== 'conflicted' && (
            <button
              disabled={mutation.pending}
              onClick={() => act('/verify', { status: 'active' }, tr('verified'))}
            >
              {current.status === 'active' ? tr('verify') : tr('restore')}
            </button>
          )}
          {current.status === 'active' && (
            <button
              disabled={mutation.pending}
              onClick={() => act('/verify', { status: 'stale' }, tr('stale'))}
            >
              {tr('markStale')}{' '}
            </button>
          )}
          {current.status !== 'archived' && (
            <button
              className="danger"
              disabled={mutation.pending}
              onClick={() => {
                if (confirm(tr('archiveMemory', { name: current.title })))
                  void act('', undefined, tr('archived'))
              }}
            >
              {tr('archive')}{' '}
            </button>
          )}
        </div>
      )}
      {scope !== 'company' &&
        current.status === 'active' &&
        !current.audienceSessionId &&
        !detail.loading &&
        !detail.error && (
          <div className="row">
            <Select
              aria-label={tr('target')}
              value={promote}
              onChange={setPromote}
              options={[
                { value: '', label: tr('target') },
                { value: 'company', label: tr('company') },
                ...(scope === 'project'
                  ? departments.map((d) => ({ value: d.id, label: tr('department') + ' · ' + d.name }))
                  : []),
              ]}
            />
            <button
              disabled={!promote || mutation.pending}
              onClick={() => {
                if (confirm(tr('confirmShare')))
                  void act(
                    '/promote',
                    promote === 'company'
                      ? { targetScope: 'company' }
                      : { targetScope: 'department', targetDepartmentId: promote },
                    tr('sharedSuccess'),
                  )
              }}
            >
              {tr('promote')}{' '}
            </button>
          </div>
        )}
    </div>
  )
}
