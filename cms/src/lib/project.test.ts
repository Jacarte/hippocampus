import { describe, it, expect } from 'vitest'

import { ApiError } from './api/client.ts'
import {
  describeProjectDeleteError,
  describeProjectError,
  isProjectHash,
  projectChipOf,
  projectNameOf,
  projectOptionLabel,
  scopeIdWithoutProject,
} from './project.ts'

const HASH = 'a3f9c1d2e4b5a6f7c8d9e0f1'

describe('projectChipOf', () => {
  it('shows the server name, with the full hash only as the title', () => {
    expect(
      projectChipOf({
        scope_id: `default-user:project:${HASH}`,
        metadata: null,
        project: { hash: HASH, name: 'hippocampus', source: 'derived' },
      }),
    ).toEqual({ label: 'hippocampus', title: HASH, muted: false })
  })

  it('shows an unknown project as its short hash, muted, with the full hash in the title', () => {
    expect(
      projectChipOf({
        scope_id: `default-user:project:${HASH}`,
        metadata: null,
        project: { hash: HASH, name: 'unknown a3f9c1d2', source: 'unknown' },
      }),
    ).toEqual({ label: 'a3f9c1d2', title: HASH, muted: true })
  })

  it('falls back to the short hash from the scope id when the server sends no project', () => {
    expect(projectChipOf({ scope_id: `default-user:project:${HASH}`, metadata: null })).toEqual({
      label: 'a3f9c1d2',
      title: HASH,
      muted: true,
    })
  })

  it('falls back to the raw metadata project when neither the server nor the scope id has one', () => {
    expect(projectChipOf({ scope_id: 'alice', metadata: { project_id: 'legacy-name' } })).toEqual({
      label: 'legacy-name',
      title: 'legacy-name',
      muted: true,
    })
  })

  it('returns nothing for a memory with no project', () => {
    expect(projectChipOf({ scope_id: 'alice', metadata: { type: 'decision' } })).toBeUndefined()
  })
})

describe('projectNameOf and projectOptionLabel', () => {
  it('uses the short hash when the name is unknown or blank', () => {
    expect(projectNameOf({ hash: HASH, name: 'unknown', source: 'unknown' })).toBe('a3f9c1d2')
    expect(projectNameOf({ hash: HASH, name: '  ', source: 'alias' })).toBe('a3f9c1d2')
  })

  it('formats the filter option as name (count)', () => {
    expect(projectOptionLabel({ hash: HASH, name: 'hippocampus', source: 'alias', count: 1234, project_id: null })).toBe('hippocampus (1,234)')
  })
})

describe('scopeIdWithoutProject', () => {
  it('drops the :project:<hash> suffix and keeps the user id', () => {
    expect(scopeIdWithoutProject(`default-user:project:${HASH}`)).toBe('default-user')
    expect(scopeIdWithoutProject('alice')).toBe('alice')
  })
})

describe('describeProjectError', () => {
  it('shows the reason from a 400 detail string', () => {
    const err = new ApiError('Request failed', 400, { detail: 'name must not be empty' })
    expect(describeProjectError(err, 'fallback')).toBe('name must not be empty')
  })

  it('joins the messages of a 422 validation body', () => {
    const err = new ApiError('Request failed', 422, {
      detail: [{ msg: 'String should have at most 80 characters' }, { msg: 'Field required' }],
    })
    expect(describeProjectError(err, 'fallback')).toBe('String should have at most 80 characters; Field required')
  })

  it('says the name was rejected when a 400 or 422 has no readable reason', () => {
    expect(describeProjectError(new ApiError('Request failed', 422, null), 'fallback')).toBe('The server rejected that name.')
  })

  it('uses the error message for other failures, or the fallback when it is empty', () => {
    expect(describeProjectError(new Error('network down'), 'fallback')).toBe('network down')
    expect(describeProjectError(new ApiError('', 500, null), 'Could not rename the project')).toBe('Could not rename the project')
  })
})

describe('isProjectHash', () => {
  it('accepts 12 or 24 lowercase hex characters only', () => {
    expect(isProjectHash('a3f9c1d2e4b5')).toBe(true)
    expect(isProjectHash(HASH)).toBe(true)
    expect(isProjectHash('alice:global')).toBe(false)
    expect(isProjectHash('')).toBe(false)
  })
})

describe('describeProjectDeleteError', () => {
  it('maps each delete status to its own text', () => {
    expect(describeProjectDeleteError(new ApiError('x', 400, { detail: 'confirm_name does not match' }))).toBe('confirm_name does not match')
    expect(describeProjectDeleteError(new ApiError('x', 401, null))).toBe('Admin token rejected. Enter the correct admin token to delete the project.')
    expect(describeProjectDeleteError(new ApiError('x', 404, null))).toBe('This project no longer exists. Reload the list.')
    expect(describeProjectDeleteError(new ApiError('x', 409, null))).toBe('The global scope cannot be deleted. Only a project can.')
    expect(describeProjectDeleteError(new ApiError('x', 503, null))).toBe('Admin actions are disabled: set MEM0_ADMIN_TOKEN on the server.')
  })

  it('uses the error message for other failures, or a fallback', () => {
    expect(describeProjectDeleteError(new Error('network down'))).toBe('network down')
    expect(describeProjectDeleteError(new ApiError('x', 500, null))).toBe('Could not delete the project. Try again.')
  })
})
