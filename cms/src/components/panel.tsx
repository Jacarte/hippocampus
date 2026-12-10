import type { ReactNode } from 'react'

type PanelProps = {
  title: string
  children: ReactNode
  action?: ReactNode
}

/** A titled section separated by a hairline rule. Sections are not boxed, so they never nest as cards. */
export function Panel({ title, children, action }: PanelProps) {
  return (
    <section className="panel">
      <div className="panel-header">
        <h2 className="panel-title">{title}</h2>
        {action}
      </div>
      {children}
    </section>
  )
}
