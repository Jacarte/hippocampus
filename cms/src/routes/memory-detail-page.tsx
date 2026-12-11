import { useState, useEffect, type FormEvent } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import { AdminTokenPrompt, AdminTokenStatus } from '../components/admin-token-prompt.tsx'
import { AgeStrip } from '../components/age-strip.tsx'
import { ConfirmDialog } from '../components/confirm-dialog.tsx'
import { CopyActionShell } from '../components/copy-action-shell.tsx'
import { ProjectTransferPanel } from '../components/project-transfer-panel.tsx'
import { TriageButton } from '../components/triage-button.tsx'
import { VisitStatusTag } from '../components/visit-status-tag.tsx'
import { EntityChips } from '../components/entity-chips.tsx'
import { SessionCopy } from '../components/session-tag.tsx'
import { Panel } from '../components/panel.tsx'
import { adminApi } from '../lib/api/admin.ts'
import { useAdminToken } from '../lib/admin-token.ts'
import { useMemorySaveToast } from '../lib/memory-save-toast.ts'
import { computeDecayDisplay, REFRESH_TOOLTIP } from '../lib/decay.ts'
import { formatDate, scopeLabel } from '../lib/format.ts'
import { anchorOf, memoryTypeOf, metadataWithType, withoutPinned } from '../lib/memory-metadata.ts'
import { describePinError, isAdminTokenRejected, readPinState } from '../lib/pin.ts'
import { PROJECT_SOURCE_LABEL, describeProjectError, projectChipOf, projectNameOf, scopeIdWithoutProject } from '../lib/project.ts'
import type { AdminMemoryDetail, PinDecision } from '../lib/api/types.ts'

/** Convert a metadata value to its string representation for editing. */
function metadataValueToString(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value
  return JSON.stringify(value, null, 2)
}

/** Parse a string value back to its typed representation for the API. */
function parseMetadataValue(raw: string): unknown {
  try {
    return JSON.parse(raw)
  } catch {
    return raw
  }
}

/** Format a metadata value for read-only display, truncating long strings. */
function formatMetadataDisplay(value: unknown): string {
  if (value === null || value === undefined) return '\u2014'
  if (typeof value === 'string') return value.length > 80 ? value.slice(0, 80) + '\u2026' : value
  return JSON.stringify(value)
}

/** Metadata key owned by the pin endpoint. */
const PINNED_KEY = 'pinned'

/** Whether a stringified metadata value needs a textarea instead of a single-line input. */
function isLongFormValue(value: string): boolean {
  return value.length > 80 || value.startsWith('{') || value.startsWith('[')
}

/**
 * Detail and editor for one memory: content and metadata (editable), decay inputs and computed
 * values, the pin controls, and copy. The editor never sends `pinned`; the pin endpoint owns it.
 */
export function MemoryDetailPage() {
  const { memoryId } = useParams()
  if (!memoryId) return <p className="status-text">Memory not found</p>
  // Keyed by id so moving to another memory starts from a clean load state.
  return <MemoryDetailView key={memoryId} memoryId={memoryId} />
}

function MemoryDetailView({ memoryId }: { memoryId: string }) {
  const navigate = useNavigate()
  const showSaveToast = useMemorySaveToast()
  const [memory, setMemory] = useState<AdminMemoryDetail | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [editing, setEditing] = useState(false)
  const [editContent, setEditContent] = useState('')
  const [editMetadata, setEditMetadata] = useState<Record<string, string>>({})
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [deleteError, setDeleteError] = useState<string | null>(null)
  const [pinSaving, setPinSaving] = useState(false)
  const [pinError, setPinError] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [refreshError, setRefreshError] = useState<string | null>(null)
  const [renaming, setRenaming] = useState(false)
  const [renameDraft, setRenameDraft] = useState('')
  const [renameSaving, setRenameSaving] = useState(false)
  const [renameError, setRenameError] = useState<string | null>(null)
  const [resetting, setResetting] = useState(false)
  const [resetError, setResetError] = useState<string | null>(null)
  const adminToken = useAdminToken()

  useEffect(() => {
    let cancelled = false

    adminApi
      .getMemoryDetail(memoryId)
      .then((result) => {
        if (!cancelled) {
          setMemory(result)
          setLoading(false)
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Failed to load memory')
          setLoading(false)
        }
      })

    adminApi.recordVisit(memoryId, { reason: 'detail_open' }).catch(() => {
      // silent — visit recording is best-effort
    })

    return () => {
      cancelled = true
    }
  }, [memoryId])

  /** Populate edit state from the current memory snapshot. */
  const startEditing = () => {
    if (!memory) return
    setEditContent(memory.content)
    const initial: Record<string, string> = {}
    if (memory.metadata) {
      for (const [key, value] of Object.entries(memory.metadata)) {
        // `pinned` is owned by the pin controls, never by the metadata editor.
        if (key === PINNED_KEY) continue
        initial[key] = metadataValueToString(value)
      }
    }
    setEditMetadata(initial)
    setEditing(true)
    setSaveError(null)
  }

  const cancelEditing = () => {
    setEditing(false)
    setEditContent('')
    setEditMetadata({})
    setSaveError(null)
  }

  /** Parse edited metadata strings back to typed values and send to the API. */
  const handleSave = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!memory) return
    setSaving(true)
    setSaveError(null)

    try {
      // `pinned` is left out of the payload; the server restores the stored pin on update.
      const editedMetadata: Record<string, unknown> = withoutPinned(memory.metadata)
      for (const [key, strValue] of Object.entries(editMetadata)) {
        if (strValue === '') {
          delete editedMetadata[key]
        } else {
          editedMetadata[key] = parseMetadataValue(strValue)
        }
      }
      const updatedMetadata =
        typeof editedMetadata.type === 'string'
          ? metadataWithType(editedMetadata, memoryTypeOf(memory.metadata), editedMetadata.type)
          : editedMetadata

      const updated = await adminApi.updateMemory(memoryId, {
        messages: [{ role: 'user', content: editContent }],
        metadata: updatedMetadata,
      })
      setMemory(updated)
      setEditing(false)
      setEditContent('')
      setEditMetadata({})
      showSaveToast(updated.memory_id)

      adminApi.recordVisit(memoryId, { reason: 'edit_save' }).catch(() => {
        // silent — visit recording is best-effort
      })
    } catch (err: unknown) {
      setSaveError(err instanceof Error ? err.message : 'Failed to save memory')
    } finally {
      setSaving(false)
    }
  }

  /** Deletes the memory after the confirm, then returns to the library. */
  const handleDelete = async () => {
    if (!memoryId) return
    setDeleting(true)
    setDeleteError(null)
    try {
      await adminApi.deleteMemory(memoryId)
      navigate('/library')
    } catch (err: unknown) {
      setDeleteError(err instanceof Error ? err.message : 'Failed to delete memory')
      setConfirmingDelete(false)
    } finally {
      setDeleting(false)
    }
  }

  /** Approve, reject, or unpin through the pin endpoint; the response replaces the snapshot. */
  const handlePinDecision = async (decision: PinDecision) => {
    if (!memoryId) return
    if (!adminToken.ensureToken()) return
    setPinSaving(true)
    setPinError(null)
    try {
      const updated = await adminApi.setPinned(memoryId, decision)
      setMemory(updated)
    } catch (err: unknown) {
      setPinError(describePinError(err))
      if (isAdminTokenRejected(err)) adminToken.rejectToken()
    } finally {
      setPinSaving(false)
    }
  }

  /** Makes the memory rank as new again; the response replaces the view. Needs no token. */
  const handleRefresh = async () => {
    if (!memoryId) return
    setRefreshing(true)
    setRefreshError(null)
    try {
      setMemory(await adminApi.refreshMemory(memoryId))
    } catch (err: unknown) {
      setRefreshError(err instanceof Error ? err.message : 'Failed to refresh memory')
    } finally {
      setRefreshing(false)
    }
  }

  /** Save a new alias for this memory's project; the response's name replaces the one in the view. */
  const handleRename = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const hash = memory?.project?.hash
    const name = renameDraft.trim()
    if (!hash || name === '') return
    setRenameSaving(true)
    setRenameError(null)
    try {
      const entry = await adminApi.setProjectAlias(hash, name)
      setMemory((current) => (current ? { ...current, project: { hash, name: entry.name, source: entry.source } } : current))
      setRenaming(false)
    } catch (err: unknown) {
      setRenameError(describeProjectError(err, 'Could not rename the project'))
    } finally {
      setRenameSaving(false)
    }
  }

  /** Drop the alias so the project falls back to its derived or legacy name, then reload the memory for it. */
  const handleResetAlias = async () => {
    const hash = memory?.project?.hash
    if (!memoryId || !hash) return
    setResetting(true)
    setResetError(null)
    try {
      await adminApi.clearProjectAlias(hash)
      setMemory(await adminApi.getMemoryDetail(memoryId))
    } catch (err: unknown) {
      setResetError(describeProjectError(err, 'Could not reset the alias'))
    } finally {
      setResetting(false)
    }
  }

  /** Reloads this memory after a move, so the Project panel shows its new project. A copy leaves it unchanged. */
  const reloadMemory = () => {
    adminApi
      .getMemoryDetail(memoryId)
      .then((result) => setMemory(result))
      .catch(() => {
        // The panel keeps the last snapshot; the next page load shows the current project.
      })
  }

  const startRename = () => {
    if (!memory?.project) return
    setRenameDraft(memory.project.source === 'unknown' ? '' : memory.project.name)
    setRenameError(null)
    setRenaming(true)
  }

  const cancelRename = () => {
    setRenaming(false)
    setRenameError(null)
  }

  if (loading) {
    return <p className="status-text">Loading…</p>
  }

  if (error) {
    return <p className="status-text is-error">{error}</p>
  }

  if (!memory) {
    return <p className="status-text">Memory not found</p>
  }

  const decay = computeDecayDisplay(memory.freshness, memoryTypeOf(memory.metadata))
  const pinState = readPinState(memory.metadata)
  const anchor = anchorOf(memory.metadata)
  const projectChip = projectChipOf(memory)

  return (
    <div className="detail-page">
      <header className="detail-header">
        <div className="form-actions">
          <Link className="button-text" to="/library">
            Back to library
          </Link>
          <TriageButton
            memoryId={memory.memory_id}
            onChanged={(outcome) => (outcome === 'deleted' ? navigate('/library') : reloadMemory())}
          />
        </div>
        <h1 className="page-title">Memory</h1>
        <div className="detail-meta">
          <span className="scope-tag">{scopeLabel(memory.scope, scopeIdWithoutProject(memory.scope_id))}</span>
          {projectChip && (
            <span className={`scope-tag project-tag${projectChip.muted ? ' is-muted' : ''}`} title={projectChip.title}>
              {projectChip.label}
            </span>
          )}
          {memoryTypeOf(memory.metadata) && <span className="scope-tag">{memoryTypeOf(memory.metadata)}</span>}
          {pinState === true && <span className="scope-tag pin-tag">pinned</span>}
          {pinState === 'pending' && <span className="scope-tag pin-tag is-pending">pending</span>}
          {anchor && (
            <span className="scope-tag anchor-tag">
              {anchor.type}: {anchor.locator}
            </span>
          )}
          <VisitStatusTag freshness={memory.freshness} popularity={memory.popularity} />
          <span className="mono detail-id">{memory.memory_id}</span>
        </div>
      </header>

      <div className="detail-layout">
        <div className="detail-main">
          <Panel title="Content">
            {editing ? (
              <form className="edit-form" aria-label="Edit memory" onSubmit={handleSave}>
                <div className="form-grid">
                  <label className="form-label" htmlFor="edit-content">
                    Content
                  </label>
                  <div className="form-field">
                    <textarea
                      id="edit-content"
                      className="control-textarea"
                      value={editContent}
                      onChange={(e) => setEditContent(e.target.value)}
                      disabled={saving}
                      rows={5}
                      aria-invalid={saveError !== null}
                    />
                  </div>
                </div>

                {Object.keys(editMetadata).length > 0 && (
                  <fieldset className="form-section">
                    <legend className="field-label">Metadata</legend>
                    <div className="form-grid">
                      {Object.entries(editMetadata).map(([key, value]) => (
                        <div key={key} className="form-row">
                          <label className="form-label mono" htmlFor={`edit-meta-${key}`}>
                            {key}
                          </label>
                          <div className="form-field">
                            {isLongFormValue(value) ? (
                              <textarea
                                id={`edit-meta-${key}`}
                                className="control-textarea mono"
                                value={value}
                                onChange={(e) => setEditMetadata((prev) => ({ ...prev, [key]: e.target.value }))}
                                disabled={saving}
                                rows={3}
                              />
                            ) : (
                              <input
                                id={`edit-meta-${key}`}
                                className="control-input mono"
                                value={value}
                                onChange={(e) => setEditMetadata((prev) => ({ ...prev, [key]: e.target.value }))}
                                disabled={saving}
                              />
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  </fieldset>
                )}

                {saveError && (
                  <p className="form-error" role="alert">
                    {saveError}
                  </p>
                )}

                <div className="form-actions form-actions--split">
                  <div className="form-actions">
                    <button type="submit" className="button" disabled={saving}>
                      {saving ? 'Saving…' : 'Save'}
                    </button>
                    <button type="button" className="button-ghost" onClick={cancelEditing} disabled={saving}>
                      Cancel
                    </button>
                  </div>
                  <button type="button" className="button-text is-danger" disabled={saving || deleting} onClick={() => setConfirmingDelete(true)}>
                    Delete memory
                  </button>
                </div>
              </form>
            ) : (
              <div className="detail-read">
                <p className="detail-content" dir="auto">
                  {memory.content}
                </p>
                <div className="form-actions form-actions--split">
                  <div className="form-actions">
                    <button type="button" className="button-ghost" onClick={startEditing}>
                      Edit
                    </button>
                  </div>
                  <button type="button" className="button-text is-danger" disabled={deleting} onClick={() => setConfirmingDelete(true)}>
                    Delete memory
                  </button>
                </div>
              </div>
            )}
            {deleteError && (
              <p className="form-error" role="alert">
                {deleteError}
              </p>
            )}
          </Panel>

          {!editing && (
            <Panel title="Metadata">
              {memory.metadata && Object.keys(memory.metadata).length > 0 ? (
                <dl className="kv-list">
                  {Object.entries(memory.metadata).map(([key, value]) => (
                    <div key={key} className="kv-row">
                      <dt>{key}</dt>
                      <dd>{formatMetadataDisplay(value)}</dd>
                    </div>
                  ))}
                </dl>
              ) : (
                <p className="status-text">No metadata</p>
              )}
            </Panel>
          )}

          <CopyActionShell sourceMemoryId={memory.memory_id} sourceLabel={memory.memory_id} onCopy={() => {}} />
          <ProjectTransferPanel memoryIds={[memory.memory_id]} onDone={reloadMemory} />
        </div>

        <aside className="detail-aside">
          <Panel title="Project">
            {memory.project ? (
              renaming ? (
                <form className="edit-form" aria-label="Rename project" onSubmit={handleRename}>
                  <label className="field-stack">
                    <span className="field-label">Project name</span>
                    <input
                      type="text"
                      className="control-input"
                      value={renameDraft}
                      onChange={(e) => setRenameDraft(e.target.value)}
                      disabled={renameSaving}
                      aria-invalid={renameError !== null}
                    />
                  </label>
                  {renameError && (
                    <p className="form-error" role="alert">
                      {renameError}
                    </p>
                  )}
                  <div className="form-actions">
                    <button type="submit" className="button" disabled={renameSaving || renameDraft.trim() === ''}>
                      {renameSaving ? 'Saving…' : 'Save name'}
                    </button>
                    <button type="button" className="button-ghost" disabled={renameSaving} onClick={cancelRename}>
                      Cancel
                    </button>
                  </div>
                </form>
              ) : (
                <div className="project-read">
                  <p className="project-name">{projectNameOf(memory.project)}</p>
                  <dl className="kv-list">
                    <div className="kv-row">
                      <dt>name source</dt>
                      <dd>{PROJECT_SOURCE_LABEL[memory.project.source]}</dd>
                    </div>
                    <div className="kv-row">
                      <dt>hash</dt>
                      <dd className="mono">{memory.project.hash}</dd>
                    </div>
                  </dl>
                  <div className="form-actions">
                    <button type="button" className="button-ghost" onClick={startRename}>
                      Rename
                    </button>
                    {memory.project.source === 'alias' && (
                      <button type="button" className="button-text" disabled={resetting} onClick={handleResetAlias}>
                        {resetting ? 'Resetting…' : 'Reset alias'}
                      </button>
                    )}
                  </div>
                  {resetError && (
                    <p className="form-error" role="alert">
                      {resetError}
                    </p>
                  )}
                </div>
              )
            ) : (
              <p className="status-text">
                {projectChip ? `Project ${projectChip.label}. Names need a newer server; rename is unavailable.` : 'No project on this memory.'}
              </p>
            )}
          </Panel>

          <Panel title="Decay">
            <div className="decay-readout">
              <AgeStrip decay={decay} />
              <p className="decay-summary">
                age {decay.hasCreatedAt ? `${decay.ageDays.toFixed(1)} d` : '—'} · half-life {decay.halfLifeDays.toFixed(1)} d · recency{' '}
                {decay.recency.toFixed(4)}
                {decay.refreshedAgeDays !== undefined &&
                  ` · refreshed ${decay.refreshedAgeDays.toFixed(1)} d ago (${decay.refreshCount}×)`}
              </p>
              <button type="button" className="button-ghost" disabled={refreshing} title={REFRESH_TOOLTIP} onClick={() => void handleRefresh()}>
                Refresh
              </button>
              {refreshError && <p className="status-text" role="alert">{refreshError}</p>}
            </div>
            <dl className="kv-list">
              <div className="kv-row">
                <dt>half_life_days (used)</dt>
                <dd>{decay.halfLifeDays.toFixed(1)}</dd>
              </div>
              <div className="kv-row">
                <dt>age (days)</dt>
                <dd>{decay.hasCreatedAt ? decay.ageDays.toFixed(1) : '—'}</dd>
              </div>
              <div className="kv-row">
                <dt>recency score</dt>
                <dd>{decay.recency.toFixed(4)}</dd>
              </div>
              <div className="kv-row">
                <dt>never_visited</dt>
                <dd>{decay.neverVisited ? 'Yes' : 'No'}</dd>
              </div>
            </dl>
            <h3 className="subsection-title">Raw inputs</h3>
            <dl className="kv-list">
              <div className="kv-row">
                <dt>created_at</dt>
                <dd>{memory.freshness?.created_at ? `${formatDate(memory.freshness.created_at)} · ${memory.freshness.created_at}` : '—'}</dd>
              </div>
              <div className="kv-row">
                <dt>decay_half_life_days</dt>
                <dd>{memory.freshness?.decay_half_life_days ?? '— (derived from type)'}</dd>
              </div>
              <div className="kv-row">
                <dt>last_visited_at</dt>
                <dd>{memory.freshness?.last_visited_at ?? '—'}</dd>
              </div>
              <div className="kv-row">
                <dt>ttl_expires_at</dt>
                <dd>{memory.freshness?.ttl_expires_at ?? '—'}</dd>
              </div>
              <div className="kv-row">
                <dt>session (run_id)</dt>
                <dd>
                  <SessionCopy runId={memory.run_id} />
                  {memory.run_id && (
                    <Link className="button-text" to={`/library?run=${encodeURIComponent(memory.run_id)}`}>
                      Filter Library by session
                    </Link>
                  )}
                </dd>
              </div>
            </dl>
          </Panel>

          <Panel title="Entities">
            <EntityChips memoryId={memory.memory_id} />
          </Panel>

          <Panel title="Pin">
            <p className="pin-state">{pinState === true ? 'Pinned' : pinState === 'pending' ? 'Pending approval' : 'Not pinned'}</p>
            <div className="form-actions">
              {pinState === 'pending' && (
                <>
                  <button type="button" className="button" disabled={pinSaving} onClick={() => handlePinDecision('approve')}>
                    Approve
                  </button>
                  <button type="button" className="button-ghost" disabled={pinSaving} onClick={() => handlePinDecision('reject')}>
                    Reject
                  </button>
                </>
              )}
              {pinState === true && (
                <button type="button" className="button-ghost" disabled={pinSaving} onClick={() => handlePinDecision('unpin')}>
                  Unpin
                </button>
              )}
              {pinState === null && (
                <button type="button" className="button" disabled={pinSaving} onClick={() => handlePinDecision('approve')}>
                  Pin
                </button>
              )}
            </div>
            <AdminTokenPrompt open={adminToken.promptOpen} onSave={adminToken.saveToken} onCancel={adminToken.dismissPrompt} />
            {adminToken.hasToken && <AdminTokenStatus onClear={adminToken.clearToken} />}
            {pinError && (
              <p className="form-error" role="alert">
                {pinError}
              </p>
            )}
          </Panel>
        </aside>
      </div>

      {confirmingDelete && (
        <ConfirmDialog
          title="Delete this memory?"
          confirmLabel="Delete memory"
          busy={deleting}
          onConfirm={handleDelete}
          onCancel={() => setConfirmingDelete(false)}
        >
          <p>The memory is removed from the store. This cannot be undone.</p>
        </ConfirmDialog>
      )}
    </div>
  )
}
