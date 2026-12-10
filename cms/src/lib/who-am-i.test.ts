import { describe, it, expect } from 'vitest'
import { deriveUserId, globalIdFor } from './who-am-i.ts'

describe('deriveUserId', () => {
  it('takes the user part before the project marker', () => {
    expect(deriveUserId(['alice:project:0040bb1858da'])).toBe('alice')
  })

  it('picks the most frequent user part', () => {
    expect(
      deriveUserId([
        'bob:project:aaa',
        'alice:project:bbb',
        'alice:project:ccc',
        'bob:project:ddd',
        'alice:project:eee',
      ]),
    ).toBe('alice')
  })

  it('breaks a tie on the alphabetically first user part', () => {
    expect(deriveUserId(['carol:project:1', 'bob:project:2'])).toBe('bob')
  })

  it('returns null for an empty list', () => {
    expect(deriveUserId([])).toBeNull()
  })

  it('ignores global ids and returns null when only global ids are present', () => {
    expect(deriveUserId(['default-user:global', 'alice:global'])).toBeNull()
  })

  it('ignores global ids next to project ids', () => {
    expect(deriveUserId(['default-user:global', 'default-user:global', 'alice:project:1'])).toBe('alice')
  })
})

describe('globalIdFor', () => {
  it('appends the global suffix to the user id', () => {
    expect(globalIdFor('default-user')).toBe('default-user:global')
  })
})
