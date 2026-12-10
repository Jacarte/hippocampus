import { ConfirmDialog } from './confirm-dialog.tsx'
import type { ProjectDeletePreview } from '../lib/api/types.ts'

type ProjectDeleteDialogProps = {
  preview: ProjectDeletePreview
  busy: boolean
  onConfirm: () => void
  onCancel: () => void
}

function memoryWord(count: number): string {
  return count === 1 ? 'memory' : 'memories'
}

/**
 * Confirm for deleting a project. Confirm stays disabled until the project's exact name is typed. The preview
 * says how many memories go, warns about pinned ones, and lists a few of them so the user can see what goes.
 */
export function ProjectDeleteDialog({ preview, busy, onConfirm, onCancel }: ProjectDeleteDialogProps) {
  const { name } = preview.project
  const { memories, pinned, sample } = preview

  return (
    <ConfirmDialog
      title={`Delete ${name}?`}
      confirmLabel={`Delete ${memories.toLocaleString('en-GB')} ${memoryWord(memories)}`}
      busy={busy}
      typedConfirm={{ expected: name, label: `Type ${name} to confirm` }}
      onConfirm={onConfirm}
      onCancel={onCancel}
    >
      <p>
        This deletes {memories.toLocaleString('en-GB')} {memoryWord(memories)} ({pinned.toLocaleString('en-GB')} pinned). It can be undone from
        Merge history.
      </p>
      {pinned > 0 && (
        <p className="form-error">
          {pinned.toLocaleString('en-GB')} pinned {memoryWord(pinned)} will stop being injected into sessions.
        </p>
      )}
      {sample.length > 0 && (
        <>
          <ul className="merge-duplicates" aria-label="Memories to delete">
            {sample.map((memory) => (
              <li key={memory.id}>
                <span className="merge-duplicate-text">{memory.text_preview}</span>
              </li>
            ))}
          </ul>
          {memories > sample.length && (
            <p className="helper-text">
              Showing {sample.length} of {memories.toLocaleString('en-GB')} {memoryWord(memories)}.
            </p>
          )}
        </>
      )}
    </ConfirmDialog>
  )
}
