import { Navigate, createBrowserRouter, type RouteObject } from 'react-router-dom'
import { AppShell } from '../components/app-shell.tsx'
import { AddPage } from '../routes/add-page.tsx'
import { ContradictionsPage } from '../routes/contradictions-page.tsx'
import { LibraryPage } from '../routes/library-page.tsx'
import { MemoryDetailPage } from '../routes/memory-detail-page.tsx'
import { PendingPinsPage } from '../routes/pending-pins-page.tsx'
import { ProjectsPage } from '../routes/projects-page.tsx'
import { ReworkPage } from '../routes/rework-page.tsx'
import { ReworkRunPage } from '../routes/rework-run-page.tsx'
import { WorklistPage } from '../routes/worklist-page.tsx'

/**
 * SPA routes. None of them starts with an API prefix (`/admin`, `/memories`, `/search`, ...), so a
 * browser refresh on any of these reaches the SPA rather than the backend proxy.
 */
export const appRoutes: RouteObject[] = [
  {
    path: '/',
    element: <AppShell />,
    children: [
      {
        index: true,
        element: <Navigate to="/worklist" replace />,
      },
      {
        path: 'worklist',
        element: <WorklistPage />,
      },
      {
        path: 'library',
        element: <LibraryPage />,
      },
      {
        path: 'library/:memoryId',
        element: <MemoryDetailPage />,
      },
      {
        path: 'pins',
        element: <PendingPinsPage />,
      },
      {
        path: 'projects',
        element: <ProjectsPage />,
      },
      {
        path: 'contradictions',
        element: <ContradictionsPage />,
      },
      {
        path: 'rework',
        element: <ReworkPage />,
      },
      {
        path: 'rework/:runId',
        element: <ReworkRunPage />,
      },
      {
        path: 'add',
        element: <AddPage />,
      },
    ],
  },
]

export const router = createBrowserRouter(appRoutes)
