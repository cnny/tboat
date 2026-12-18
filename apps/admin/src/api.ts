import type {
  AgentKind,
  ApproveMemberRequest,
  CreateDepartmentRequest,
  CreateSkillRequest,
  CreateTeamInviteRequest,
  CreateTeamInviteResponse,
  Department,
  DisableMemberRequest,
  InviteTeamMemberRequest,
  MemberStatus,
  Node,
  RegisterRequest,
  RegisterResponse,
  RejectMemberRequest,
  ServerInfoResponse,
  SetupFirstAdminRequest,
  SetupResponse,
  Skill,
  SkillBlobCheckResponse,
  SkillBlobUploadResponse,
  SkillBundleDiffResponse,
  SkillBundleFile,
  SkillBundleFileMode,
  SkillBundleInspectZipResponse,
  SkillDependencySpec,
  SkillEnforcementMode,
  SkillScope,
  SkillSubSkillInfo,
  SkillVersion,
  TeamInvite,
  TeamMember,
  TeamSettingsResponse,
  UpdateDepartmentRequest,
  UpdateNodeSettingsRequest,
  UpdateTeamSettingsRequest,
} from '@tboat/protocol'
import { locale, tr, type MessageKey } from './i18n'
import { apiBase, getApiBase } from './base'
import { createContext, useCallback, useContext, useEffect, useState } from 'react'

export { apiBase, getApiBase }

export const AdminContext = createContext<{
  teamId: string
  userId: string
  role: 'admin' | 'owner'
  notify: (message: string) => void
} | null>(null)

export function useAdmin() {
  const value = useContext(AdminContext)
  if (!value) throw new Error(tr('chooseTeam'))
  return value
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
    readonly details?: Record<string, unknown>,
    readonly payload?: Record<string, unknown>,
  ) {
    super(message)
  }
}

export type AddTeamMemberResponse = {
  member: TeamMember
  createdNewUser?: boolean
  generatedPassword?: string
}

export type SkillVersionFilesResponse = {
  skillId: string
  version: number
  bundleHash: string | null
  fileCount: number
  totalSize: number
  containsScripts: boolean
  scriptCount: number
  subSkills: SkillSubSkillInfo[]
  requires: SkillDependencySpec[]
  files: SkillBundleFile[]
}

export type SkillVersionFileContentResponse = {
  path: string
  sha256: string
  size: number
  mode: SkillBundleFileMode
  isExecutable: boolean
  isScript?: boolean
  mimeType?: string | null
  isBinary: boolean
  contentText?: string
  contentBase64?: string
}

export type UploadSkillBundleZipMetadata = {
  slug?: string
  name?: string
  description?: string
  scope?: SkillScope
  departmentId?: string | null
  enforcementMode?: SkillEnforcementMode
  targetAgents?: AgentKind[]
  domains?: string[]
  tags?: string[]
  actions?: string[]
  publishImmediately?: boolean
  changeSummary?: string | null
}

export type CreateSkillPayload = Omit<
  CreateSkillRequest,
  'scope' | 'enforcementMode' | 'targetAgents' | 'publishImmediately'
> & {
  scope?: SkillScope
  enforcementMode?: SkillEnforcementMode
  targetAgents?: AgentKind[]
  publishImmediately?: boolean
}

const requestErrors: Record<string, MessageKey> = {
  account_not_found: 'unknownAccount',
  validation_error: 'invalidForm',
  project_slug_exists: 'duplicate',
  department_slug_exists: 'duplicate',
  project_git_remote_exists: 'duplicateRemote',
  invalid_credentials: 'errInvalidCredentials',
  membership_pending: 'errMembershipPending',
  membership_rejected: 'errMembershipRejected',
  account_disabled: 'errAccountDisabled',
  invalid_setup_token: 'errInvalidSetupToken',
  setup_token_expired: 'errSetupTokenExpired',
  already_initialized: 'errAlreadyInitialized',
  setup_not_allowed: 'errSetupNotAllowed',
  server_not_initialized: 'errServerNotInitialized',
  registration_disabled: 'errRegistrationDisabled',
  invite_required: 'errInviteRequired',
  invalid_invite_code: 'errInvalidInviteCode',
  invite_expired: 'errInviteExpired',
  email_domain_not_allowed: 'errEmailDomainNotAllowed',
  email_exists: 'errEmailExists',
  member_exists: 'errMemberExists',
  tenant_not_found: 'errTenantNotFound',
  tenant_suspended: 'errTenantSuspended',
  rate_limited: 'errRateLimited',
  last_owner: 'errLastOwner',
  invalid_company_code: 'errInvalidCompanyCode',
  bundle_validation_failed: 'errBundleValidationFailed',
  bundle_symlink_forbidden: 'errBundleSymlinkForbidden',
  bundle_zip_bomb_detected: 'errBundleZipBombDetected',
  bundle_blob_missing: 'errBundleBlobMissing',
  bundle_hash_mismatch: 'errBundleHashMismatch',
  secret_scan_failed: 'errSecretScanFailed',
  skill_dependency_cycle: 'errSkillDependencyCycle',
  skill_dependency_scope_mismatch: 'errSkillDependencyScopeMismatch',
  skill_dependency_unsatisfied: 'errSkillDependencyUnsatisfied',
  direct_publish_requires_review: 'errDirectPublishRequiresReview',
  separate_reviewer_required: 'errSeparateReviewerRequired',
  script_blob_blocked_by_policy: 'errScriptBlobBlocked',
}

async function parseApiResponse<T>(response: Response, path: string): Promise<T> {
  if (!response.ok) {
    if (response.status === 401 && !path.startsWith('/auth/') && path !== '/server-info') {
      window.dispatchEvent(new Event('tboat:expired'))
    }
    const error = (await response.json().catch(() => null)) as Record<string, unknown> | null
    const code = typeof error?.error === 'string' ? error.error : undefined
    const details =
      error?.details && typeof error.details === 'object'
        ? (error.details as Record<string, unknown>)
        : undefined
    const localKey = code ? requestErrors[code] : undefined
    const rawMessage = typeof error?.message === 'string' ? error.message : ''
    let message = localKey ? tr(localKey) : rawMessage
    if (code === 'membership_pending' && typeof details?.companyName === 'string' && details.companyName) {
      message = tr('errMembershipPendingCompany', { company: details.companyName })
    } else if (code === 'skill_dependency_cycle' && Array.isArray(error?.cycle) && error.cycle.length > 0) {
      message = `${tr('errSkillDependencyCycle')} (${error.cycle.map(String).join(' → ')})`
    } else if (code === 'secret_scan_failed' && Array.isArray(error?.findings) && error.findings.length > 0) {
      const first = error.findings[0] as { filePath?: string; line?: number; label?: string }
      const loc = first?.filePath ? `${first.filePath}${first.line ? `:${first.line}` : ''}` : ''
      const extra = [loc, first?.label].filter(Boolean).join(' — ')
      if (extra) message = `${tr('errSecretScanFailed')} (${extra})`
    } else if (code === 'bundle_validation_failed') {
      const firstIssue =
        Array.isArray(error?.issues) && error.issues.length > 0
          ? (error.issues[0] as { path?: string; message?: string })
          : undefined
      const invalidRequiresDetail =
        Array.isArray(error?.invalidRequires) && error.invalidRequires.length > 0
          ? error.invalidRequires.map(String).join(', ')
          : ''
      const detail = firstIssue?.message || firstIssue?.path || rawMessage || invalidRequiresDetail
      if (detail) message = `${tr('errBundleValidationFailed')} (${detail})`
    } else if (
      (code === 'skill_dependency_scope_mismatch' || code === 'skill_dependency_unsatisfied') &&
      rawMessage
    ) {
      message = `${tr(localKey!)} (${rawMessage})`
    }
    throw new ApiError(response.status, message || tr('connection'), code, details, error ?? undefined)
  }
  return response.status === 204 ? (undefined as T) : response.json()
}

function toBinaryBody(data: File | Blob | Uint8Array, contentType: string): Blob {
  if (data instanceof Blob) return data
  const copy = new Uint8Array(data.byteLength)
  copy.set(data)
  return new Blob([copy], { type: contentType })
}

export async function api<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const response = await fetch(apiBase + path, {
    method,
    credentials: 'same-origin',
    headers: {
      'Accept-Language': locale,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  }).catch(() => {
    throw new ApiError(0, tr('connection'))
  })
  return parseApiResponse<T>(response, path)
}

async function apiBinary<T>(
  path: string,
  method: 'POST' | 'PUT',
  data: File | Blob | Uint8Array,
  contentType: string,
): Promise<T> {
  const response = await fetch(apiBase + path, {
    method,
    credentials: 'same-origin',
    headers: {
      'Accept-Language': locale,
      'Content-Type': contentType,
    },
    body: toBinaryBody(data, contentType),
  }).catch(() => {
    throw new ApiError(0, tr('connection'))
  })
  return parseApiResponse<T>(response, path)
}

export function getServerInfo(): Promise<ServerInfoResponse> {
  return api<ServerInfoResponse>('/server-info')
}

export function setupFirstAdmin(body: SetupFirstAdminRequest): Promise<SetupResponse> {
  return api<SetupResponse>('/auth/setup', 'POST', body)
}

export function registerAccount(body: RegisterRequest): Promise<RegisterResponse> {
  return api<RegisterResponse>('/auth/register', 'POST', body)
}

export function listTeamMembers(
  teamId: string,
  status?: MemberStatus | 'all',
): Promise<{ members: TeamMember[] }> {
  const query = status ? '?status=' + encodeURIComponent(status) : ''
  return api<{ members: TeamMember[] }>('/teams/' + teamId + '/members' + query)
}

export function addTeamMember(
  teamId: string,
  body: InviteTeamMemberRequest,
): Promise<AddTeamMemberResponse> {
  return api<AddTeamMemberResponse>('/teams/' + teamId + '/members', 'POST', body)
}

export function approveTeamMember(
  teamId: string,
  userId: string,
  body: ApproveMemberRequest = {},
): Promise<{ member: TeamMember }> {
  return api<{ member: TeamMember }>('/teams/' + teamId + '/members/' + userId + '/approve', 'POST', body)
}

export function rejectTeamMember(
  teamId: string,
  userId: string,
  body: RejectMemberRequest = {},
): Promise<{ member: TeamMember }> {
  return api<{ member: TeamMember }>('/teams/' + teamId + '/members/' + userId + '/reject', 'POST', body)
}

export function disableTeamMember(
  teamId: string,
  userId: string,
  body: DisableMemberRequest = {},
): Promise<{ member: TeamMember }> {
  return api<{ member: TeamMember }>('/teams/' + teamId + '/members/' + userId + '/disable', 'POST', body)
}

export function enableTeamMember(teamId: string, userId: string): Promise<{ member: TeamMember }> {
  return api<{ member: TeamMember }>('/teams/' + teamId + '/members/' + userId + '/enable', 'POST', {})
}

export function listTeamInvites(teamId: string): Promise<{ invites: TeamInvite[] }> {
  return api<{ invites: TeamInvite[] }>('/teams/' + teamId + '/invites')
}

export function createTeamInvite(
  teamId: string,
  body: CreateTeamInviteRequest,
): Promise<CreateTeamInviteResponse> {
  return api<CreateTeamInviteResponse>('/teams/' + teamId + '/invites', 'POST', body)
}

export function revokeTeamInvite(teamId: string, inviteId: string): Promise<{ ok: true }> {
  return api<{ ok: true }>('/teams/' + teamId + '/invites/' + inviteId, 'DELETE')
}

export async function checkSkillBlobs(
  teamId: string,
  hashes: string[],
): Promise<SkillBlobCheckResponse> {
  const unique = [...new Set(hashes.map((h) => h.toLowerCase()))]
  if (unique.length === 0) return { existing: [], missing: [] }
  const existing: string[] = []
  const missing: string[] = []
  for (let i = 0; i < unique.length; i += 200) {
    const chunk = unique.slice(i, i + 200)
    const res = await api<SkillBlobCheckResponse>('/skills/blobs/check', 'POST', {
      teamId,
      hashes: chunk,
    })
    existing.push(...res.existing)
    missing.push(...res.missing)
  }
  return { existing, missing }
}

export function uploadSkillBlob(
  teamId: string,
  sha256: string,
  data: File | Blob | Uint8Array,
): Promise<SkillBlobUploadResponse> {
  const path =
    '/skills/blobs/' + encodeURIComponent(sha256.toLowerCase()) + '?teamId=' + encodeURIComponent(teamId)
  return apiBinary<SkillBlobUploadResponse>(path, 'PUT', data, 'application/octet-stream')
}

export function inspectSkillBundleZip(
  teamId: string,
  zipData: File | Blob | Uint8Array,
): Promise<SkillBundleInspectZipResponse> {
  const path = '/skills/bundles/inspect-zip?teamId=' + encodeURIComponent(teamId)
  return apiBinary<SkillBundleInspectZipResponse>(path, 'POST', zipData, 'application/zip')
}

export function uploadSkillBundleZip(
  teamId: string,
  zipData: File | Blob | Uint8Array,
  metadata?: UploadSkillBundleZipMetadata,
): Promise<{ skill: Skill; version: SkillVersion }> {
  const query = new URLSearchParams({ teamId })
  if (metadata?.slug) query.set('slug', metadata.slug)
  if (metadata?.name) query.set('name', metadata.name)
  if (metadata?.description) query.set('description', metadata.description)
  if (metadata?.scope) query.set('scope', metadata.scope)
  if (metadata?.departmentId) query.set('departmentId', metadata.departmentId)
  if (metadata?.enforcementMode) query.set('enforcementMode', metadata.enforcementMode)
  if (metadata?.publishImmediately !== undefined) {
    query.set('publishImmediately', String(metadata.publishImmediately))
  }
  if (metadata?.targetAgents?.length) {
    query.set('targetAgents', metadata.targetAgents.join(','))
  }
  if (metadata?.changeSummary) {
    query.set('changeSummary', metadata.changeSummary)
  }
  return apiBinary<{ skill: Skill; version: SkillVersion }>(
    '/skills/bundles/upload-zip?' + query.toString(),
    'POST',
    zipData,
    'application/zip',
  )
}

export function createSkill(
  teamId: string,
  body: CreateSkillPayload,
): Promise<{ skill: Skill; version: SkillVersion }> {
  return api<{ skill: Skill; version: SkillVersion }>(
    '/skills?teamId=' + encodeURIComponent(teamId),
    'POST',
    body,
  )
}

export function getSkillVersionFiles(
  skillId: string,
  version: number,
  teamId: string,
  options?: { manage?: boolean },
): Promise<SkillVersionFilesResponse> {
  const query = new URLSearchParams({ teamId })
  if (options?.manage !== false) query.set('manage', '1')
  return api<SkillVersionFilesResponse>(
    '/skills/' + encodeURIComponent(skillId) + '/versions/' + version + '/files?' + query.toString(),
  )
}

export function getSkillVersionFileContent(
  skillId: string,
  version: number,
  filePath: string,
  teamId: string,
  options?: { manage?: boolean },
): Promise<SkillVersionFileContentResponse> {
  const encodedPath = filePath
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/')
  const query = new URLSearchParams({ teamId })
  if (options?.manage !== false) query.set('manage', '1')
  return api<SkillVersionFileContentResponse>(
    '/skills/' +
      encodeURIComponent(skillId) +
      '/versions/' +
      version +
      '/files/' +
      encodedPath +
      '?' +
      query.toString(),
  )
}

export function getSkillDiff(
  skillId: string,
  teamId: string,
  options?: { from?: number; to?: number; manage?: boolean },
): Promise<SkillBundleDiffResponse> {
  const query = new URLSearchParams({ teamId })
  if (options?.from !== undefined) query.set('from', String(options.from))
  if (options?.to !== undefined) query.set('to', String(options.to))
  if (options?.manage !== false) query.set('manage', '1')
  return api<SkillBundleDiffResponse>(
    '/skills/' + encodeURIComponent(skillId) + '/diff?' + query.toString(),
  )
}

export function updateTeamSettings(
  teamId: string,
  body: UpdateTeamSettingsRequest,
): Promise<TeamSettingsResponse> {
  return api<TeamSettingsResponse>('/teams/' + encodeURIComponent(teamId) + '/settings', 'PATCH', body)
}

export function createDepartment(
  teamId: string,
  body: CreateDepartmentRequest,
): Promise<{ department: Department }> {
  return api<{ department: Department }>(
    '/teams/' + encodeURIComponent(teamId) + '/departments',
    'POST',
    body,
  )
}

export function updateDepartment(
  departmentId: string,
  body: UpdateDepartmentRequest,
): Promise<{ department: Department }> {
  return api<{ department: Department }>(
    '/departments/' + encodeURIComponent(departmentId),
    'PATCH',
    body,
  )
}

export function updateNode(
  teamId: string,
  nodeId: string,
  body: UpdateNodeSettingsRequest,
): Promise<{ node: Node }> {
  return api<{ node: Node }>(
    '/teams/' + encodeURIComponent(teamId) + '/nodes/' + encodeURIComponent(nodeId),
    'PATCH',
    body,
  )
}

export function useData<T>(path: string | null) {
  const [version, setVersion] = useState(0)
  const reload = useCallback(() => setVersion((v) => v + 1), [])
  const [state, setState] = useState<{ key: string | null; data?: T; error: string; loading: boolean }>({
    key: null,
    error: '',
    loading: false,
  })
  useEffect(() => {
    if (!path) return
    let active = true
    setState((s) => ({ key: path, data: s.key === path ? s.data : undefined, error: '', loading: true }))
    api<T>(path).then(
      (data) => {
        if (active) setState({ key: path, data, error: '', loading: false })
      },
      (err) => {
        if (active) setState({ key: path, error: err.message, loading: false })
      },
    )
    return () => {
      active = false
    }
  }, [path, version])
  return {
    data: path && state.key === path ? state.data : undefined,
    loading: !!path && (state.key !== path || state.loading),
    error: path && state.key === path ? state.error : '',
    reload,
  }
}

export function useMutation() {
  const { notify } = useAdmin()
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const clearError = useCallback(() => setError(''), [])
  const run = async (operation: () => Promise<unknown>, success?: string) => {
    if (pending) return false
    setError('')
    setPending(true)
    try {
      await operation()
      if (success) notify(success)
      return true
    } catch (e) {
      setError(e instanceof Error ? e.message : tr('failed'))
      return false
    } finally {
      setPending(false)
    }
  }
  return { run, pending, error, clearError }
}
