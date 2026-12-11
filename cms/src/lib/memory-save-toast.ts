import { createContext, useContext } from 'react'

export const MemorySaveToastContext = createContext<((memoryId: string) => void) | null>(null)

export function useMemorySaveToast() {
  const showToast = useContext(MemorySaveToastContext)
  if (!showToast) throw new Error('useMemorySaveToast must be used within MemorySaveToastProvider')
  return showToast
}
