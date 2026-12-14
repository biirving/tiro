import type { DragEvent } from 'react'
import type { DocTab } from '@/lib/tabs'
import { isStreaming, TAB_DRAG_TYPE } from '@/lib/tabs'

interface TabStripProps {
  tabs: DocTab[]
  activeId: string | null
  /** The start page is showing, as a tab after the papers. */
  startOpen?: boolean
  onSelect: (id: string) => void
  onClose: (id: string) => void
  onNew: () => void
  onCloseStart: () => void
  /** A tab dropped outside every window, at this screen point. */
  onTearOff: (id: string, at: { x: number; y: number } | undefined) => void
}

/** True when a drag ended outside this window, not merely cancelled inside it. */
function droppedOutside(event: DragEvent): boolean {
  if (event.dataTransfer.dropEffect !== 'none') return false
  const { screenX: x, screenY: y } = event
  // Some platforms report no position for a drop outside the app.
  if (x === 0 && y === 0) return true
  return (
    x < window.screenX ||
    y < window.screenY ||
    x > window.screenX + window.outerWidth ||
    y > window.screenY + window.outerHeight
  )
}

/**
 * The open papers. A tab still receiving an answer shows a live dot, so work
 * you started somewhere else stays visible while you read on.
 */
export function TabStrip({
  tabs,
  activeId,
  startOpen = false,
  onSelect,
  onClose,
  onNew,
  onCloseStart,
  onTearOff,
}: TabStripProps) {
  return (
    <div className="tabstrip" role="tablist" aria-label="Open documents">
      <div className="tabstrip-scroll">
        {tabs.map((tab, index) => {
          const active = !startOpen && tab.id === activeId
          return (
            <div
              key={tab.id}
              className={`doctab${active ? ' is-active' : ''}`}
              role="tab"
              aria-selected={active}
              draggable
              onDragStart={(event) => {
                event.dataTransfer.setData(TAB_DRAG_TYPE, tab.id)
                event.dataTransfer.effectAllowed = 'move'
              }}
              onDragEnd={(event) => {
                if (!droppedOutside(event)) return
                const at = event.screenX || event.screenY
                  ? { x: event.screenX - 120, y: event.screenY - 20 }
                  : undefined
                onTearOff(tab.id, at)
              }}
            >
              <button
                type="button"
                className="doctab-label"
                onClick={() => onSelect(tab.id)}
                title={`${tab.title}\n${tab.id}`}
              >
                {isStreaming(tab) && <span className="doctab-live" aria-label="answer arriving" />}
                <span className="doctab-title">{tab.title}</span>
                {index < 9 && <span className="doctab-index">⌘{index + 1}</span>}
              </button>
              <button
                type="button"
                className="doctab-close"
                onClick={() => onClose(tab.id)}
                title="Close tab"
                aria-label={`Close ${tab.title}`}
              >
                ×
              </button>
            </div>
          )
        })}
        {startOpen && (
          <div className="doctab is-active" role="tab" aria-selected>
            <span className="doctab-label">
              <span className="doctab-title">New tab</span>
            </span>
            <button
              type="button"
              className="doctab-close"
              onClick={onCloseStart}
              title="Close tab"
              aria-label="Close the new tab"
            >
              ×
            </button>
          </div>
        )}
      </div>
      <button type="button" className="tabstrip-new" onClick={onNew} title="New tab (⌘T)">
        +
      </button>
    </div>
  )
}
