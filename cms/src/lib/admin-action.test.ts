import { describe, it, expect } from 'vitest'
import { describeAdminError } from './admin-action.ts'
import { ApiError } from './api/client.ts'

describe('describeAdminError', () => {
  it('tells the operator the admin token was rejected on a 401', () => {
    const err = new ApiError('Request failed for /admin/projects/merge', 401, { detail: 'invalid admin token' })

    expect(describeAdminError(err, 'fallback')).toBe('Admin token rejected. Enter the correct admin token to continue.')
  })

  it('shows the server reason on a 503 when it sends one', () => {
    const err = new ApiError('Request failed', 503, { detail: 'pin approval disabled: set MEM0_ADMIN_TOKEN' })

    expect(describeAdminError(err, 'fallback')).toBe('pin approval disabled: set MEM0_ADMIN_TOKEN')
  })

  it('names the setting on a bare 503', () => {
    expect(describeAdminError(new ApiError('Request failed', 503, null), 'fallback')).toBe(
      'Admin actions are disabled: set MEM0_ADMIN_TOKEN on the server.',
    )
  })

  it('shows the server detail for other failed calls', () => {
    const err = new ApiError('Request failed', 409, { detail: 'merge source no longer has memories' })

    expect(describeAdminError(err, 'fallback')).toBe('merge source no longer has memories')
  })

  it('uses the fallback when the failure has no usable text', () => {
    expect(describeAdminError(new ApiError('Request failed for /x', 500, null), 'Could not merge.')).toBe('Could not merge.')
    expect(describeAdminError('boom', 'Could not merge.')).toBe('Could not merge.')
  })
})
