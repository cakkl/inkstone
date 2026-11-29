import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { AlertCircle } from 'lucide-react'
import { Button, IconButton } from '../../components/primitives'
import { useClickOutside, useEscape } from '../../components/overlay'
import { t } from '../../lib/i18n'
import { getVisibleViewport } from '../../lib/viewport'
import { frontMatterTitleValue } from '../../lib/markdown/frontmatter-title'
import { useNotes } from '../../store/notes'

const FINE_POINTER = '(hover: hover) and (pointer: fine)'
const CLOSE_DELAY = 150
const GAP = 6
const MARGIN = 8

/**
 * 属性 title 与笔记标题不一致时的入口：标题栏感叹号 + 气泡。
 * 桌面悬浮展开、触屏点一下展开；点外部、Esc 或鼠标移开（仅桌面）收起。
 * 气泡里只有一个动作：把笔记标题改成属性标题。不自动改，免得编辑 YAML 时级联改写别人的双链。
 */
export function FrontMatterTitleNotice({ noteId, noteTitle, content }: {
  noteId: string
  noteTitle: string
  content: string
}) {
  const editTitle = useNotes((state) => state.editTitle)
  const propertyTitle = useMemo(() => frontMatterTitleValue(content), [content])
  const conflict = propertyTitle && propertyTitle !== noteTitle.trim() ? propertyTitle : null
  const [open, setOpen] = useState(false)
  const [position, setPosition] = useState<{ top: number; left: number } | null>(null)
  const wrapRef = useRef<HTMLDivElement>(null)
  const bubbleRef = useRef<HTMLDivElement>(null)
  const closeTimer = useRef(0)
  // 触屏点开的气泡不跟指针离开走（移动端浏览器 tap 后可能补发 mouse 类型的离开事件）。
  const keepOpenOnLeave = useRef(false)
  const cancelClose = useCallback(() => window.clearTimeout(closeTimer.current), [])
  const close = useCallback(() => {
    cancelClose()
    setOpen(false)
  }, [cancelClose])

  useEscape(open, close)
  useClickOutside([wrapRef], open, close)
  useEffect(() => () => window.clearTimeout(closeTimer.current), [])
  // 冲突消失（属性改回或笔记标题改成一致）时收起气泡。
  useEffect(() => {
    if (!conflict) close()
  }, [conflict, close])

  // 气泡用 fixed 定位，按视口夹取；下方放不下就翻到按钮上方。
  useLayoutEffect(() => {
    if (!open || !conflict) {
      setPosition(null)
      return
    }
    const anchor = wrapRef.current?.getBoundingClientRect()
    const bubble = bubbleRef.current?.getBoundingClientRect()
    if (!anchor || !bubble) return
    const viewport = getVisibleViewport()
    const left = Math.min(
      Math.max(viewport.left + MARGIN, anchor.left),
      viewport.right - MARGIN - bubble.width,
    )
    const below = anchor.bottom + GAP
    const top = below + bubble.height <= viewport.bottom - MARGIN
      ? below
      : Math.max(viewport.top + MARGIN, anchor.top - GAP - bubble.height)
    setPosition({ top, left })
  }, [open, conflict])

  if (!conflict) return null

  return (
    <div
      ref={wrapRef}
      className="relative inline-flex shrink-0"
      onPointerEnter={(event) => {
        if (event.pointerType !== 'mouse') return
        if (typeof window.matchMedia !== 'function' || !window.matchMedia(FINE_POINTER).matches) return
        keepOpenOnLeave.current = false
        cancelClose()
        setOpen(true)
      }}
      onPointerDown={(event) => {
        if (event.pointerType !== 'mouse') keepOpenOnLeave.current = true
      }}
      onPointerLeave={(event) => {
        // 触屏 tap 之后浏览器同样派发 pointerleave，按它收起会变成「闪一下」。
        if (event.pointerType !== 'mouse' || keepOpenOnLeave.current) return
        cancelClose()
        closeTimer.current = window.setTimeout(() => setOpen(false), CLOSE_DELAY)
      }}
    >
      <IconButton
        label={t('workspace.frontmatter_title_notice')}
        size="sm"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(true)}
      >
        <AlertCircle size={13.5} className="text-[var(--warning)]"/>
      </IconButton>
      {open && (
        <div
          ref={bubbleRef}
          role="dialog"
          aria-label={t('workspace.frontmatter_title_notice')}
          className="anim-fade fixed z-[500] w-[min(320px,calc(100vw-16px))] rounded-[var(--r-md)] border border-[var(--border-default)] bg-[var(--bg-overlay)] px-3 py-2.5 text-[12px] leading-relaxed shadow-[var(--shadow-pop)]"
          style={{ top: position?.top ?? 0, left: position?.left ?? 0, visibility: position ? 'visible' : 'hidden' }}
        >
          <p className="mb-2 break-words text-[var(--text-secondary)]">
            {t('workspace.frontmatter_title_mismatch', { title: conflict })}
          </p>
          <Button
            size="sm"
            variant="secondary"
            onClick={() => {
              close()
              editTitle(noteId, conflict)
            }}
          >
            {t('workspace.frontmatter_title_sync')}
          </Button>
        </div>
      )}
    </div>
  )
}
