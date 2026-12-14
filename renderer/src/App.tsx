import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from 'react'
import type {
  AskRequest,
  AskMode,
  AttachedPaper,
  ChatTurn,
  DocPayload,
  Concept,
  Highlight,
  OpenedPdf,
  ProviderState,
} from '@shared/types'
import { runAsk, type RunningAsk } from './lib/ask'
import { computeLayout, type PageSize } from './lib/layout'
import { paperAt, paperFromFile } from './lib/papers'
import {
  documentTitle,
  extractPageText,
  openDocument,
  pageSize,
  readOutline,
  referenceAt,
  type PageLink,
} from './lib/pdf'
import { clearSelection, type PickedSelection } from './lib/selection'
import {
  flushRecord,
  forgetRecent,
  loadRecord,
  newId,
  readPanelScale,
  readPanelWidth,
  recents,
  rememberRecent,
  saveRecordSoon,
  writePanelScale,
  writePanelWidth,
  type RecentDoc,
} from './lib/store'
import {
  applyPatch,
  isStreaming,
  neighbourOf,
  TAB_DRAG_TYPE,
  type DocTab,
  type TabPatch,
} from './lib/tabs'
import { truncate, widenConceptPages } from './lib/text'
import { AskTab } from './components/AskTab'
import { CodeTab } from './components/CodeTab'
import { CitationPopup, type Citation } from './components/CitationPopup'
import { CodeModal, type CodeView } from './components/CodeModal'
import { ConceptsTab, type DeeperState } from './components/ConceptsTab'
import { FindBar } from './components/FindBar'
import { MarginRibbon, type RibbonTick } from './components/MarginRibbon'
import { MarksTab } from './components/MarksTab'
import { OutlineRail } from './components/OutlineRail'
import {
  clampPanelScale,
  DEFAULT_PANEL_SCALE,
  Panel,
  type PanelTab,
} from './components/Panel'
import {
  clampPanelWidth,
  DEFAULT_PANEL_WIDTH,
  PanelResizer,
} from './components/PanelResizer'
import { SelectionMenu } from './components/SelectionMenu'
import { Settings } from './components/Settings'
import { TabStrip } from './components/TabStrip'
import { TopBar } from './components/TopBar'
import { Viewer, type JumpRequest } from './components/Viewer'
import { Welcome } from './components/Welcome'

const MIN_SCALE = 0.5
const MAX_SCALE = 3
const DEFAULT_SCALE = 1.1

export function App() {
  const [tabs, setTabs] = useState<DocTab[]>([])
  const [activeId, setActiveId] = useState<string | null>(null)

  const [busy, setBusy] = useState<string | null>(null)
  const [openError, setOpenError] = useState<string | null>(null)
  const [providerState, setProviderState] = useState<ProviderState | null>(null)
  /** Null until probed; absent stays absent and nothing is offered. */
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [findOpen, setFindOpen] = useState(false)
  const [railOpen, setRailOpen] = useState(true)
  const [recentList, setRecentList] = useState<RecentDoc[]>(() => recents())
  /** The start page, shown as a tab of its own while papers are open. */
  const [startOpen, setStartOpen] = useState(false)
  /** What the reader asked for. Stored unclamped; clamped only when rendering. */
  const [preferredPanelWidth, setPreferredPanelWidth] = useState(
    () => readPanelWidth() ?? DEFAULT_PANEL_WIDTH,
  )
  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth)
  const [panelScale, setPanelScale] = useState(() =>
    clampPanelScale(readPanelScale() ?? DEFAULT_PANEL_SCALE),
  )

  // Live state for whichever document is on screen. Updated every scroll frame,
  // so it is deliberately kept out of the tab objects.
  const [page, setPage] = useState(1)
  const [metrics, setMetrics] = useState({ scrollTop: 0, viewport: 0 })
  const [jump, setJump] = useState<JumpRequest | null>(null)
  const [flashId, setFlashId] = useState<string | null>(null)
  const [selection, setSelection] = useState<PickedSelection | null>(null)
  /** A source file open above everything, where it can actually be read. */
  const [codeView, setCodeView] = useState<CodeView | null>(null)
  /** A reference the reader clicked in the paper itself. */
  const [citation, setCitation] = useState<Citation | null>(null)

  /** Read inside callbacks so they never close over a stale tab list. */
  const tabsRef = useRef<DocTab[]>([])
  tabsRef.current = tabs

  /** One in-flight request per tab, so an answer survives switching away. */
  const running = useRef(new Map<string, RunningAsk>())
  /** Paths mid-open. Two files delivered at once must not become two tabs. */
  const opening = useRef(new Set<string>())
  const jumpSeq = useRef(0)
  const liveScroll = useRef(0)
  liveScroll.current = metrics.scrollTop

  const active = tabs.find((tab) => tab.id === activeId) ?? null

  const patchTab = useCallback((id: string, patch: TabPatch) => {
    setTabs((current) => current.map((tab) => (tab.id === id ? applyPatch(tab, patch) : tab)))
  }, [])

  const setupMessage = useMemo(() => {
    if (!providerState) return null
    if (providerState.ready) return null
    if (providerState.local) return 'Pick a local model in Settings to turn this on.'
    if (!providerState.hasKey) return 'Add an API key in Settings to turn this on.'
    return 'Pick a model in Settings to turn this on.'
  }, [providerState])

  /** The top-right control names the model it opens, rather than a glyph. */
  const model = useMemo(() => {
    if (!providerState || !providerState.ready) {
      return { label: 'Model', title: 'Pick a model' }
    }
    return {
      label: providerState.model,
      title: `${providerState.provider} · ${providerState.model} — change model`,
    }
  }, [providerState])

  const layout = useMemo(
    () => computeLayout(active?.sizes ?? [], active?.scale ?? DEFAULT_SCALE),
    [active?.sizes, active?.scale],
  )

  const marksByPage = useMemo(() => {
    const groups = new Map<number, Highlight[]>()
    for (const mark of active?.marks ?? []) {
      const list = groups.get(mark.page) ?? []
      list.push(mark)
      groups.set(mark.page, list)
    }
    return groups
  }, [active?.marks])

  const ribbon = useMemo(() => {
    const markTicks: RibbonTick[] = (active?.marks ?? []).map((mark) => ({
      id: mark.id,
      page: mark.page,
      within: mark.rects[0]?.y ?? 0,
      label: truncate(mark.text, 70),
    }))
    const anchorTicks: RibbonTick[] = (active?.concepts ?? []).map((concept) => ({
      id: concept.id,
      page: concept.firstPage,
      within: 0.5,
      label: concept.term,
    }))
    return { markTicks, anchorTicks }
  }, [active?.marks, active?.concepts])

  useEffect(() => {
    void window.tiro.getProviderState().then(setProviderState)
  }, [])


  // Progress arrives per scope, so it lands on the tab it belongs to.
  useEffect(
    () =>
      window.tiro.onIndexProgress(({ scopeId, done, total }) => {
        setTabs((current) =>
          current.map((tab) => {
            if (tab.id === scopeId && tab.docIndex.progress !== null) {
              return { ...tab, docIndex: { ...tab.docIndex, progress: { done, total } } }
            }
            if (tab.repo?.path === scopeId && tab.repoIndex.progress !== null) {
              return { ...tab, repoIndex: { ...tab.repoIndex, progress: { done, total } } }
            }
            return tab
          }),
        )
      }),
    [],
  )

  const indexDocument = useCallback(
    async (tabId: string) => {
      patchTab(tabId, (current) => ({
        docIndex: { ...current.docIndex, progress: { done: 0, total: 0 }, error: null },
      }))
      const result = await window.tiro.indexDocument(tabId).catch((error: unknown) => ({
        ok: false as const, message: error instanceof Error ? error.message : 'Indexing failed.',
      }))
      patchTab(tabId, (current) => ({
        docIndex: {
          indexed: result.ok || current.docIndex.indexed,
          progress: null,
          error: result.ok ? null : result.message,
        },
      }))
    },
    [patchTab],
  )

  const indexRepo = useCallback(
    async (tabId: string) => {
      const tab = tabsRef.current.find((entry) => entry.id === tabId)
      if (!tab?.repo) return
      patchTab(tabId, (current) => ({
        repoIndex: { ...current.repoIndex, progress: { done: 0, total: 0 }, error: null },
      }))
      const repoPath = tab.repo.path
      const result = await window.tiro.indexRepo(repoPath).catch((error: unknown) => ({
        ok: false as const, message: error instanceof Error ? error.message : 'Indexing failed.',
      }))
      setTabs((current) => current.map((entry) => entry.repo?.path === repoPath ? {
        ...entry,
        repoIndex: {
          indexed: result.ok || entry.repoIndex.indexed,
          progress: null,
          error: result.ok ? null : result.message,
        },
      } : entry))
    },
    [patchTab],
  )

  const refreshProvider = useCallback(async () => {
    setProviderState(await window.tiro.getProviderState())
  }, [])

  // Persist every tab's marks, concepts, and conversation, on a delay.
  useEffect(() => {
    for (const tab of tabs) {
      saveRecordSoon(tab.id, {
        title: tab.title,
        concepts: tab.concepts,
        highlights: tab.marks,
        chat: tab.chat,
        repo: tab.repo,
        codeMatches: tab.codeMatches,
        attached: tab.attached,
      })
    }
  }, [tabs])

  const panelWidth = clampPanelWidth(preferredPanelWidth, viewportWidth)

  const scalePanelBy = useCallback((delta: number) => {
    setPanelScale((current) => clampPanelScale(current + delta))
  }, [])

  // Persisted from an effect so the updater above stays free of side effects.
  useEffect(() => {
    writePanelScale(panelScale)
  }, [panelScale])

  const resizePanel = useCallback((width: number) => {
    setPreferredPanelWidth(width)
    writePanelWidth(width)
  }, [])

  // Track the window so the panel gives room back as it narrows, and takes it
  // again as it widens.
  useEffect(() => {
    const onWindowResize = (): void => setViewportWidth(window.innerWidth)
    window.addEventListener('resize', onWindowResize)
    return () => window.removeEventListener('resize', onWindowResize)
  }, [])

  useEffect(() => {
    if (!flashId) return
    const timer = window.setTimeout(() => setFlashId(null), 1800)
    return () => window.clearTimeout(timer)
  }, [flashId])

  /**
   * A citation in the paper. Internal ones bring the bibliography entry to the
   * reader rather than throwing them to another page and back; external ones
   * are for the browser.
   */
  const followLink = useCallback(
    async (link: PageLink, at: { x: number; y: number }) => {
      if (link.url) {
        window.tiro.openExternal(link.url)
        return
      }
      const target = link.internal
      const tab = tabsRef.current.find((entry) => entry.id === activeId)
      if (!target || !tab) return
      const text = await referenceAt(tab.pdf, target.page, target.y)
      setCitation({ text, page: target.page, anchor: at })
    },
    [activeId],
  )

  const jumpTo = useCallback((target: number, within?: number, flash?: string) => {
    jumpSeq.current += 1
    setJump({ page: target, seq: jumpSeq.current, offset: within })
    if (flash) setFlashId(flash)
  }, [])

  // --- opening and closing ------------------------------------------------

  const registerDoc = useCallback(async (tab: DocTab): Promise<string | null> => {
    const result = await window.tiro.registerDoc({
      docId: tab.id,
      title: tab.title,
      pages: tab.pageTexts,
    })
    return result.ok ? null : result.message
  }, [])

  /** Stores the outgoing tab's scroll position so returning to it lands right. */
  const rememberScroll = useCallback(() => {
    const current = activeId
    if (current) patchTab(current, { scrollTop: liveScroll.current })
  }, [activeId, patchTab])

  const activate = useCallback(
    (id: string) => {
      setStartOpen(false)
      if (id === activeId) return
      rememberScroll()
      setActiveId(id)
      setSelection(null)
      clearSelection()
      setCitation(null)
      setFindOpen(false)
      setJump(null)
      const tab = tabsRef.current.find((entry) => entry.id === id)
      setPage(1)
      setMetrics({ scrollTop: tab?.scrollTop ?? 0, viewport: metrics.viewport })
    },
    [activeId, rememberScroll, metrics.viewport],
  )

  const openFile = useCallback(
    async (file: OpenedPdf) => {
      // Already open? Just go to it rather than loading a second copy.
      const existing = tabsRef.current.find((tab) => tab.id === file.path)
      if (existing) {
        activate(existing.id)
        return
      }
      if (opening.current.has(file.path)) return

      opening.current.add(file.path)
      // Another window holding it brings that tab forward instead.
      if (!(await window.tiro.claimDoc(file.path))) {
        opening.current.delete(file.path)
        setStartOpen(false)
        return
      }
      setOpenError(null)
      setBusy('Opening…')
      try {
        const { pdf, destroy } = await openDocument(file.bytes)
        const title = await documentTitle(pdf, file.name)

        const sizes: PageSize[] = []
        for (let n = 1; n <= pdf.numPages; n++) {
          sizes.push(pageSize(await pdf.getPage(n), 1))
        }

        const pageTexts = await extractPageText(pdf, (done, total) =>
          setBusy(`Reading text — page ${done} of ${total}`),
        )
        const outline = await readOutline(pdf)

        const record = loadRecord(file.path, title)
        const restored = record.concepts.length
          ? widenConceptPages(record.concepts, pageTexts)
          : []

        const tab: DocTab = {
          id: file.path,
          title,
          pdf,
          destroy,
          numPages: pdf.numPages,
          sizes,
          pageTexts,
          outline,
          scale: DEFAULT_SCALE,
          scrollTop: 0,
          concepts: restored,
          conceptsStatus: restored.length ? 'ready' : 'idle',
          conceptsError: null,
          deeper: {},
          docIndex: { indexed: false, progress: null, error: null },
          repoIndex: { indexed: false, progress: null, error: null },
          repo: record.repo ?? null,
          codeMatches: record.codeMatches ?? [],
          codeStatus: (record.codeMatches ?? []).length > 0 ? 'ready' : 'idle',
          codeError: null,
          marks: record.highlights,
          chat: record.chat,
          attached: record.attached ?? [],
          attachError: null,
          panelTab: 'concepts',
          pinned: null,
          docError: null,
        }

        rememberScroll()
        setTabs((current) => [...current, tab])
        setActiveId(tab.id)
        setStartOpen(false)
        setPage(1)
        setMetrics({ scrollTop: 0, viewport: metrics.viewport })
        setSelection(null)
        setJump(null)

        rememberRecent({ path: file.path, title, pages: pdf.numPages })
        setRecentList(recents())

        const failure = await registerDoc(tab)
        if (failure) patchTab(tab.id, { docError: failure })
        else {
          const [documentStatus, repoStatus] = await Promise.all([
            window.tiro.indexedScope(tab.id),
            tab.repo ? window.tiro.indexedScope(tab.repo.path) : Promise.resolve({ indexed: false }),
          ])
          patchTab(tab.id, {
            docIndex: { indexed: documentStatus.indexed, progress: null, error: null },
            repoIndex: { indexed: repoStatus.indexed, progress: null, error: null },
          })
        }
      } catch (error) {
        window.tiro.releaseDoc(file.path)
        setOpenError(
          error instanceof Error ? error.message : 'That file could not be opened as a PDF.',
        )
      } finally {
        opening.current.delete(file.path)
        setBusy(null)
      }
    },
    [activate, rememberScroll, registerDoc, patchTab, metrics.viewport],
  )

  const closeTab = useCallback(
    (id: string) => {
      const tab = tabsRef.current.find((entry) => entry.id === id)
      if (!tab) return

      running.current.get(id)?.cancel()
      running.current.delete(id)

      // Get this document's work to disk before dropping it from memory.
      flushRecord(id, {
        title: tab.title,
        concepts: tab.concepts,
        highlights: tab.marks,
        chat: tab.chat,
        repo: tab.repo,
        codeMatches: tab.codeMatches,
        attached: tab.attached,
      })
      void tab.destroy()
      // After the flush, so a window taking this tab reads what was just saved.
      window.tiro.releaseDoc(id)

      const next = neighbourOf(tabsRef.current, id)
      setTabs((current) => current.filter((entry) => entry.id !== id))

      if (id === activeId) {
        setActiveId(next)
        setSelection(null)
        clearSelection()
        setFindOpen(false)
        setJump(null)
        setPage(1)
        const following = tabsRef.current.find((entry) => entry.id === next)
        setMetrics({ scrollTop: following?.scrollTop ?? 0, viewport: metrics.viewport })
      }
    },
    [activeId, metrics.viewport],
  )

  /** Closes the tab here and reopens it, with everything saved, in a window of its own. */
  const moveToWindow = useCallback(
    (id: string, at?: { x: number; y: number }) => {
      // A lone tab is already its own window.
      if (tabsRef.current.length < 2) return
      closeTab(id)
      window.tiro.tabToWindow(id, at)
    },
    [closeTab],
  )

  /** Like a browser's new tab: recents and a way to open, with papers still open. */
  const openStart = useCallback(() => {
    rememberScroll()
    setStartOpen(true)
    setOpenError(null)
    setSelection(null)
    clearSelection()
    setCitation(null)
    setFindOpen(false)
  }, [rememberScroll])

  const chooseFile = useCallback(async () => {
    const file = await window.tiro.openPdf()
    if (file) await openFile(file)
  }, [openFile])

  const openByPath = useCallback(
    async (path: string) => {
      const file = await window.tiro.readPdf(path)
      if (file) await openFile(file)
      else {
        setOpenError('That file has moved or been deleted.')
        forgetRecent(path)
        setRecentList(recents())
      }
    },
    [openFile],
  )

  const changeZoom = useCallback(
    (delta: number) => {
      if (!active) return
      const index = page - 1
      const within =
        layout.heights[index] > 0
          ? (metrics.scrollTop - layout.offsets[index]) / layout.heights[index]
          : 0

      const next = Math.min(
        MAX_SCALE,
        Math.max(MIN_SCALE, Number((active.scale + delta).toFixed(2))),
      )
      if (next === active.scale) return
      patchTab(active.id, { scale: next })
      jumpTo(page, Math.max(0, Math.min(1, within)))
    },
    [active, page, layout, metrics.scrollTop, patchTab, jumpTo],
  )

  // --- asking -------------------------------------------------------------

  const reregister = useCallback(
    async (tabId: string) => {
      const tab = tabsRef.current.find((entry) => entry.id === tabId)
      if (!tab) return false
      const failure = await registerDoc(tab)
      patchTab(tabId, { docError: failure })
      return failure === null
    },
    [registerDoc, patchTab],
  )

  /** An attached paper's text: from its tab while open, else from disk. */
  const attachedText = useCallback(async (paper: AttachedPaper): Promise<DocPayload> => {
    const open = tabsRef.current.find((entry) => entry.id === paper.path)
    if (open) return { docId: open.id, title: open.title, pages: open.pageTexts }
    return paperAt(paper.path)
  }, [])

  /**
   * Puts every attachment's text back in the main process. Any that cannot be
   * read are detached, with a note saying so, and the rest are returned.
   */
  const registerAttachments = useCallback(
    async (tabId: string): Promise<string[]> => {
      const tab = tabsRef.current.find((entry) => entry.id === tabId)
      if (!tab) return []
      const kept: string[] = []
      const dropped: string[] = []
      for (const paper of tab.attached) {
        try {
          const result = await window.tiro.registerDoc(await attachedText(paper))
          if (!result.ok) throw new Error(result.message)
          kept.push(paper.path)
        } catch {
          dropped.push(paper.title)
        }
      }
      if (dropped.length > 0) {
        patchTab(tabId, (current) => ({
          attached: current.attached.filter((paper) => kept.includes(paper.path)),
          attachError: `Could not read ${dropped.join(', ')}, so it was detached.`,
        }))
      }
      return kept
    },
    [attachedText, patchTab],
  )

  const attachPapers = useCallback(
    (tabId: string, papers: AttachedPaper[]) => {
      patchTab(tabId, (current) => {
        const known = new Set([tabId, ...current.attached.map((paper) => paper.path)])
        const fresh = papers.filter((paper) => !known.has(paper.path))
        return { attached: [...current.attached, ...fresh], attachError: null }
      })
    },
    [patchTab],
  )

  const attachTab = useCallback(
    (tabId: string, otherId: string) => {
      const other = tabsRef.current.find((entry) => entry.id === otherId)
      if (other) attachPapers(tabId, [{ path: other.id, title: other.title, pages: other.numPages }])
    },
    [attachPapers],
  )

  const attachFiles = useCallback(
    async (tabId: string) => {
      const files = await window.tiro.pickPdfs()
      if (files.length === 0) return
      const papers: AttachedPaper[] = []
      const failed: string[] = []
      setBusy(files.length === 1 ? 'Reading the paper…' : `Reading ${files.length} papers…`)
      try {
        for (const file of files) {
          try {
            const open = tabsRef.current.find((entry) => entry.id === file.path)
            const payload = open
              ? { docId: open.id, title: open.title, pages: open.pageTexts }
              : await paperFromFile(file)
            const result = await window.tiro.registerDoc(payload)
            if (!result.ok) throw new Error(result.message)
            papers.push({ path: payload.docId, title: payload.title, pages: payload.pages.length })
          } catch (error) {
            failed.push(`${file.name}: ${error instanceof Error ? error.message : 'unreadable'}`)
          }
        }
      } finally {
        setBusy(null)
      }
      attachPapers(tabId, papers)
      if (failed.length > 0) patchTab(tabId, { attachError: `Could not attach ${failed.join('; ')}` })
    },
    [attachPapers, patchTab],
  )

  const detachPaper = useCallback(
    (tabId: string, path: string) => {
      patchTab(tabId, (current) => ({
        attached: current.attached.filter((paper) => paper.path !== path),
        attachError: null,
      }))
    },
    [patchTab],
  )

  const historyFor = useCallback((tab: DocTab): AskRequest['history'] => {
    return tab.chat
      .filter((turn) => turn.content.trim() && !turn.error)
      .map((turn) => ({
        role: turn.role,
        content: turn.quote
          ? `[from p. ${turn.quote.page}] "${turn.quote.text}"\n\n${turn.content}`
          : turn.content,
      }))
  }, [])

  const askInChat = useCallback(
    (tabId: string, mode: AskMode, question: string, quote?: { text: string; page: number }) => {
      const tab = tabsRef.current.find((entry) => entry.id === tabId)
      if (!tab) return

      running.current.get(tabId)?.cancel()

      const answerId = newId()
      // Everything below is bound to tabId, not to whatever is active later.
      patchTab(tabId, (current) => ({
        panelTab: 'ask',
        pinned: null,
        chat: [
          ...current.chat,
          { id: newId(), role: 'user', content: question, quote, mode },
          { id: answerId, role: 'assistant', content: '', streaming: true },
        ],
      }))
      setSelection(null)
      clearSelection()

      const patchTurn = (change: Partial<ChatTurn>) =>
        patchTab(tabId, (current) => ({
          chat: current.chat.map((turn) => (turn.id === answerId ? { ...turn, ...change } : turn)),
        }))

      const request: AskRequest = {
        docId: tabId,
        mode,
        question,
        selection: quote,
        history: historyFor(tab),
        // Only when linked; without it the model has no repository tools.
        repoPath: tab.repo?.path,
        // Only once something has been indexed for this tab.
        useIndex: tab.docIndex.indexed || tab.repoIndex.indexed,
        attachments: tab.attached.map((paper) => paper.path),
      }

      running.current.set(
        tabId,
        runAsk(
          request,
          {
            onText: (chunk) =>
              patchTab(tabId, (current) => ({
                chat: current.chat.map((turn) =>
                  turn.id === answerId ? { ...turn, content: turn.content + chunk } : turn,
                ),
              })),
            onTool: (note) =>
              patchTab(tabId, (current) => ({
                chat: current.chat.map((turn) =>
                  turn.id === answerId ? { ...turn, tools: [...(turn.tools ?? []), note] } : turn,
                ),
              })),
            onDone: () => {
              patchTurn({ streaming: false })
              running.current.delete(tabId)
            },
            onError: (message, flags) => {
              patchTurn({ streaming: false, error: message })
              running.current.delete(tabId)
              if (flags.needsKey) void refreshProvider()
            },
          },
          async () => {
            if (!(await reregister(tabId))) return false
            // The retry goes without any attachment that could not be read.
            if (request.attachments?.length) request.attachments = await registerAttachments(tabId)
            return true
          },
        ),
      )
    },
    [patchTab, historyFor, reregister, registerAttachments, refreshProvider],
  )

  const askAboutSelection = useCallback(
    (mode: 'define' | 'explain') => {
      if (!selection || !active) return
      const label = mode === 'define' ? 'Define this' : 'Explain this'
      askInChat(active.id, mode, label, { text: selection.text, page: selection.page })
    },
    [selection, active, askInChat],
  )

  const goDeeper = useCallback(
    (tabId: string, concept: Concept) => {
      running.current.get(tabId)?.cancel()
      patchTab(tabId, (current) => ({
        deeper: { ...current.deeper, [concept.id]: { text: '', streaming: true } },
      }))

      const patchDeeper = (change: Partial<DeeperState>) =>
        patchTab(tabId, (current) => ({
          deeper: {
            ...current.deeper,
            [concept.id]: { ...current.deeper[concept.id], ...change },
          },
        }))

      running.current.set(
        tabId,
        runAsk(
          { docId: tabId, mode: 'deeper', question: concept.term, history: [] },
          {
            onTool: () => {},
            onText: (chunk) =>
              patchTab(tabId, (current) => ({
                deeper: {
                  ...current.deeper,
                  [concept.id]: {
                    ...current.deeper[concept.id],
                    text: (current.deeper[concept.id]?.text ?? '') + chunk,
                  },
                },
              })),
            onDone: () => {
              patchDeeper({ streaming: false })
              running.current.delete(tabId)
            },
            onError: (message, flags) => {
              patchDeeper({ streaming: false, error: message })
              running.current.delete(tabId)
              if (flags.needsKey) void refreshProvider()
            },
          },
          () => reregister(tabId),
        ),
      )
    },
    [patchTab, reregister, refreshProvider],
  )

  const findConcepts = useCallback(
    async (tabId: string) => {
      const tab = tabsRef.current.find((entry) => entry.id === tabId)
      if (!tab) return
      patchTab(tabId, { conceptsStatus: 'running', conceptsError: null })

      const attempt = async (retry: boolean): Promise<void> => {
        const result = await window.tiro.concepts(tabId)
        if (result.ok) {
          patchTab(tabId, {
            concepts: widenConceptPages(result.concepts, tab.pageTexts),
            conceptsStatus: 'ready',
          })
          return
        }
        if (result.needsDoc && retry && (await reregister(tabId))) return attempt(false)
        if (result.needsKey) void refreshProvider()
        patchTab(tabId, { conceptsError: result.message, conceptsStatus: 'error' })
      }

      await attempt(true)
    },
    [patchTab, reregister, refreshProvider],
  )

  // --- code ---------------------------------------------------------------

  const linkRepo = useCallback(
    async (tabId: string) => {
      const picked = await window.tiro.pickRepo()
      if (!picked) return
      const result = await window.tiro.linkRepo(picked.path)
      if (!result.ok) {
        patchTab(tabId, { codeStatus: 'error', codeError: result.message })
        return
      }
      patchTab(tabId, {
        repo: result.repo,
        repoIndex: { indexed: (await window.tiro.indexedScope(result.repo.path)).indexed, progress: null, error: null },
        codeStatus: 'idle',
        codeError: null,
        codeMatches: [],
      })
    },
    [patchTab],
  )

  const matchCode = useCallback(
    async (tabId: string) => {
      const tab = tabsRef.current.find((entry) => entry.id === tabId)
      if (!tab?.repo || tab.concepts.length === 0) return

      patchTab(tabId, { codeStatus: 'running', codeError: null })
      const attempt = async (retry: boolean): Promise<void> => {
        const result = await window.tiro.matchCode(tabId, tab.repo!.path, tab.concepts)
        if (result.ok) {
          patchTab(tabId, { codeMatches: result.matches, codeStatus: 'ready' })
          return
        }
        if (result.needsDoc && retry && (await reregister(tabId))) return attempt(false)
        if (result.needsKey) void refreshProvider()
        patchTab(tabId, { codeStatus: 'error', codeError: result.message })
      }
      await attempt(true)
    },
    [patchTab, reregister, refreshProvider],
  )

  const openCode = useCallback(
    async (tabId: string, path: string, from: number, to: number, note?: string) => {
      const tab = tabsRef.current.find((entry) => entry.id === tabId)
      if (!tab?.repo) return
      const result = await window.tiro.readCode(tab.repo.path, path)
      if (!result.ok) {
        setOpenError(result.message)
        return
      }
      setCodeView({ file: result.file, from, to, note })
    },
    [],
  )

  const stopAsk = useCallback(
    (tabId: string) => {
      running.current.get(tabId)?.cancel()
      running.current.delete(tabId)
      patchTab(tabId, (current) => ({
        chat: current.chat.map((turn) => ({ ...turn, streaming: false })),
        deeper: Object.fromEntries(
          Object.entries(current.deeper).map(([id, state]) => [
            id,
            { ...state, streaming: false },
          ]),
        ),
      }))
    },
    [patchTab],
  )

  // --- marks --------------------------------------------------------------

  const addMark = useCallback(() => {
    if (!selection || !active) return
    const created: Highlight[] = selection.byPage.map((group) => ({
      id: newId(),
      page: group.page,
      text: selection.text,
      rects: group.rects,
      createdAt: Date.now(),
    }))
    patchTab(active.id, (current) => ({ marks: [...current.marks, ...created] }))
    setSelection(null)
    clearSelection()
  }, [selection, active, patchTab])

  // --- menu + keys --------------------------------------------------------

  const cycleTab = useCallback(
    (delta: number) => {
      const list = tabsRef.current
      if (list.length < 2) return
      const index = list.findIndex((tab) => tab.id === activeId)
      const next = (index + delta + list.length) % list.length
      activate(list[next].id)
    },
    [activeId, activate],
  )

  useEffect(() => window.tiro.onOpenFile((file) => void openFile(file)), [openFile])

  // Another window took one of these tabs; closing it here is what lets it open there.
  useEffect(
    () =>
      window.tiro.onGiveUpTab((path) => {
        if (tabsRef.current.some((tab) => tab.id === path)) closeTab(path)
        // Already gone here; say so anyway, or the other window waits forever.
        else window.tiro.releaseDoc(path)
      }),
    [closeTab],
  )

  // Other windows share settings and recents, so pick up their changes on return.
  useEffect(() => {
    const onFocus = (): void => {
      void refreshProvider()
      setRecentList(recents())
    }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [refreshProvider])

  /** Lets a tab dragged from another Tiro window land anywhere in this one. */
  const tabDrop = {
    onDragOver: (event: DragEvent) => {
      if (!event.dataTransfer.types.includes(TAB_DRAG_TYPE)) return
      event.preventDefault()
      event.dataTransfer.dropEffect = 'move'
    },
    onDrop: (event: DragEvent) => {
      const path = event.dataTransfer.getData(TAB_DRAG_TYPE)
      if (!path) return
      event.preventDefault()
      if (!tabsRef.current.some((tab) => tab.id === path)) window.tiro.takeTab(path)
    },
  }

  useEffect(
    () =>
      window.tiro.onMenu((action) => {
        switch (action) {
          case 'open':
            void chooseFile()
            break
          case 'new-tab':
            openStart()
            break
          case 'close-tab':
            if (startOpen) setStartOpen(false)
            else if (activeId) closeTab(activeId)
            break
          case 'next-tab':
            cycleTab(1)
            break
          case 'prev-tab':
            cycleTab(-1)
            break
          case 'move-to-window':
            if (active && !startOpen) moveToWindow(active.id)
            break
          case 'settings':
            setSettingsOpen(true)
            break
          case 'zoom-in':
            changeZoom(0.15)
            break
          case 'zoom-out':
            changeZoom(-0.15)
            break
          case 'zoom-reset':
            if (active) patchTab(active.id, { scale: DEFAULT_SCALE })
            break
          case 'find':
            if (active) setFindOpen(true)
            break
        }
      }),
    [
      chooseFile,
      openStart,
      closeTab,
      moveToWindow,
      cycleTab,
      changeZoom,
      activeId,
      startOpen,
      active,
      patchTab,
    ],
  )

  // ⌘1…⌘9 selects a tab by position.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (!event.metaKey && !event.ctrlKey) return
      const digit = Number(event.key)
      if (!Number.isInteger(digit) || digit < 1 || digit > 9) return
      const target = tabsRef.current[digit - 1]
      if (!target) return
      event.preventDefault()
      activate(target.id)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [activate])

  // --- render -------------------------------------------------------------

  const settingsSheet =
    settingsOpen && providerState ? (
      <Settings
        state={providerState}
        onState={setProviderState}
        onClose={() => setSettingsOpen(false)}
      />
    ) : null

  if (!active || startOpen) {
    return (
      <div className="app" {...tabDrop}>
        {tabs.length > 0 ? (
          <TabStrip
            tabs={tabs}
            activeId={activeId}
            startOpen
            onSelect={activate}
            onClose={closeTab}
            onNew={openStart}
            onCloseStart={() => setStartOpen(false)}
            onTearOff={moveToWindow}
          />
        ) : (
          <div className="titlebar-drag" />
        )}
        <Welcome
          recents={recentList}
          setupMessage={setupMessage}
          busy={busy}
          error={openError}
          onOpen={() => void chooseFile()}
          onOpenPath={(path) => void openByPath(path)}
          onForget={(path) => {
            forgetRecent(path)
            setRecentList(recents())
          }}
          onSettings={() => setSettingsOpen(true)}
        />
        {settingsSheet}
      </div>
    )
  }

  return (
    <div className="app" {...tabDrop}>
      <TabStrip
        tabs={tabs}
        activeId={activeId}
        onSelect={activate}
        onClose={closeTab}
        onNew={openStart}
        onCloseStart={() => setStartOpen(false)}
        onTearOff={moveToWindow}
      />
      <TopBar
        page={page}
        numPages={active.numPages}
        scale={active.scale}
        railOpen={railOpen}
        onToggleRail={() => setRailOpen((open) => !open)}
        onJump={jumpTo}
        onZoom={changeZoom}
        onZoomReset={() => patchTab(active.id, { scale: DEFAULT_SCALE })}
        onOpen={() => void chooseFile()}
        onSettings={() => setSettingsOpen(true)}
        modelLabel={model.label}
        modelTitle={model.title}
        needsSetup={Boolean(setupMessage)}
      />

      <main className="workspace">
        {railOpen && (
          <OutlineRail
            outline={active.outline}
            numPages={active.numPages}
            currentPage={page}
            onJump={jumpTo}
          />
        )}

        <div className="stage">
          {busy && (
            <div className="loading-strip">
              <div className="reading-bar" aria-hidden />
              <span>{busy}</span>
            </div>
          )}
          {openError && (
            <p className="banner">
              {openError}{' '}
              <button type="button" className="banner-action" onClick={() => setOpenError(null)}>
                Dismiss
              </button>
            </p>
          )}
          {active.docError && (
            <p className="banner">
              {active.docError}{' '}
              <button
                type="button"
                className="banner-action"
                onClick={() => void reregister(active.id)}
              >
                Retry
              </button>
            </p>
          )}
          {findOpen && (
            <FindBar
              pageTexts={active.pageTexts}
              onJump={jumpTo}
              onClose={() => setFindOpen(false)}
            />
          )}
          <Viewer
            key={active.id}
            pdf={active.pdf}
            layout={layout}
            scale={active.scale}
            highlightsByPage={marksByPage}
            flashId={flashId}
            jump={jump}
            initialScrollTop={active.scrollTop}
            scrollTop={metrics.scrollTop}
            viewport={metrics.viewport}
            onPageChange={setPage}
            onScroll={setMetrics}
            onSelect={setSelection}
            onFollowLink={(link, at) => void followLink(link, at)}
          />
        </div>

        <MarginRibbon
          layout={layout}
          scrollTop={metrics.scrollTop}
          viewport={metrics.viewport}
          marks={ribbon.markTicks}
          anchors={ribbon.anchorTicks}
          onJump={jumpTo}
        />

        <PanelResizer
          width={panelWidth}
          onResize={resizePanel}
          onNudge={(delta) => setPreferredPanelWidth((current) => current + delta)}
          onReset={() => resizePanel(DEFAULT_PANEL_WIDTH)}
        />

        <Panel
          width={panelWidth}
          tab={active.panelTab}
          onTab={(next: PanelTab) => patchTab(active.id, { panelTab: next })}
          conceptCount={active.concepts.length}
          markCount={active.marks.length}
          codeCount={active.codeMatches.length}
          scale={panelScale}
          onScaleBy={scalePanelBy}
          onScaleReset={() => setPanelScale(DEFAULT_PANEL_SCALE)}
        >
          {active.panelTab === 'concepts' && (
            <ConceptsTab
              status={active.conceptsStatus}
              error={active.conceptsError}
              concepts={active.concepts}
              currentPage={page}
              numPages={active.numPages}
              deeper={active.deeper}
              setupMessage={setupMessage}
              onExtract={() => void findConcepts(active.id)}
              onJump={jumpTo}
              onDeeper={(concept) => goDeeper(active.id, concept)}
              onOpenCode={
                active.repo
                  ? (path, from, to) => void openCode(active.id, path, from, to)
                  : undefined
              }
              onSettings={() => setSettingsOpen(true)}
            />
          )}
          {active.panelTab === 'ask' && (
            <AskTab
              chat={active.chat}
              selection={active.pinned}
              setupMessage={setupMessage}
              streaming={isStreaming(active)}
              repoName={active.repo?.name ?? null}
              docIndex={active.docIndex}
              onIndexDocument={() => void indexDocument(active.id)}
              attached={active.attached}
              attachError={active.attachError}
              attachable={tabs
                .filter(
                  (tab) =>
                    tab.id !== active.id &&
                    !active.attached.some((paper) => paper.path === tab.id),
                )
                .map((tab) => ({ id: tab.id, title: tab.title }))}
              onAttachTab={(id) => attachTab(active.id, id)}
              onAttachFiles={() => void attachFiles(active.id)}
              onDetach={(path) => detachPaper(active.id, path)}
              onOpenCode={
                active.repo
                  ? (path, from, to) => void openCode(active.id, path, from, to)
                  : undefined
              }
              onSend={(question) =>
                askInChat(active.id, 'chat', question, active.pinned ?? undefined)
              }
              onStop={() => stopAsk(active.id)}
              onClearSelection={() => patchTab(active.id, { pinned: null })}
              onJump={jumpTo}
              onSettings={() => setSettingsOpen(true)}
              onClear={() => patchTab(active.id, { chat: [] })}
            />
          )}
          {active.panelTab === 'code' && (
            <CodeTab
              repo={active.repo}
              concepts={active.concepts}
              matches={active.codeMatches}
              status={active.codeStatus}
              error={active.codeError}
              setupMessage={setupMessage}
              onLink={() => void linkRepo(active.id)}
              onUnlink={() =>
                patchTab(active.id, { repo: null, repoIndex: { indexed: false, progress: null, error: null }, codeMatches: [], codeStatus: 'idle' })
              }
              onMatch={() => void matchCode(active.id)}
              repoIndex={active.repoIndex}
              onIndexRepo={() => void indexRepo(active.id)}
              onExpand={(location) =>
                openCode(
                  active.id,
                  location.path,
                  location.startLine,
                  location.endLine,
                  location.reason,
                )
              }
              onSettings={() => setSettingsOpen(true)}
            />
          )}
          {active.panelTab === 'marks' && (
            <MarksTab
              marks={active.marks}
              onJump={jumpTo}
              onRemove={(id) =>
                patchTab(active.id, (current) => ({
                  marks: current.marks.filter((mark) => mark.id !== id),
                }))
              }
              onAsk={(mark) =>
                patchTab(active.id, {
                  pinned: { text: mark.text, page: mark.page },
                  panelTab: 'ask',
                })
              }
            />
          )}
        </Panel>
      </main>

      {selection && (
        <SelectionMenu
          selection={selection}
          onHighlight={addMark}
          onDefine={() => askAboutSelection('define')}
          onExplain={() => askAboutSelection('explain')}
          onAsk={() => {
            patchTab(active.id, {
              pinned: { text: selection.text, page: selection.page },
              panelTab: 'ask',
            })
            setSelection(null)
            clearSelection()
          }}
        />
      )}

      {citation && (
        <CitationPopup
          citation={citation}
          onGoToPage={(page) => {
            jumpTo(page)
            setCitation(null)
          }}
          onClose={() => setCitation(null)}
        />
      )}

      {codeView && <CodeModal view={codeView} onClose={() => setCodeView(null)} />}

      {settingsSheet}
    </div>
  )
}
