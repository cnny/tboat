import { Select } from './Select'
import { tr, type MessageKey, number } from './i18n'
import { useEffect, useState, type FormEvent, type ReactNode } from 'react'
import { Copy, KeyRound, Plus, Search } from 'lucide-react'
import type {
  CreateTeamInviteResponse,
  Department,
  DepartmentDetailResponse,
  DepartmentListResponse,
  MemberStatus,
  Node,
  RegistrationPolicy,
  SkillSyncPolicyMode,
  TeamInvite,
  TeamMember,
  TeamRole,
  TeamSettingsResponse,
  TeamSkillSyncMode,
  UpdateTeamSettingsRequest,
} from '@tboat/protocol'
import {
  addTeamMember,
  api,
  approveTeamMember,
  createDepartment,
  createTeamInvite,
  disableTeamMember,
  enableTeamMember,
  rejectTeamMember,
  revokeTeamInvite,
  updateDepartment,
  updateNode,
  updateTeamSettings,
  useAdmin,
  useData,
  useMutation,
} from './api'
import { Loading, Empty, ErrorMessage, formatTime, Modal } from './ui'

const roles = (): Record<TeamRole, string> => ({
  owner: tr('owner'),
  admin: tr('admin'),
  member: tr('member'),
  viewer: tr('viewer'),
})
const read = (f: FormData, key: string) => String(f.get(key) ?? '').trim()

const memberStatusLabels = (): Record<MemberStatus, string> => ({
  active: tr('memberStatusActive'),
  pending: tr('memberStatusPending'),
  disabled: tr('memberStatusDisabled'),
  rejected: tr('memberStatusRejected'),
})

const syncPolicyLabels = (): Record<SkillSyncPolicyMode, string> => ({
  inherit: tr('skillSyncModeInherit'),
  full: tr('skillSyncModeFull'),
  docs_only: tr('skillSyncModeDocsOnly'),
})

const syncPolicyOptions = (): { value: SkillSyncPolicyMode; label: string; description: string }[] => [
  {
    value: 'inherit',
    label: tr('skillSyncModeInherit'),
    description: tr('skillSyncModeInheritHint'),
  },
  {
    value: 'full',
    label: tr('skillSyncModeFull'),
    description: tr('skillSyncModeFullHint'),
  },
  {
    value: 'docs_only',
    label: tr('skillSyncModeDocsOnly'),
    description: tr('skillSyncModeDocsOnlyHint'),
  },
]

function Table({
  headers,
  children,
  empty,
  loading,
  emptyText,
}: {
  headers: string[]
  children: ReactNode
  empty: boolean
  loading?: boolean
  emptyText?: string
}) {
  if (loading) return <Loading />
  if (empty) return <Empty text={emptyText ?? tr('empty')} />
  return (
    <div className="panel table-wrap">
      <table className="records">
        <thead>
          <tr>
            {headers.map((t) => (
              <th key={t}>{t}</th>
            ))}
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  )
}

type MembersTab = 'members' | 'pending' | 'invites'
type MemberFilterStatus = MemberStatus | 'all'
type AssignableRole = 'admin' | 'member' | 'viewer'

function inviteStatus(inv: TeamInvite): { status: string; label: string } {
  if (inv.revokedAt) return { status: 'revoked', label: tr('inviteRevoked') }
  if (new Date(inv.expiresAt).getTime() <= Date.now()) return { status: 'expired', label: tr('expired') }
  if (inv.usedCount >= inv.maxUses) return { status: 'exhausted', label: tr('inviteExhausted') }
  return { status: 'active', label: tr('memberStatusActive') }
}

function Members() {
  const { teamId, role, userId, notify } = useAdmin()
  const basePath = '/teams/' + teamId + '/members'
  const [tab, setTab] = useState<MembersTab>('members')
  const [statusFilter, setStatusFilter] = useState<MemberFilterStatus>('all')
  const list = useData<{ members: TeamMember[] }>(basePath + '?status=' + encodeURIComponent(statusFilter))
  const pendingList = useData<{ members: TeamMember[] }>(basePath + '?status=pending')
  const invitesList = useData<{ invites: TeamInvite[] }>(
    tab === 'invites' ? '/teams/' + teamId + '/invites' : null,
  )
  const departments = useData<DepartmentListResponse>('/teams/' + teamId + '/departments')

  const [search, filter] = useState('')
  const [adding, add] = useState(false)
  const [existing, setExisting] = useState(false)
  const [addFormError, setAddFormError] = useState('')
  const [generatedSecret, setGeneratedSecret] = useState<{
    displayName: string
    email: string
    password: string
  } | null>(null)

  const [approving, setApproving] = useState<TeamMember | null>(null)
  const [approveRole, setApproveRole] = useState<AssignableRole>('member')
  const [approveDeptIds, setApproveDeptIds] = useState<string[]>([])

  const [rejecting, setRejecting] = useState<TeamMember | null>(null)
  const [rejectReason, setRejectReason] = useState('')

  const [creatingInvite, setCreatingInvite] = useState(false)
  const [inviteEmail, setInviteEmail] = useState('')
  const [inviteRole, setInviteRole] = useState<AssignableRole>('member')
  const [inviteMaxUses, setInviteMaxUses] = useState('1')
  const [inviteExpiresHours, setInviteExpiresHours] = useState('72')
  const [inviteRequireApproval, setInviteRequireApproval] = useState(false)
  const [createdInvite, setCreatedInvite] = useState<CreateTeamInviteResponse | null>(null)

  const m = useMutation()

  const available = (Object.keys(roles()) as TeamRole[]).filter((r) => r !== 'owner' || role === 'owner')
  const roleOptions = available.map((value) => ({ value, label: roles()[value] }))
  const assignableRoleOptions: { value: AssignableRole; label: string }[] = (
    ['member', 'admin', 'viewer'] as AssignableRole[]
  ).map((value) => ({ value, label: roles()[value] }))

  const statusLabels = memberStatusLabels()
  const pendingMembers = pendingList.data?.members ?? []
  const pendingCount = pendingMembers.length

  const rows =
    list.data?.members.filter((u) =>
      (u.email + ' ' + u.displayName + ' ' + (u.joinNote ?? ''))
        .toLowerCase()
        .includes(search.trim().toLowerCase()),
    ) ?? []

  function reloadMembers() {
    list.reload()
    pendingList.reload()
  }

  function openApprove(u: TeamMember) {
    m.clearError()
    setApproving(u)
    setApproveRole(u.role === 'admin' || u.role === 'viewer' ? u.role : 'member')
    setApproveDeptIds([])
  }

  function openReject(u: TeamMember) {
    m.clearError()
    setRejecting(u)
    setRejectReason('')
  }

  function toggleApproveDept(id: string) {
    setApproveDeptIds((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]))
  }

  async function submitApprove(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (!approving) return
    if (
      await m.run(
        () =>
          approveTeamMember(teamId, approving.userId, {
            role: approveRole,
            ...(approveDeptIds.length ? { departmentIds: approveDeptIds } : {}),
          }),
        tr('approved'),
      )
    ) {
      setApproving(null)
      reloadMembers()
    }
  }

  async function submitReject(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (!rejecting) return
    const reason = rejectReason.trim()
    if (
      await m.run(
        () => rejectTeamMember(teamId, rejecting.userId, reason ? { reason } : {}),
        tr('memberRejected'),
      )
    ) {
      setRejecting(null)
      reloadMembers()
    }
  }

  async function handleDisable(u: TeamMember) {
    if (!window.confirm(tr('confirmDisableMember', { name: u.displayName }))) return
    if (await m.run(() => disableTeamMember(teamId, u.userId), tr('memberDisabled'))) {
      reloadMembers()
    }
  }

  async function handleEnable(u: TeamMember) {
    if (!window.confirm(tr('confirmEnableMember', { name: u.displayName }))) return
    if (await m.run(() => enableTeamMember(teamId, u.userId), tr('memberEnabled'))) {
      reloadMembers()
    }
  }

  async function createManualMember(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    setAddFormError('')
    const f = new FormData(e.currentTarget)
    const email = read(f, 'email')
    const displayName = read(f, 'displayName')
    const rawPassword = String(f.get('password') ?? '')
    const memberRole = (f.get('role') as TeamRole) || 'member'

    if (!existing) {
      if (displayName.length < 2) {
        setAddFormError(tr('errDisplayNameMin'))
        return
      }
      if (rawPassword.length > 0 && rawPassword.length < 6) {
        setAddFormError(tr('errPasswordMin'))
        return
      }
    }

    let createdPassword: string | undefined
    let createdMember: TeamMember | undefined
    if (
      await m.run(async () => {
        const res = await addTeamMember(teamId, {
          email,
          role: memberRole,
          existingOnly: existing,
          ...(existing
            ? {}
            : {
                displayName,
                ...(rawPassword ? { password: rawPassword } : {}),
              }),
        })
        createdMember = res.member
        createdPassword = res.generatedPassword
      }, tr('added'))
    ) {
      reloadMembers()
      add(false)
      if (createdPassword && createdMember) {
        setGeneratedSecret({
          displayName: createdMember.displayName,
          email: createdMember.email,
          password: createdPassword,
        })
      }
    }
  }

  async function change(u: TeamMember, next?: TeamRole) {
    const title = next
      ? tr('changeRole', { name: u.displayName, role: roles()[next] })
      : tr('removeMember', { name: u.displayName })
    if (!window.confirm(title)) return
    if (
      await m.run(
        () => api(basePath + '/' + u.userId, next ? 'PATCH' : 'DELETE', next ? { role: next } : undefined),
        next ? tr('updated') : tr('removed'),
      )
    )
      reloadMembers()
  }

  async function submitCreateInvite(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const cleanEmail = inviteEmail.trim()
    const parsedMaxUses = Math.min(100, Math.max(1, Number.parseInt(inviteMaxUses, 10) || 1))
    const parsedExpiry = Math.min(720, Math.max(1, Number.parseInt(inviteExpiresHours, 10) || 72))
    let created: CreateTeamInviteResponse | undefined
    if (
      await m.run(async () => {
        created = await createTeamInvite(teamId, {
          ...(cleanEmail ? { email: cleanEmail } : {}),
          role: inviteRole,
          maxUses: cleanEmail ? 1 : parsedMaxUses,
          expiresInHours: parsedExpiry,
          requireApproval: inviteRequireApproval,
        })
      }, tr('inviteCreated'))
    ) {
      setCreatingInvite(false)
      invitesList.reload()
      if (created) setCreatedInvite(created)
    }
  }

  async function handleRevokeInvite(inv: TeamInvite) {
    if (!window.confirm(tr('confirmRevokeInvite', { code: inv.codePreview }))) return
    if (await m.run(() => revokeTeamInvite(teamId, inv.id), tr('revoked'))) {
      invitesList.reload()
    }
  }

  async function copyText(text: string) {
    try {
      await navigator.clipboard.writeText(text)
      notify(tr('copied'))
    } catch {
      // Fallback: user can select text directly in the readonly input.
    }
  }

  const modalOpen = adding || Boolean(approving) || Boolean(rejecting) || creatingInvite

  return (
    <div className="stack">
      <div className="toolbar">
        <div className="segments" role="group" aria-label={tr('members')}>
          <button
            type="button"
            aria-pressed={tab === 'members'}
            onClick={() => setTab('members')}
          >
            {tr('membersTab')}
          </button>
          <button
            type="button"
            aria-pressed={tab === 'pending'}
            onClick={() => setTab('pending')}
          >
            {tr('pendingApprovals')}
            {pendingCount > 0 && (
              <span className="badge tab-count" data-status="pending">
                {number(pendingCount)}
              </span>
            )}
          </button>
          <button
            type="button"
            aria-pressed={tab === 'invites'}
            onClick={() => setTab('invites')}
          >
            {tr('invitesTab')}
          </button>
        </div>

        {tab === 'members' && (
          <div className="row">
            <label className="find">
              <Search size={16} />
              <input
                placeholder={tr('searchMember')}
                aria-label={tr('searchMember')}
                value={search}
                onChange={(e) => filter(e.target.value)}
              />
            </label>
            <Select
              aria-label={tr('status')}
              value={statusFilter}
              onChange={(next) => setStatusFilter(next as MemberFilterStatus)}
              options={[
                { value: 'all', label: tr('allStatuses') },
                { value: 'active', label: statusLabels.active },
                { value: 'pending', label: statusLabels.pending },
                { value: 'disabled', label: statusLabels.disabled },
                { value: 'rejected', label: statusLabels.rejected },
              ]}
            />
            <button
              className="primary"
              onClick={() => {
                m.clearError()
                setAddFormError('')
                setExisting(false)
                add(true)
              }}
            >
              <Plus size={16} />
              {tr('addMember')}{' '}
            </button>
          </div>
        )}

        {tab === 'pending' && (
          <div className="row">
            <span className="muted">
              {tr('pendingApprovals')} · {number(pendingCount)}
            </span>
            <button disabled={pendingList.loading} onClick={() => pendingList.reload()}>
              {tr('refresh')}
            </button>
          </div>
        )}

        {tab === 'invites' && (
          <div className="row">
            <button disabled={invitesList.loading} onClick={() => invitesList.reload()}>
              {tr('refresh')}
            </button>
            <button
              className="primary"
              onClick={() => {
                m.clearError()
                setInviteEmail('')
                setInviteRole('member')
                setInviteMaxUses('1')
                setInviteExpiresHours('72')
                setInviteRequireApproval(false)
                setCreatingInvite(true)
              }}
            >
              <Plus size={16} />
              {tr('createInvite')}{' '}
            </button>
          </div>
        )}
      </div>

      <ErrorMessage
        error={
          (tab === 'members'
            ? list.error
            : tab === 'pending'
              ? pendingList.error
              : invitesList.error) || (!modalOpen ? m.error : '')
        }
      />

      {tab === 'members' && (
        <Table
          loading={list.loading && !list.data}
          headers={[tr('member'), tr('email'), tr('role'), tr('status'), tr('joined'), tr('actions')]}
          empty={!rows.length}
        >
          {rows.map((u) => {
            const status = u.status ?? 'active'
            const editable = u.userId !== userId && (u.role !== 'owner' || role === 'owner')
            return (
              <tr key={u.userId}>
                <td>
                  <span className="avatar">{Array.from(u.displayName)[0]}</span>
                  <strong>{u.displayName}</strong>
                  {u.userId === userId && <span className="badge">{tr('me')}</span>}
                  {u.joinNote && <small className="member-note">{u.joinNote}</small>}
                </td>
                <td data-label={tr('email')}>{u.email}</td>
                <td data-label={tr('role')}>
                  {editable && status === 'active' ? (
                    <Select
                      disabled={m.pending}
                      aria-label={tr('role') + ' · ' + u.displayName}
                      value={u.role}
                      onChange={(next) => change(u, next as TeamRole)}
                      options={roleOptions}
                    />
                  ) : (
                    roles()[u.role]
                  )}
                </td>
                <td data-label={tr('status')}>
                  <span className="badge" data-status={status}>
                    {statusLabels[status]}
                  </span>
                </td>
                <td data-label={tr('joined')}>{formatTime(u.createdAt)}</td>
                <td>
                  {editable ? (
                    <div className="row">
                      {status === 'pending' && (
                        <>
                          <button className="primary" disabled={m.pending} onClick={() => openApprove(u)}>
                            {tr('approve')}
                          </button>
                          <button className="danger" disabled={m.pending} onClick={() => openReject(u)}>
                            {tr('rejectApplication')}
                          </button>
                        </>
                      )}
                      {status === 'active' && (
                        <>
                          <button disabled={m.pending} onClick={() => handleDisable(u)}>
                            {tr('disable')}
                          </button>
                          <button className="danger" disabled={m.pending} onClick={() => change(u)}>
                            {tr('remove')}
                          </button>
                        </>
                      )}
                      {status === 'disabled' && (
                        <>
                          <button className="primary" disabled={m.pending} onClick={() => handleEnable(u)}>
                            {tr('enable')}
                          </button>
                          <button className="danger" disabled={m.pending} onClick={() => change(u)}>
                            {tr('remove')}
                          </button>
                        </>
                      )}
                      {status === 'rejected' && (
                        <>
                          <button disabled={m.pending} onClick={() => openApprove(u)}>
                            {tr('approve')}
                          </button>
                          <button className="danger" disabled={m.pending} onClick={() => change(u)}>
                            {tr('remove')}
                          </button>
                        </>
                      )}
                    </div>
                  ) : (
                    '—'
                  )}
                </td>
              </tr>
            )
          })}
        </Table>
      )}

      {tab === 'pending' && (
        <Table
          loading={pendingList.loading && !pendingList.data}
          headers={[tr('member'), tr('email'), tr('note'), tr('appliedAt'), tr('actions')]}
          empty={!pendingMembers.length}
          emptyText={tr('noPendingApprovals')}
        >
          {pendingMembers.map((u) => (
            <tr key={u.userId}>
              <td>
                <span className="avatar">{Array.from(u.displayName)[0]}</span>
                <strong>{u.displayName}</strong>
                <span className="badge" data-status="pending">
                  {statusLabels.pending}
                </span>
              </td>
              <td data-label={tr('email')}>{u.email}</td>
              <td data-label={tr('note')} className="note-cell">
                {u.joinNote || <span className="muted">—</span>}
              </td>
              <td data-label={tr('appliedAt')}>{formatTime(u.createdAt)}</td>
              <td>
                <div className="row">
                  <button className="primary" disabled={m.pending} onClick={() => openApprove(u)}>
                    {tr('approve')}
                  </button>
                  <button className="danger" disabled={m.pending} onClick={() => openReject(u)}>
                    {tr('rejectApplication')}
                  </button>
                </div>
              </td>
            </tr>
          ))}
        </Table>
      )}

      {tab === 'invites' && (
        <Table
          loading={invitesList.loading && !invitesList.data}
          headers={[
            tr('inviteCode'),
            tr('email'),
            tr('role'),
            tr('inviteUses'),
            tr('inviteAdmission'),
            tr('status'),
            tr('expires'),
            tr('actions'),
          ]}
          empty={!invitesList.data?.invites.length}
          emptyText={tr('noInvites')}
        >
          {invitesList.data?.invites.map((inv) => {
            const st = inviteStatus(inv)
            return (
              <tr key={inv.id}>
                <td>
                  <code className="resource-id">
                    <bdi dir="ltr">{inv.codePreview}</bdi>
                  </code>
                </td>
                <td data-label={tr('email')}>
                  {inv.email || <span className="muted">{tr('inviteAnyEmail')}</span>}
                </td>
                <td data-label={tr('role')}>{roles()[inv.role]}</td>
                <td data-label={tr('inviteUses')}>
                  {number(inv.usedCount)} / {number(inv.maxUses)}
                </td>
                <td data-label={tr('inviteAdmission')}>
                  {inv.requireApproval ? tr('inviteNeedsApproval') : tr('inviteAutoActivate')}
                </td>
                <td data-label={tr('status')}>
                  <span className="badge" data-status={st.status}>
                    {st.label}
                  </span>
                </td>
                <td data-label={tr('expires')}>{formatTime(inv.expiresAt)}</td>
                <td>
                  {st.status === 'active' ? (
                    <button
                      className="danger"
                      disabled={m.pending}
                      onClick={() => handleRevokeInvite(inv)}
                    >
                      {tr('revoke')}
                    </button>
                  ) : (
                    '—'
                  )}
                </td>
              </tr>
            )
          })}
        </Table>
      )}

      {adding && (
        <Modal title={tr('addMember')} onClose={() => add(false)}>
          <form className="form-grid" onSubmit={createManualMember}>
            <div className="wide info-hint">
              <KeyRound size={15} />
              <span>{tr('addMemberPreferInvite')}</span>
            </div>
            <label className="wide">
              {tr('email')} <input type="email" name="email" required autoFocus />
            </label>
            <label className="check wide">
              <input
                type="checkbox"
                checked={existing}
                onChange={(e) => {
                  setExisting(e.target.checked)
                  setAddFormError('')
                }}
              />
              {tr('existing')}{' '}
            </label>
            {!existing && (
              <label>
                {tr('realName')}{' '}
                <input
                  name="displayName"
                  minLength={2}
                  maxLength={60}
                  placeholder={tr('realNamePlaceholder')}
                  required
                />
              </label>
            )}
            <label className={existing ? 'wide' : undefined}>
              {tr('role')} <Select name="role" defaultValue="member" options={roleOptions} />
            </label>
            {!existing && (
              <label className="wide">
                {tr('initialPassword')}{' '}
                <input
                  name="password"
                  type="password"
                  minLength={6}
                  maxLength={128}
                  autoComplete="new-password"
                  placeholder={tr('passwordAutoHint')}
                />
              </label>
            )}
            <div className="wide">
              <ErrorMessage error={addFormError || m.error} />
            </div>
            <button className="wide primary" disabled={m.pending}>
              {tr('add')}{' '}
            </button>
          </form>
        </Modal>
      )}

      {generatedSecret && (
        <Modal title={tr('generatedPasswordTitle')} onClose={() => setGeneratedSecret(null)}>
          <div className="stack">
            <div className="auth-status-card" data-tone="warn">
              <p>{tr('generatedPasswordHint', { name: generatedSecret.displayName })}</p>
              <dl className="auth-meta">
                <div>
                  <dt>{tr('realName')}</dt>
                  <dd>{generatedSecret.displayName}</dd>
                </div>
                <div>
                  <dt>{tr('email')}</dt>
                  <dd>{generatedSecret.email}</dd>
                </div>
              </dl>
            </div>
            <label>
              {tr('temporaryPassword')}
              <div className="copy-field">
                <input
                  dir="ltr"
                  className="mono-input"
                  readOnly
                  value={generatedSecret.password}
                  onFocus={(e) => e.target.select()}
                />
                <button type="button" onClick={() => copyText(generatedSecret.password)}>
                  <Copy size={14} />
                  {tr('copy')}
                </button>
              </div>
            </label>
            <div className="row" style={{ justifyContent: 'flex-end' }}>
              <button type="button" className="primary" onClick={() => setGeneratedSecret(null)}>
                {tr('doneAction')}
              </button>
            </div>
          </div>
        </Modal>
      )}

      {approving && (
        <Modal title={tr('approveMemberTitle')} onClose={() => setApproving(null)}>
          <form className="stack" onSubmit={submitApprove}>
            <div className="auth-status-card" data-tone="info">
              <dl className="auth-meta">
                <div>
                  <dt>{tr('realName')}</dt>
                  <dd>{approving.displayName}</dd>
                </div>
                <div>
                  <dt>{tr('email')}</dt>
                  <dd>{approving.email}</dd>
                </div>
                {approving.joinNote && (
                  <div>
                    <dt>{tr('note')}</dt>
                    <dd>{approving.joinNote}</dd>
                  </div>
                )}
              </dl>
            </div>
            <label>
              {tr('assignRole')}
              <Select
                value={approveRole}
                onChange={(next) => setApproveRole(next as AssignableRole)}
                options={assignableRoleOptions}
              />
            </label>
            {Boolean(departments.data?.departments.length) && (
              <fieldset className="term-assignment">
                <legend>{tr('assignDepts')}</legend>
                {departments.data!.departments.map((d) => (
                  <label className="check" key={d.id}>
                    <input
                      type="checkbox"
                      checked={approveDeptIds.includes(d.id)}
                      onChange={() => toggleApproveDept(d.id)}
                    />
                    <span>{d.name}</span>
                  </label>
                ))}
              </fieldset>
            )}
            <ErrorMessage error={m.error} />
            <div className="row" style={{ justifyContent: 'flex-end' }}>
              <button type="button" onClick={() => setApproving(null)}>
                {tr('cancel')}
              </button>
              <button type="submit" className="primary" disabled={m.pending}>
                {tr('confirmApprove')}
              </button>
            </div>
          </form>
        </Modal>
      )}

      {rejecting && (
        <Modal title={tr('rejectMemberTitle')} onClose={() => setRejecting(null)}>
          <form className="stack" onSubmit={submitReject}>
            <p className="muted">
              <strong>{rejecting.displayName}</strong> · {rejecting.email}
            </p>
            <label>
              {tr('rejectReason')}
              <textarea
                rows={3}
                maxLength={300}
                value={rejectReason}
                onChange={(e) => setRejectReason(e.target.value)}
                placeholder={tr('rejectMemberHint')}
              />
            </label>
            <ErrorMessage error={m.error} />
            <div className="row" style={{ justifyContent: 'flex-end' }}>
              <button type="button" onClick={() => setRejecting(null)}>
                {tr('cancel')}
              </button>
              <button type="submit" className="danger" disabled={m.pending}>
                {tr('confirmReject')}
              </button>
            </div>
          </form>
        </Modal>
      )}

      {creatingInvite && (
        <Modal title={tr('createInvite')} onClose={() => setCreatingInvite(false)}>
          <form className="form-grid" onSubmit={submitCreateInvite}>
            <label className="wide">
              {tr('inviteEmailLock')}
              <input
                type="email"
                value={inviteEmail}
                onChange={(e) => setInviteEmail(e.target.value)}
                placeholder="name@company.com"
                autoFocus
              />
              <small>{tr('inviteEmailLockHint')}</small>
            </label>
            <label>
              {tr('role')}
              <Select
                value={inviteRole}
                onChange={(next) => setInviteRole(next as AssignableRole)}
                options={assignableRoleOptions}
              />
            </label>
            <label>
              {tr('inviteExpiry')}
              <Select
                value={inviteExpiresHours}
                onChange={setInviteExpiresHours}
                options={[
                  { value: '24', label: tr('hours24') },
                  { value: '72', label: tr('days3') },
                  { value: '168', label: tr('days7') },
                  { value: '720', label: tr('days30') },
                ]}
              />
            </label>
            <label className="wide">
              {tr('inviteMaxUses')}
              <input
                type="number"
                min={1}
                max={100}
                disabled={Boolean(inviteEmail.trim())}
                value={inviteEmail.trim() ? '1' : inviteMaxUses}
                onChange={(e) => setInviteMaxUses(e.target.value)}
              />
            </label>
            <label className="check wide">
              <input
                type="checkbox"
                checked={inviteRequireApproval}
                onChange={(e) => setInviteRequireApproval(e.target.checked)}
              />
              {tr('inviteRequireApproval')}
            </label>
            <div className="wide">
              <ErrorMessage error={m.error} />
            </div>
            <button type="submit" className="wide primary" disabled={m.pending}>
              {tr('createInvite')}
            </button>
          </form>
        </Modal>
      )}

      {createdInvite && (
        <Modal title={tr('inviteOnceTitle')} onClose={() => setCreatedInvite(null)}>
          <div className="stack">
            <div className="auth-status-card" data-tone="warn">
              <p>{tr('inviteOnceHint')}</p>
            </div>
            <label>
              {tr('inviteLink')}
              <div className="copy-field">
                <input
                  dir="ltr"
                  className="mono-input"
                  readOnly
                  value={createdInvite.inviteUrl}
                  onFocus={(e) => e.target.select()}
                />
                <button type="button" className="primary" onClick={() => copyText(createdInvite.inviteUrl)}>
                  <Copy size={14} />
                  {tr('copy')}
                </button>
              </div>
            </label>
            <label>
              {tr('inviteCodeLabel')}
              <div className="copy-field">
                <input
                  dir="ltr"
                  className="mono-input"
                  readOnly
                  value={createdInvite.inviteCode}
                  onFocus={(e) => e.target.select()}
                />
                <button type="button" onClick={() => copyText(createdInvite.inviteCode)}>
                  <Copy size={14} />
                  {tr('copy')}
                </button>
              </div>
            </label>
            <div className="toolbar">
              <small>
                {roles()[createdInvite.invite.role]} · {tr('inviteUses')}: {number(createdInvite.invite.maxUses)} ·{' '}
                {tr('expires')}: {formatTime(createdInvite.invite.expiresAt)}
              </small>
              <button type="button" onClick={() => setCreatedInvite(null)}>
                {tr('doneAction')}
              </button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  )
}

function DepartmentMembers({ dept, changed }: { dept: Department; changed: () => void }) {
  const { teamId } = useAdmin()
  const path = '/departments/' + dept.id
  const detail = useData<DepartmentDetailResponse>(path)
  const team = useData<{ members: TeamMember[] }>('/teams/' + teamId + '/members')
  const m = useMutation()
  const ids = new Set(detail.data?.members.map((u) => u.userId))
  async function update(id: string, remove: boolean) {
    if (
      await m.run(() =>
        remove ? api(path + '/members/' + id, 'DELETE') : api(path + '/members', 'POST', { userIds: [id] }),
      )
    ) {
      detail.reload()
      changed()
    }
  }
  return (
    <div className="stack">
      <ErrorMessage error={detail.error || team.error || m.error} />
      {(team.loading || detail.loading) && !detail.data && <Loading />}
      {team.data &&
        detail.data &&
        team.data.members.map((u) => (
          <div className="toolbar" key={u.userId}>
            <div>
              <strong>{u.displayName}</strong>
              <small>{u.email}</small>
            </div>
            <button
              className={ids.has(u.userId) ? 'danger' : ''}
              disabled={m.pending || detail.loading}
              onClick={() => update(u.userId, ids.has(u.userId))}
            >
              {ids.has(u.userId) ? tr('leaveDept') : tr('joinDept')}
            </button>
          </div>
        ))}
    </div>
  )
}

function Departments() {
  const { teamId } = useAdmin()
  const path = '/teams/' + teamId + '/departments'
  const list = useData<DepartmentListResponse>(path)
  const [members, manage] = useState<Department | null>(null)
  const [editing, edit] = useState<Department | 'new' | null>(null)
  const dept = editing === 'new' ? null : editing
  const m = useMutation()
  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const f = new FormData(e.currentTarget)
    const payload = {
      name: read(f, 'name'),
      description: read(f, 'description') || null,
      skillSyncMode: (read(f, 'skillSyncMode') || 'inherit') as SkillSyncPolicyMode,
    }
    if (
      await m.run(
        () => (dept ? updateDepartment(dept.id, payload) : createDepartment(teamId, payload)),
        tr('saved'),
      )
    ) {
      list.reload()
      edit(null)
    }
  }
  async function remove(d: Department) {
    if (
      confirm(tr('deleteDept', { name: d.name })) &&
      (await m.run(() => api('/departments/' + d.id, 'DELETE'), tr('deleted')))
    )
      list.reload()
  }
  const syncLabels = syncPolicyLabels()
  return (
    <div className="stack">
      <div className="toolbar">
        <span className="muted">
          {tr('department')} · {number(list.data?.departments.length ?? 0)}
        </span>
        <button className="primary" onClick={() => edit('new')}>
          <Plus size={16} />
          {tr('newDept')}{' '}
        </button>
      </div>
      <ErrorMessage error={list.error || (!editing ? m.error : '')} />
      <Table
        loading={list.loading && !list.data}
        headers={[tr('department'), tr('description'), tr('skillSyncPolicyCol'), tr('people'), tr('actions')]}
        empty={!list.data?.departments.length}
      >
        {list.data?.departments.map((d) => {
          const mode: SkillSyncPolicyMode = d.skillSyncMode ?? 'inherit'
          return (
            <tr key={d.id}>
              <td>
                <strong>{d.name}</strong>
              </td>
              <td data-label={tr('description')}>{d.description || '—'}</td>
              <td data-label={tr('skillSyncPolicyCol')}>
                <span className={mode === 'docs_only' ? 'badge badge-warn' : 'badge'}>
                  {syncLabels[mode]}
                </span>
              </td>
              <td data-label={tr('people')}>{d.memberCount === undefined ? '—' : number(d.memberCount)}</td>
              <td>
                <div className="row">
                  <button onClick={() => manage(d)}>{tr('deptMembers')}</button>
                  <button onClick={() => edit(d)}>{tr('edit')}</button>
                  <button className="danger" onClick={() => remove(d)}>
                    {tr('delete')}{' '}
                  </button>
                </div>
              </td>
            </tr>
          )
        })}
      </Table>
      {members && (
        <Modal title={members.name + ' · ' + tr('deptMembers')} onClose={() => manage(null)}>
          <DepartmentMembers dept={members} changed={list.reload} />
        </Modal>
      )}
      {editing && (
        <Modal title={dept ? tr('editDept') : tr('newDept')} onClose={() => edit(null)}>
          <form className="stack" onSubmit={save}>
            <label>
              {tr('name')} <input name="name" maxLength={100} defaultValue={dept?.name} required autoFocus />
            </label>
            <label>
              {tr('description')}{' '}
              <textarea rows={3} maxLength={500} name="description" defaultValue={dept?.description ?? ''} />
            </label>
            <label>
              {tr('deptSkillSyncModeLabel')}
              <Select
                name="skillSyncMode"
                defaultValue={dept?.skillSyncMode ?? 'inherit'}
                options={syncPolicyOptions()}
              />
              <small className="setting-hint">{tr('deptSkillSyncModeHint')}</small>
            </label>
            <ErrorMessage error={m.error} />
            <button disabled={m.pending} className="primary">
              {tr('save')}{' '}
            </button>
          </form>
        </Modal>
      )}
    </div>
  )
}

const EMAIL_DOMAIN_RE = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/

function parseEmailDomains(raw: string): { valid: string[]; invalid: string[] } {
  const entries = [
    ...new Set(
      raw
        .split(/[\r\n,，;；\s]+/)
        .map((item) =>
          item
            .trim()
            .toLowerCase()
            .replace(/^[@.]+/, '')
            .replace(/\.+$/, ''),
        )
        .filter(Boolean),
    ),
  ]
  const valid: string[] = []
  const invalid: string[] = []
  for (const entry of entries) {
    if (EMAIL_DOMAIN_RE.test(entry)) {
      valid.push(entry)
    } else {
      invalid.push(entry)
    }
  }
  return { valid, invalid }
}

function Settings() {
  const { teamId } = useAdmin()
  const path = '/teams/' + teamId + '/settings'
  const config = useData<TeamSettingsResponse>(path)
  const m = useMutation()
  const settings = config.data?.settings
  const savedDomains = settings?.allowedEmailDomains ?? []
  const savedDomainsKey = savedDomains.join('\n')
  const [domainsText, setDomainsText] = useState('')
  useEffect(() => {
    setDomainsText(savedDomainsKey)
  }, [savedDomainsKey])
  const { valid: parsedDomains, invalid: invalidDomains } = parseEmailDomains(domainsText)
  const domainsDirty =
    Boolean(settings) &&
    (invalidDomains.length > 0 ||
      parsedDomains.length !== savedDomains.length ||
      parsedDomains.some((domain, index) => domain !== savedDomains[index]))

  const policyHints: Record<RegistrationPolicy, string> = {
    approval_required: tr('policyApprovalRequiredHint'),
    invite_only: tr('policyInviteOnlyHint'),
    open: tr('policyOpenHint'),
    disabled: tr('policyDisabledHint'),
  }
  const policyOptions: { value: RegistrationPolicy; label: string; description: string }[] = [
    {
      value: 'approval_required',
      label: tr('policyApprovalRequired'),
      description: policyHints.approval_required,
    },
    {
      value: 'invite_only',
      label: tr('policyInviteOnly'),
      description: policyHints.invite_only,
    },
    {
      value: 'open',
      label: tr('policyOpen'),
      description: policyHints.open,
    },
    {
      value: 'disabled',
      label: tr('policyDisabled'),
      description: policyHints.disabled,
    },
  ]

  async function patch(body: UpdateTeamSettingsRequest, message = tr('updated')) {
    if (await m.run(() => updateTeamSettings(teamId, body), message)) config.reload()
  }
  const teamSyncOptions: { value: TeamSkillSyncMode; label: string; description: string }[] = [
    {
      value: 'full',
      label: tr('skillSyncModeFull'),
      description: tr('skillSyncModeFullHint'),
    },
    {
      value: 'docs_only',
      label: tr('skillSyncModeDocsOnly'),
      description: tr('skillSyncModeDocsOnlyHint'),
    },
  ]
  const currentTeamSyncMode: TeamSkillSyncMode = settings?.skillSyncMode ?? 'full'
  async function saveDomains(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (invalidDomains.length) return
    await patch({ allowedEmailDomains: parsedDomains }, tr('saved'))
  }
  return (
    <div className="stack">
      <ErrorMessage error={config.error || m.error} />
      {config.loading && !settings && <Loading />}
      <section className="panel stack setting">
        <h2>{tr('registrationPolicySection')}</h2>
        {settings && (
          <div className="stack setting-body">
            <div className="setting-item">
              <label>
                {tr('registrationPolicyLabel')}
                <Select
                  className="setting-select"
                  disabled={m.pending || config.loading}
                  value={settings.registrationPolicy}
                  onChange={(next) => patch({ registrationPolicy: next as RegistrationPolicy })}
                  options={policyOptions}
                />
              </label>
              <small className="setting-hint">{policyHints[settings.registrationPolicy]}</small>
            </div>
            <div className="setting-item">
              <label className="check">
                <input
                  type="checkbox"
                  role="switch"
                  checked={settings.enforceEmailDomainForRegistration}
                  disabled={m.pending || config.loading}
                  onChange={(e) => patch({ enforceEmailDomainForRegistration: e.target.checked })}
                />
                {tr('enforceEmailDomain')}{' '}
              </label>
              <small className="setting-hint">{tr('enforceEmailDomainHint')}</small>
              {settings.enforceEmailDomainForRegistration && savedDomains.length === 0 && (
                <small className="setting-hint setting-warn">{tr('enforceEmailDomainEmptyWarn')}</small>
              )}
            </div>
            <form className="stack" onSubmit={saveDomains}>
              <label>
                {tr('domains')}{' '}
                <textarea
                  rows={3}
                  value={domainsText}
                  disabled={m.pending || config.loading}
                  placeholder={'company.com\ncorp.example.com'}
                  onChange={(e) => {
                    setDomainsText(e.target.value)
                  }}
                />
                <small>{tr('domainHintCombined')} </small>
              </label>
              <ErrorMessage
                error={invalidDomains.length ? tr('badDomain', { value: invalidDomains.join(', ') }) : ''}
              />
              <div className="row">
                <button
                  className="primary"
                  type="submit"
                  disabled={m.pending || config.loading || !domainsDirty || invalidDomains.length > 0}
                >
                  {tr('save')}{' '}
                </button>
              </div>
            </form>
          </div>
        )}
      </section>
      <section className="panel stack setting">
        <h2>{tr('workflowPermissions')}</h2>
        {settings && (
          <div className="stack setting-body">
            <label className="check">
              <input
                type="checkbox"
                role="switch"
                checked={settings.strictStageOwnership}
                disabled={m.pending || config.loading}
                onChange={(e) => patch({ strictStageOwnership: e.target.checked })}
              />
              {tr('strict')}{' '}
            </label>
          </div>
        )}
      </section>
      <section className="panel stack setting">
        <h2>{tr('governance')}</h2>
        {settings && (
          <div className="stack setting-body">
            <div className="setting-item">
              <label>
                {tr('skillSyncModeLabel')}
                <Select
                  className="setting-select"
                  disabled={m.pending || config.loading}
                  value={currentTeamSyncMode}
                  onChange={(next) => patch({ skillSyncMode: next as TeamSkillSyncMode })}
                  options={teamSyncOptions}
                />
              </label>
              <small
                className={
                  currentTeamSyncMode === 'docs_only'
                    ? 'setting-hint setting-warn'
                    : 'setting-hint'
                }
              >
                {currentTeamSyncMode === 'docs_only'
                  ? tr('skillSyncModeDocsOnlyHint')
                  : tr('skillSyncModeFullHint')}
              </small>
            </div>
            <div className="setting-item">
              <label className="check">
                <input
                  type="checkbox"
                  role="switch"
                  checked={settings.requireAdminReviewForScriptSkills ?? true}
                  disabled={m.pending || config.loading}
                  onChange={(e) => patch({ requireAdminReviewForScriptSkills: e.target.checked })}
                />
                {tr('scriptReviewSettingLabel')}{' '}
              </label>
              <small className="setting-hint">{tr('scriptReviewSettingHint')}</small>
            </div>
            <div className="setting-item">
              <label className="check">
                <input
                  type="checkbox"
                  role="switch"
                  checked={settings.requireSeparateScriptReviewer ?? false}
                  disabled={m.pending || config.loading}
                  onChange={(e) => patch({ requireSeparateScriptReviewer: e.target.checked })}
                />
                {tr('separateScriptReviewerLabel')}{' '}
              </label>
              <small className="setting-hint">{tr('separateScriptReviewerHint')}</small>
            </div>
            <div className="setting-item">
              <label className="check">
                <input
                  type="checkbox"
                  role="switch"
                  checked={settings.requireAdminReviewForCompanySkills}
                  disabled={m.pending || config.loading}
                  onChange={(e) => patch({ requireAdminReviewForCompanySkills: e.target.checked })}
                />
                {tr('reviewRequired')}{' '}
              </label>
              <small className="setting-hint">{tr('reviewHint')} </small>
            </div>
          </div>
        )}
      </section>
    </div>
  )
}

type Log = {
  id: string
  actorDisplayName: string | null
  actorNodeId: string | null
  action: string
  resourceType: string
  resourceId: string | null
  createdAt: string
}
const resources: Record<string, MessageKey> = {
  team: 'team',
  team_member: 'member',
  team_invite: 'auditInvite',
  node: 'node',
  node_registration_code: 'registration',
  department: 'department',
  project: 'project',
  requirement: 'requirement',
  requirement_template: 'template',
  sprint: 'sprint',
  memory: 'memories',
  skill: 'skills',
  knowledge_term: 'catalog',
}
const actions: Record<string, MessageKey> = {
  'team.bootstrap': 'created',
  'team.create': 'created',
  'team.settings_updated': 'settingsChanged',
  'team.member_added': 'added',
  'team.member_removed': 'removed',
  'team.member_role_updated': 'roleChanged',
  'team.member_approved': 'auditApproved',
  'team.member_rejected': 'rejected',
  'team.member_disabled': 'disabled',
  'team.member_enabled': 'auditEnabled',
  'team.member_registered': 'auditRegistered',
  'team.member_join_requested': 'auditJoinRequested',
  'team.invite_created': 'created',
  'team.invite_revoked': 'auditRevoked',
  'node.registration_code_created': 'created',
  'node.auto_connected': 'online',
  'node.registered': 'registeredNode',
  'node.updated': 'updated',
  'node.settings_updated': 'settingsChanged',
  'node.deleted': 'removed',
  'department.created': 'created',
  'department.updated': 'updated',
  'department.deleted': 'deleted',
  'department.members_added': 'added',
  'department.member_removed': 'removed',
  'project.created': 'created',
  'project.updated': 'updated',
  'project.deleted': 'deleted',
  'project.auto_resolved_created': 'created',
  'requirement.created': 'created',
  'requirement.updated': 'updated',
  'requirement.deleted': 'deleted',
  'requirement.stages_updated': 'updated',
  'requirement.stage_status_updated': 'updated',
  'requirement.requirement_canceled': 'canceled',
  'requirement.requirement_reopened': 'restored',
  'requirement_template.created': 'created',
  'requirement_template.updated': 'updated',
  'requirement_template.deleted': 'deleted',
  'sprint.created': 'created',
  'sprint.updated': 'updated',
  'sprint.deleted': 'deleted',
  'sprint.archived': 'archived',
  'sprint.restored': 'restored',
  'skill.draft_created': 'draftCreated',
  'skill.edge_draft_submitted': 'draftCreated',
  'skill.draft_withdrawn': 'withdrawn',
  'skill.published': 'published',
  'skill.created_and_published': 'published',
  'skill.version_published': 'published',
  'skill.version_rejected': 'rejected',
  'skill.deprecated': 'disabled',
  'skill.restored': 'restored',
  'skill.rolled_back': 'rolledBack',
  'skill.settings_updated': 'settingsChanged',
  'skill.labels_updated': 'updated',
  'memory.created': 'created',
  'memory.deleted': 'archived',
  'memory.updated': 'updated',
  'memory.upserted': 'saved',
  'memory.conflict_flagged': 'disputed',
  'memory.marked_stale': 'stale',
  'memory.rolled_back': 'rollback',
  'memory.verified': 'verified',
  'memory.promoted': 'sharedSuccess',
  'knowledge.term_post': 'created',
  'knowledge.term_patch': 'updated',
  'knowledge.term_delete': 'deleted',
}
function Operations({ audit }: { audit: boolean }) {
  const { teamId } = useAdmin()
  const path = '/teams/' + teamId
  const nodes = useData<{ nodes: Node[] }>(!audit ? path + '/nodes' : null)
  const logs = useData<{ logs: Log[] }>(audit ? path + '/audit-logs?limit=200' : null)
  const m = useMutation()
  const [registration, setRegistration] = useState<{
    cliCommand: string
    registrationCode: { expiresAt: string }
  }>()
  const [search, setSearch] = useState('')
  const needle = search.trim().toLowerCase()
  const rows = logs.data?.logs
    .map((log) => ({
      ...log,
      actionLabel: actions[log.action] ? tr(actions[log.action]) : log.action,
      resourceLabel: resources[log.resourceType] ? tr(resources[log.resourceType]) : log.resourceType,
    }))
    .filter((log) =>
      [
        log.actorDisplayName,
        log.actorNodeId,
        log.action,
        log.actionLabel,
        log.resourceType,
        log.resourceLabel,
        log.resourceId,
      ].some((v) => v?.toLowerCase().includes(needle)),
    )
  async function code() {
    await m.run(async () => {
      const data = await api<NonNullable<typeof registration>>(path + '/node-codes', 'POST', {
        kind: 'team_headless',
      })
      setRegistration(data)
    })
  }
  async function revoke(n: Node) {
    if (
      confirm(tr('removeNode', { name: n.name })) &&
      (await m.run(() => api(path + '/nodes/' + n.id, 'DELETE'), tr('removed')))
    )
      nodes.reload()
  }
  async function updateNodeSyncMode(n: Node, next: SkillSyncPolicyMode) {
    if (await m.run(() => updateNode(teamId, n.id, { skillSyncMode: next }), tr('updated'))) {
      nodes.reload()
    }
  }
  return (
    <div className="stack">
      <div className="toolbar">
        {audit ? (
          <label className="find">
            <Search size={16} />
            <input
              type="search"
              aria-label={tr('searchLogs')}
              placeholder={tr('searchLogs')}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </label>
        ) : (
          <span className="muted">
            {tr('registered')} · {number(nodes.data?.nodes.length ?? 0)}
          </span>
        )}
        <div className="row">
          {audit && <small>{tr('recent')}</small>}
          <button
            disabled={logs.loading || nodes.loading}
            onClick={() => (audit ? logs.reload() : nodes.reload())}
          >
            {tr('refresh')}
          </button>
          {!audit && (
            <button className="primary" onClick={code} disabled={m.pending}>
              {tr('generateCode')}{' '}
            </button>
          )}
        </div>
      </div>
      <ErrorMessage error={nodes.error || logs.error || m.error} />
      {audit ? (
        <Table
          loading={logs.loading && !logs.data}
          empty={!rows?.length}
          headers={[tr('time'), tr('actor'), tr('actions'), tr('resource'), tr('resourceId')]}
        >
          {rows?.map((l) => (
            <tr key={l.id}>
              <td>{formatTime(l.createdAt)}</td>
              <td data-label={tr('actor')}>{l.actorDisplayName || l.actorNodeId || tr('system')}</td>
              <td data-label={tr('actions')} title={l.action}>
                {l.actionLabel}
              </td>
              <td data-label={tr('resource')} title={l.resourceType}>
                {l.resourceLabel}
              </td>
              <td data-label={tr('resourceId')} className="resource-id">
                <bdi dir="ltr">{l.resourceId || '—'}</bdi>
              </td>
            </tr>
          ))}
        </Table>
      ) : (
        <Table
          loading={nodes.loading && !nodes.data}
          empty={!nodes.data?.nodes.length}
          headers={[
            tr('node'),
            tr('assignee'),
            tr('type'),
            tr('skillSyncPolicyCol'),
            tr('status'),
            tr('lastSeen'),
            tr('actions'),
          ]}
        >
          {nodes.data?.nodes.map((n) => (
            <tr key={n.id}>
              <td>
                {n.name}
                <small>{n.platform}</small>
              </td>
              <td data-label={tr('assignee')}>{n.ownerDisplayName || '—'}</td>
              <td data-label={tr('type')}>{n.kind === 'personal' ? tr('personal') : tr('shared')}</td>
              <td data-label={tr('skillSyncPolicyCol')} title={tr('nodeSkillSyncModeHint')}>
                <Select
                  aria-label={`${n.name} ${tr('skillSyncModeLabel')}`}
                  disabled={m.pending}
                  value={n.skillSyncMode ?? 'inherit'}
                  onChange={(next) => void updateNodeSyncMode(n, next as SkillSyncPolicyMode)}
                  options={syncPolicyOptions()}
                />
              </td>
              <td data-label={tr('status')}>
                <span className="badge" data-status={n.status}>
                  {{ online: tr('online'), offline: tr('offline'), degraded: tr('degraded') }[n.status]}
                </span>
              </td>
              <td data-label={tr('lastSeen')}>{formatTime(n.lastHeartbeatAt)}</td>
              <td>
                <button className="danger" disabled={m.pending} onClick={() => revoke(n)}>
                  {tr('unregister')}{' '}
                </button>
              </td>
            </tr>
          ))}
        </Table>
      )}
      {registration && (
        <Modal title={tr('registration')} onClose={() => setRegistration(undefined)}>
          <div className="stack">
            <label>
              {tr('command')}{' '}
              <textarea
                dir="ltr"
                readOnly
                rows={4}
                value={registration.cliCommand}
                onFocus={(e) => e.target.select()}
              />
            </label>
            <div className="toolbar">
              <small>
                {tr('expires')} · {formatTime(registration.registrationCode.expiresAt)}
              </small>
              <button
                className="primary"
                onClick={() =>
                  m
                    .run(() => navigator.clipboard.writeText(registration.cliCommand), tr('copied'))
                    .then((ok) => {
                      if (ok) setRegistration(undefined)
                    })
                }
              >
                {tr('copy')}
              </button>
            </div>
            <ErrorMessage error={m.error} />
          </div>
        </Modal>
      )}
    </div>
  )
}

export function Organization({ page }: { page: string }) {
  switch (page) {
    case 'members':
      return <Members />
    case 'departments':
      return <Departments />
    case 'settings':
      return <Settings />
    default:
      return <Operations audit={page === 'audit'} />
  }
}
