import { useState, type FormEvent } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { AdminTokenPrompt, AdminTokenStatus } from './admin-token-prompt.tsx'
import { ProjectDeleteDialog } from './project-delete-dialog.tsx'
import { adminApi } from '../lib/api/admin.ts'
import { describeAdminError } from '../lib/admin-action.ts'
import { useAdminToken } from '../lib/admin-token.ts'
import type { ProjectDeletePreview, ProjectSummary } from '../lib/api/types.ts'
import { isAdminTokenRejected } from '../lib/pin.ts'
import {
  PROJECT_SOURCE_LABEL,
  describeProjectDeleteError,
  describeProjectError,
  isProjectHash,
  projectNameOf,
  shortProjectHash,
} from '../lib/project.ts'
import type { ProjectListStatus } from '../lib/project-list.ts'

type ProjectTableProps = {
  projects: ProjectSummary[]
  status: ProjectListStatus
  onRetry: () => void
  /** Called after an alias rename, so the list and the merge pickers show the new name. */
  onChanged: () => void
  /** Called after a project was deleted, so the list and the merge history reload. */
  onDeleted: () => void
}

type DeleteResult = {
  deleted: number
}

function libraryLinkFor(project: ProjectSummary): string {
  return `/library?project=${encodeURIComponent(project.hash)}`
}

function openInLibraryLabel(project: ProjectSummary): string {
  return `Open ${projectNameOf(project)} in the Library`
}

/**
 * Only a real project can be deleted: a hash (never a `<user>:global` scope) with a name to type back.
 */
function canDeleteProject(project: ProjectSummary): boolean {
  return isProjectHash(project.hash) && project.name.trim() !== ''
}

/**
 * Every project with its name, where the name came from, and its memory count. The name and the count open the
 * project in the Library. Rename saves an alias. Rework starts a run over the whole project and opens its
 * progress on the Rework page. Delete removes every memory of the project after a preview and the typed name;
 * Merge history can undo it.
 */
export function ProjectTable({ projects, status, onRetry, onChanged, onDeleted }: ProjectTableProps) {
  const navigate = useNavigate()
  const adminToken = useAdminToken()
  const [renamingHash, setRenamingHash] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const [renameSaving, setRenameSaving] = useState(false)
  const [renameError, setRenameError] = useState<string | null>(null)
  const [reworkError, setReworkError] = useState<string | null>(null)
  const [reworkingHash, setReworkingHash] = useState<string | null>(null)
  const [previewingDeleteHash, setPreviewingDeleteHash] = useState<string | null>(null)
  const [deletePreview, setDeletePreview] = useState<ProjectDeletePreview | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [deleteError, setDeleteError] = useState<string | null>(null)
  const [deleteResult, setDeleteResult] = useState<DeleteResult | null>(null)

  const startRename = (project: ProjectSummary) => {
    setRenamingHash(project.hash)
    setDraft(project.source === 'unknown' ? '' : project.name)
    setRenameError(null)
  }

  const saveRename = async (event: FormEvent<HTMLFormElement>, hash: string) => {
    event.preventDefault()
    const name = draft.trim()
    if (name === '') return
    setRenameSaving(true)
    setRenameError(null)
    try {
      await adminApi.setProjectAlias(hash, name)
      setRenamingHash(null)
      onChanged()
    } catch (err) {
      setRenameError(describeProjectError(err, 'Could not rename the project'))
    } finally {
      setRenameSaving(false)
    }
  }

  const startRework = async (project: ProjectSummary) => {
    if (!adminToken.ensureToken()) return
    setReworkError(null)
    setReworkingHash(project.hash)
    try {
      const started = await adminApi.startReworkRun({ project_hash: project.hash })
      navigate(`/rework/${encodeURIComponent(started.run_id)}`)
    } catch (err) {
      setReworkError(describeAdminError(err, `Could not start rework for ${projectNameOf(project)}. Try again.`))
      if (isAdminTokenRejected(err)) adminToken.rejectToken()
    } finally {
      setReworkingHash(null)
    }
  }

  /** Opens the delete preview only when a token is stored; otherwise the prompt opens and the preview waits for it. */
  const startDelete = async (project: ProjectSummary) => {
    if (!adminToken.ensureToken(() => startDelete(project))) return
    setDeleteError(null)
    setDeleteResult(null)
    setPreviewingDeleteHash(project.hash)
    try {
      setDeletePreview(await adminApi.previewProjectDelete(project.hash))
    } catch (err) {
      setDeleteError(describeProjectDeleteError(err))
    } finally {
      setPreviewingDeleteHash(null)
    }
  }

  const runDelete = async (preview: ProjectDeletePreview) => {
    setDeleting(true)
    setDeleteError(null)
    try {
      const response = await adminApi.deleteProject(preview.project.hash, preview.project.name)
      setDeletePreview(null)
      setDeleteResult({ deleted: response.deleted })
      onDeleted()
    } catch (err) {
      setDeletePreview(null)
      setDeleteError(describeProjectDeleteError(err))
      if (isAdminTokenRejected(err)) adminToken.rejectToken()
    } finally {
      setDeleting(false)
    }
  }

  return (
    <section className="panel" aria-labelledby="projects-list-title">
      <div className="panel-header">
        <h2 className="panel-title" id="projects-list-title">
          Projects
        </h2>
        {status === 'ready' && <span className="count-badge">{projects.length} projects</span>}
      </div>

      <AdminTokenPrompt open={adminToken.promptOpen} onSave={adminToken.saveToken} onCancel={adminToken.dismissPrompt} />
      {adminToken.hasToken && <AdminTokenStatus onClear={adminToken.clearToken} />}
      {reworkError && (
        <p className="form-error" role="alert">
          {reworkError}
        </p>
      )}
      {deleteError && (
        <p className="form-error" role="alert">
          {deleteError}
        </p>
      )}
      {deleteResult && (
        <p className="status-text" role="status">
          Deleted {deleteResult.deleted.toLocaleString('en-GB')} {deleteResult.deleted === 1 ? 'memory' : 'memories'}. Undo from{' '}
          <a href="#merge-history">Merge history</a>.
        </p>
      )}
      {deletePreview && (
        <ProjectDeleteDialog
          preview={deletePreview}
          busy={deleting}
          onConfirm={() => runDelete(deletePreview)}
          onCancel={() => setDeletePreview(null)}
        />
      )}

      {status === 'loading' && <p className="status-text">Loading projects…</p>}
      {status === 'error' && (
        <div className="queue-error" role="alert">
          <p>Could not load projects. Check that the server is reachable, then retry.</p>
          <button type="button" className="button-ghost" onClick={onRetry}>
            Retry
          </button>
        </div>
      )}
      {status === 'ready' && projects.length === 0 && (
        <p className="empty-text">No projects yet. A project appears here once an agent writes a memory under one.</p>
      )}

      {status === 'ready' && projects.length > 0 && (
        <table className="project-table">
          <thead>
            <tr>
              <th scope="col">Project</th>
              <th scope="col">Name from</th>
              <th scope="col" className="numeric">
                Memories
              </th>
              <th scope="col">Actions</th>
            </tr>
          </thead>
          <tbody>
            {projects.map((project) => {
              const renaming = renamingHash === project.hash
              return (
                <tr key={project.hash}>
                  <td>
                    {renaming ? (
                      <form className="inline-form" aria-label={`Rename ${projectNameOf(project)}`} onSubmit={(event) => saveRename(event, project.hash)}>
                        <input
                          type="text"
                          className="control-input"
                          aria-label="Project name"
                          value={draft}
                          onChange={(event) => setDraft(event.target.value)}
                          disabled={renameSaving}
                          aria-invalid={renameError !== null}
                        />
                        <div className="form-actions">
                          <button type="submit" className="button" disabled={renameSaving || draft.trim() === ''}>
                            {renameSaving ? 'Saving…' : 'Save name'}
                          </button>
                          <button type="button" className="button-ghost" disabled={renameSaving} onClick={() => setRenamingHash(null)}>
                            Cancel
                          </button>
                        </div>
                        {renameError && (
                          <p className="form-error" role="alert">
                            {renameError}
                          </p>
                        )}
                      </form>
                    ) : (
                      <>
                        <Link
                          to={libraryLinkFor(project)}
                          aria-label={openInLibraryLabel(project)}
                          className={project.source === 'unknown' ? 'project-name project-link is-muted' : 'project-name project-link'}
                        >
                          {projectNameOf(project)}
                        </Link>
                        <span className="mono project-hash" title={project.hash}>
                          {shortProjectHash(project.hash)}
                        </span>
                      </>
                    )}
                  </td>
                  <td>{PROJECT_SOURCE_LABEL[project.source]}</td>
                  <td className="numeric">
                    <Link to={libraryLinkFor(project)} aria-label={openInLibraryLabel(project)} className="project-link">
                      {project.count.toLocaleString('en-GB')}
                    </Link>
                  </td>
                  <td>
                    {!renaming && (
                      <div className="row-actions">
                        <button type="button" className="button-ghost is-compact" onClick={() => startRename(project)}>
                          Rename
                        </button>
                        <button
                          type="button"
                          className="button-ghost is-compact"
                          disabled={reworkingHash !== null}
                          onClick={() => startRework(project)}
                        >
                          {reworkingHash === project.hash ? 'Starting…' : 'Rework'}
                        </button>
                        {canDeleteProject(project) && (
                          <button
                            type="button"
                            className="button-text is-danger row-action-danger"
                            disabled={previewingDeleteHash !== null || deleting}
                            onClick={() => startDelete(project)}
                          >
                            {previewingDeleteHash === project.hash ? 'Previewing…' : 'Delete project…'}
                          </button>
                        )}
                      </div>
                    )}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      )}
    </section>
  )
}
