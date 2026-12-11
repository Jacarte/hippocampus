import { useEffect, useState, type FormEvent } from 'react'
import { NavLink, Outlet, useNavigate } from 'react-router-dom'
import { adminApi } from '../lib/api/admin.ts'
import { getBackendDisplayUrl } from '../lib/config.ts'
import { MemorySaveToastProvider } from './memory-save-toast.tsx'
import { WhoAmI } from './who-am-i.tsx'

type BackendState = 'loading' | 'ready' | 'offline'

const navigation = [
  { to: '/worklist', label: 'Worklist' },
  { to: '/library', label: 'Library' },
  { to: '/pins', label: 'Pins' },
  { to: '/projects', label: 'Projects' },
  { to: '/contradictions', label: 'Contradictions' },
  { to: '/rework', label: 'Rework' },
  { to: '/add', label: 'Add' },
]

export function AppShell() {
  const [backendState, setBackendState] = useState<BackendState>('loading')
  const [searchText, setSearchText] = useState('')
  const navigate = useNavigate()

  useEffect(() => {
    let active = true

    void adminApi
      .getHealth()
      .then(() => {
        if (active) {
          setBackendState('ready')
        }
      })
      .catch(() => {
        if (active) {
          setBackendState('offline')
        }
      })

    return () => {
      active = false
    }
  }, [])

  const handleSearch = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const text = searchText.trim()
    navigate(text === '' ? '/library' : `/library?query=${encodeURIComponent(text)}`)
  }

  return (
    <div className="shell-frame">
      <aside className="shell-rail">
        <p className="shell-brand">mem0.cms</p>

        <nav className="route-switcher" aria-label="Primary navigation">
          {navigation.map((item) => (
            <NavLink
              key={item.to}
              to={item.to}
              className={({ isActive }) => `route-link${isActive ? ' is-active' : ''}`}
            >
              {item.label}
            </NavLink>
          ))}
        </nav>

        <WhoAmI />

        <div className="backend-pill" aria-live="polite">
          <span className="backend-dot" data-state={backendState} aria-hidden="true" />
          <span>
            {backendState === 'ready' ? 'Backend ready' : null}
            {backendState === 'loading' ? 'Checking backend' : null}
            {backendState === 'offline' ? 'Backend unavailable' : null}
          </span>
          <span className="mono">{getBackendDisplayUrl() || 'same origin'}</span>
        </div>
      </aside>

      <div className="shell-main">
        <header className="shell-topbar">
          <form className="shell-search" role="search" aria-label="Search memories" onSubmit={handleSearch}>
            <label className="visually-hidden" htmlFor="shell-search-input">
              Search memories
            </label>
            <input
              id="shell-search-input"
              type="search"
              className="control-input"
              placeholder="Search memories"
              value={searchText}
              onChange={(event) => setSearchText(event.target.value)}
            />
            <button type="submit" className="button-ghost">
              Search
            </button>
          </form>
        </header>

        <main className="content-shell">
          <MemorySaveToastProvider>
            <Outlet />
          </MemorySaveToastProvider>
        </main>
      </div>
    </div>
  )
}
