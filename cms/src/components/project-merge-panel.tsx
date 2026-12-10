import { useState } from 'react'
import { AdminTokenPrompt, AdminTokenStatus } from './admin-token-prompt.tsx'
import { ConfirmDialog } from './confirm-dialog.tsx'
import { Panel } from './panel.tsx'
import { ProjectPicker } from './project-picker.tsx'
import { adminApi } from '../lib/api/admin.ts'
import { describeAdminError } from '../lib/admin-action.ts'
import { useAdminToken } from '../lib/admin-token.ts'
import type { ProjectMergePreview, ProjectMergeResponse, ProjectSummary } from '../lib/api/types.ts'
import { shortMemoryId } from '../lib/format.ts'
import { isAdminTokenRejected } from '../lib/pin.ts'

/** Duplicates listed in the preview; the rest are counted, not listed. */
const DUPLICATE_LIST_LIMIT = 50

type ProjectMergePanelProps = {
  projects: ProjectSummary[]
  /** Called after a merge went through, so the project list and merge history reload. */
  onMerged: () => void
}

type Preview = {
  sourceHash: string
  targetHash: string
  data: ProjectMergePreview
}

type MergeResult = {
  sourceName: string
  targetName: string
  response: ProjectMergeResponse
}

/**
 * The project to preselect as the merge target: the derived-name project with the most memories, which is
 * the git-remote name. It is never the source.
 */
function defaultTargetHash(projects: ProjectSummary[], sourceHash: string): string {
  const derived = projects
    .filter((project) => project.source === 'derived' && project.hash !== sourceHash)
    .sort((a, b) => b.count - a.count)
  return derived[0]?.hash ?? ''
}

/**
 * Folds the source project into the target. Preview shows what moves and what is deleted before anything
 * changes. Merge needs the admin token and the target's exact name typed into the confirm.
 */
export function ProjectMergePanel({ projects, onMerged }: ProjectMergePanelProps) {
  const adminToken = useAdminToken()
  const [sourceHash, setSourceHash] = useState('')
  // null until the user picks a target; the derived-name default applies until then.
  const [targetChoice, setTargetChoice] = useState<string | null>(null)
  const [preview, setPreview] = useState<Preview | null>(null)
  const [previewing, setPreviewing] = useState(false)
  const [previewError, setPreviewError] = useState<string | null>(null)
  const [confirming, setConfirming] = useState(false)
  const [merging, setMerging] = useState(false)
  const [mergeError, setMergeError] = useState<string | null>(null)
  const [result, setResult] = useState<MergeResult | null>(null)

  const targetHash = targetChoice ?? defaultTargetHash(projects, sourceHash)
  const isDefaultTarget = targetChoice === null && targetHash !== ''
  const canPreview = sourceHash !== '' && targetHash !== '' && sourceHash !== targetHash && !previewing
  const current = preview && preview.sourceHash === sourceHash && preview.targetHash === targetHash ? preview.data : null

  const runPreview = async () => {
    if (!canPreview) return
    setPreviewing(true)
    setPreviewError(null)
    setResult(null)
    try {
      const data = await adminApi.previewProjectMerge({ source_hash: sourceHash, target_hash: targetHash })
      setPreview({ sourceHash, targetHash, data })
    } catch (err) {
      setPreviewError(err instanceof Error && err.message !== '' ? err.message : 'Could not preview the merge. Try again.')
    } finally {
      setPreviewing(false)
    }
  }

  /** Opens the typed confirm only when a token is stored; otherwise the prompt opens and nothing is sent. */
  const askMerge = () => {
    if (!current) return
    setMergeError(null)
    if (!adminToken.ensureToken()) return
    setConfirming(true)
  }

  const runMerge = async () => {
    if (!current) return
    setMerging(true)
    setMergeError(null)
    try {
      const response = await adminApi.mergeProjects({
        source_hash: current.source.hash,
        target_hash: current.target.hash,
        confirm_name: current.target.name,
      })
      setResult({ sourceName: current.source.name, targetName: current.target.name, response })
      setPreview(null)
      setSourceHash('')
      onMerged()
    } catch (err) {
      setMergeError(describeAdminError(err, 'Could not merge the projects. Try again.'))
      if (isAdminTokenRejected(err)) adminToken.rejectToken()
    } finally {
      setMerging(false)
      setConfirming(false)
    }
  }

  return (
    <Panel title="Merge projects">
      <p className="panel-copy">
        The source&apos;s memories move into the target. Pick the target first if you need to: it is preselected from the git remote name.
      </p>
      <div className="merge-pickers">
        <ProjectPicker
          label="Source project"
          value={sourceHash}
          excludeHash={targetHash}
          onChange={(value) => {
            setSourceHash(value)
            setPreview(null)
          }}
        />
        <ProjectPicker
          label="Target project"
          value={targetHash}
          excludeHash={sourceHash}
          onChange={(value) => {
            setTargetChoice(value)
            setPreview(null)
          }}
        />
      </div>
      {isDefaultTarget && <p className="helper-text">Target preselected: the project named from its git remote.</p>}
      <div className="form-actions">
        <button type="button" className="button-ghost" disabled={!canPreview} onClick={runPreview}>
          {previewing ? 'Previewing…' : 'Preview merge'}
        </button>
        <button type="button" className="button is-danger" disabled={!current || merging} onClick={askMerge}>
          {merging ? 'Merging…' : 'Merge…'}
        </button>
      </div>

      <AdminTokenPrompt open={adminToken.promptOpen} onSave={adminToken.saveToken} onCancel={adminToken.dismissPrompt} />
      {adminToken.hasToken && <AdminTokenStatus onClear={adminToken.clearToken} />}
      {previewError && (
        <p className="form-error" role="alert">
          {previewError}
        </p>
      )}
      {mergeError && (
        <p className="form-error" role="alert">
          {mergeError}
        </p>
      )}

      {current && <MergePreview preview={current} />}

      {result && (
        <p className="status-text" role="status">
          Merged {result.sourceName} into {result.targetName}: moved {result.response.moved}, removed {result.response.deleted_duplicates} exact
          duplicates, kept {result.response.kept_pins} pinned.
        </p>
      )}

      {confirming && current && (
        <ConfirmDialog
          title={`Merge ${current.source.name} into ${current.target.name}?`}
          confirmLabel="Merge projects"
          busy={merging}
          typedConfirm={{ expected: current.target.name, label: `Type ${current.target.name} to confirm` }}
          onConfirm={runMerge}
          onCancel={() => setConfirming(false)}
        >
          <p>
            {current.to_move} {current.to_move === 1 ? 'memory' : 'memories'} move to {current.target.name}. {current.exact_duplicates} exact{' '}
            {current.exact_duplicates === 1 ? 'duplicate is' : 'duplicates are'} deleted. {current.pinned_in_source} pinned in{' '}
            {current.source.name} {current.pinned_in_source === 1 ? 'is' : 'are'} kept.
          </p>
          {current.will_set_project_id && <p>{current.target.name} gets the git id {current.will_set_project_id}.</p>}
        </ConfirmDialog>
      )}
    </Panel>
  )
}

function MergePreview({ preview }: { preview: ProjectMergePreview }) {
  const shown = preview.duplicates.slice(0, DUPLICATE_LIST_LIMIT)
  return (
    <section className="merge-preview" aria-label="Merge preview">
      <dl className="kv-list">
        <div className="kv-row">
          <dt>Source</dt>
          <dd>
            {preview.source.name} · {preview.source.count.toLocaleString('en-GB')} memories
          </dd>
        </div>
        <div className="kv-row">
          <dt>Target</dt>
          <dd>
            {preview.target.name} · {preview.target.count.toLocaleString('en-GB')} memories
          </dd>
        </div>
        <div className="kv-row">
          <dt>To move</dt>
          <dd>{preview.to_move.toLocaleString('en-GB')}</dd>
        </div>
        <div className="kv-row">
          <dt>Exact duplicates (deleted)</dt>
          <dd>{preview.exact_duplicates.toLocaleString('en-GB')}</dd>
        </div>
        <div className="kv-row">
          <dt>Pinned in source (kept)</dt>
          <dd>{preview.pinned_in_source.toLocaleString('en-GB')}</dd>
        </div>
        <div className="kv-row">
          <dt>Target git id after merge</dt>
          <dd className="mono">{preview.will_set_project_id ?? 'unchanged'}</dd>
        </div>
      </dl>

      {preview.duplicates.length > 0 && (
        <>
          <h3 className="subsection-title">Duplicates to delete</h3>
          <ul className="merge-duplicates" aria-label="Exact duplicates">
            {shown.map((duplicate) => (
              <li key={duplicate.drop_id}>
                <span className="mono">
                  delete {shortMemoryId(duplicate.drop_id)}, keep {shortMemoryId(duplicate.keep_id)}
                </span>
                <span className="merge-duplicate-text">{duplicate.text_preview}</span>
              </li>
            ))}
          </ul>
          {preview.duplicates.length > shown.length && (
            <p className="helper-text">
              Showing {shown.length} of {preview.duplicates.length} duplicates.
            </p>
          )}
        </>
      )}
    </section>
  )
}
