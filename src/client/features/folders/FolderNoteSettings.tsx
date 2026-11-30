import { useEffect, useState } from 'react'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import type { Folder, FolderNoteSettings as Settings } from '@shared/types'
import { api, ApiError } from '../../lib/api'
import { t } from '../../lib/i18n'
import { Drawer } from '../../components/overlay'
import { Segmented, Switch } from '../../components/form'
import { Button } from '../../components/primitives'
import { useUi } from '../../store/ui'
import { useSession } from '../../store/session'
import { useNotes } from '../../store/notes'

/** 三态：跟随用户 / 开启 / 关闭。文件夹层没有「继承父文件夹」的概念。 */
type Tri = 'inherit' | 'on' | 'off'
type Page = 'root' | 'summary'

const toTri = (value: boolean | null | undefined): Tri => (value == null ? 'inherit' : value ? 'on' : 'off')
const fromTri = (value: Tri): boolean | null => (value === 'inherit' ? null : value === 'on')

const EMPTY: Settings = {
  summaryEnabled: null,
  aiMode: null,
  autoGenerate: null,
  aiEnabled: null,
  aiSearchEnabled: null,
}

const triOptions = (): { value: Tri; label: string }[] => [
  { value: 'inherit', label: t('workspace.note_summary_auto') },
  { value: 'on', label: t('workspace.note_on') },
  { value: 'off', label: t('workspace.note_off') },
]

/**
 * 文件夹级默认设置：新建笔记时自动套用，避免「忘了关 AI」。
 * 结构与笔记设置一致：根页放 AI 总闸与语义搜索，摘要收进子页。
 */
export function FolderNoteSettings({ open, folder, onClose }: {
  open: boolean
  folder: Folder | null
  onClose: () => void
}) {
  const toast = useUi((s) => s.toast)
  const patchFolder = useNotes((s) => s.patchFolder)
  const instanceAi = useSession((s) => s.site?.aiSummary.enabled ?? true)
  const instanceAuto = useSession((s) => s.site?.aiSummary.allowAutoGenerate ?? true)
  const [page, setPage] = useState<Page>('root')
  const [includeChildren, setIncludeChildren] = useState(false)
  const [applying, setApplying] = useState(false)

  useEffect(() => {
    if (!open) {
      setPage('root')
      setIncludeChildren(false)
    }
  }, [open])

  const settings = folder?.noteSettings ?? EMPTY
  const aiEnabled = settings.aiEnabled !== false

  const update = (patch: Partial<Settings>) => {
    if (!folder) return
    patchFolder(folder.id, { noteSettings: patch })
  }

  const applyToExisting = async () => {
    if (!folder || applying) return
    setApplying(true)
    try {
      const result = await api.folders.applyNoteSettings(folder.id, includeChildren)
      toast({ title: t('folders.apply_done', { value0: result.applied }), tone: 'success' })
    } catch (error) {
      toast({
        title: t('common.action_failed'),
        description: error instanceof ApiError ? error.message : String(error),
        tone: 'danger',
      })
    } finally {
      setApplying(false)
    }
  }

  const summaryState = toTri(settings.summaryEnabled)
  /** 摘要面板关闭时，下方的 AI 摘要 / 自动生成对新建笔记没有意义，跟着隐藏。 */
  const showAiSections = instanceAi && aiEnabled && settings.summaryEnabled !== false

  return (
    <Drawer open={open} onClose={onClose} title={t('folders.note_defaults')} width={380}>
      {folder && (page === 'root' ? (
        <div className="px-4 py-1">
          <p className="py-3 text-[11.5px] leading-relaxed text-[var(--text-tertiary)]">
            {t('folders.note_defaults_hint')}
          </p>

          {instanceAi && (
            <div className="flex items-center justify-between gap-4 border-t border-[var(--border-subtle)] py-3">
              <div className="min-w-0 flex-1">
                <div className="text-[13px] font-medium text-[var(--text-primary)]">{t('folders.note_defaults_ai')}</div>
                <div className="mt-0.5 text-[11.5px] leading-relaxed text-[var(--text-tertiary)]">
                  {t('workspace.note_ai_master_hint')}
                </div>
              </div>
              <Segmented
                value={toTri(settings.aiEnabled)}
                onChange={(value) => update({ aiEnabled: fromTri(value) })}
                options={triOptions()}
              />
            </div>
          )}

          {instanceAi && aiEnabled && (
            <div className="flex items-center justify-between gap-4 border-t border-[var(--border-subtle)] py-3">
              <div className="min-w-0 flex-1">
                <div className="text-[13px] font-medium text-[var(--text-primary)]">{t('folders.note_defaults_search')}</div>
                <div className="mt-0.5 text-[11.5px] leading-relaxed text-[var(--text-tertiary)]">
                  {t('workspace.note_ai_search_hint')}
                </div>
              </div>
              <Segmented
                value={toTri(settings.aiSearchEnabled)}
                onChange={(value) => update({ aiSearchEnabled: fromTri(value) })}
                options={triOptions()}
              />
            </div>
          )}

          <button
            type="button"
            className="flex w-full items-center gap-2 border-t border-[var(--border-subtle)] py-3 text-left transition-colors"
            onClick={() => setPage('summary')}
          >
            <span className="min-w-0 flex-1">
              <span className="block text-[13px] font-medium text-[var(--text-primary)]">{t('folders.note_defaults_summary')}</span>
              <span className="mt-0.5 block text-[11.5px] text-[var(--text-tertiary)]">
                {summaryState === 'off' ? t('workspace.note_off') : summaryState === 'on' ? t('workspace.note_on') : t('workspace.note_summary_auto')}
              </span>
            </span>
            <ChevronRight size={14} className="shrink-0 text-[var(--text-quaternary)]" />
          </button>

          <div className="space-y-2.5 border-t border-[var(--border-subtle)] py-4">
            <label className="flex items-center justify-between gap-3 text-[12.5px] text-[var(--text-secondary)]">
              <span>{t('folders.includes_subfolders')}</span>
              <Switch
                checked={includeChildren}
                onChange={setIncludeChildren}
                label={t('folders.includes_subfolders')}
              />
            </label>
            <p className="text-[11.5px] leading-relaxed text-[var(--text-tertiary)]">
              {t('folders.apply_existing_hint')}
            </p>
            <Button
              variant="secondary"
              block
              loading={applying}
              disabled={!folder.noteSettings}
              onClick={() => void applyToExisting()}
            >
              {t('folders.apply_to_existing')}
            </Button>
          </div>
        </div>
      ) : (
        <div className="space-y-4 px-4 py-3">
          <button
            type="button"
            className="flex items-center gap-1 text-[12px] text-[var(--text-secondary)] transition-colors hover:text-[var(--text-primary)]"
            onClick={() => setPage('root')}
          >
            <ChevronLeft size={14} />
            {t('folders.note_defaults')}
          </button>

          <div className="space-y-2">
            <h3 className="px-1 text-[11px] font-semibold tracking-[0.06em] text-[var(--text-quaternary)]">
              {t('folders.note_defaults_summary')}
            </h3>
            <Segmented
              value={summaryState}
              onChange={(value) => update({ summaryEnabled: fromTri(value) })}
              options={triOptions()}
            />
            <p className="text-[11.5px] leading-relaxed text-[var(--text-tertiary)]">
              {t('folders.note_defaults_summary_hint')}
            </p>
          </div>

          {showAiSections && (
            <>
              <div className="space-y-2 border-t border-[var(--border-subtle)] pt-3">
                <h3 className="px-1 text-[11px] font-semibold tracking-[0.06em] text-[var(--text-quaternary)]">
                  {t('folders.note_defaults_summary_mode')}
                </h3>
                <Segmented
                  value={settings.aiMode === 'enabled' ? 'on' : settings.aiMode === 'disabled' ? 'off' : 'inherit'}
                  onChange={(value) => update({
                    aiMode: value === 'inherit' ? null : value === 'on' ? 'enabled' : 'disabled',
                  })}
                  options={triOptions()}
                />
              </div>

              {instanceAuto && (
                <div className="space-y-2 border-t border-[var(--border-subtle)] pt-3">
                  <h3 className="px-1 text-[11px] font-semibold tracking-[0.06em] text-[var(--text-quaternary)]">
                    {t('folders.note_defaults_auto')}
                  </h3>
                  <Segmented
                    value={toTri(settings.autoGenerate)}
                    onChange={(value) => update({ autoGenerate: fromTri(value) })}
                    options={triOptions()}
                  />
                </div>
              )}
            </>
          )}
        </div>
      ))}
    </Drawer>
  )
}
