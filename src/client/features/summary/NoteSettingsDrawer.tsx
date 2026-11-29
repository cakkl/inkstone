import { useEffect, useState } from 'react'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import { computeSummaryPolicy, DEFAULT_NOTE_SUMMARY_SETTINGS } from '@shared/summary-policy'
import type { AiSummaryNoteMode } from '@shared/types'
import { ApiError, api } from '../../lib/api'
import { summaryFailure } from '../../lib/summary-errors'
import { t } from '../../lib/i18n'
import { Drawer, confirm } from '../../components/overlay'
import { Segmented, Switch } from '../../components/form'
import { useUi } from '../../store/ui'
import { useSession } from '../../store/session'
import { useNotes } from '../../store/notes'

type Tri = 'inherit' | 'on' | 'off'
type Page = 'root' | 'summary'

const toTri = (value: boolean | null | undefined): Tri => (value == null ? 'inherit' : value ? 'on' : 'off')
const fromTri = (value: Tri): boolean | null => (value === 'inherit' ? null : value === 'on')
const aiToTri = (mode: AiSummaryNoteMode | undefined): Tri =>
  mode === 'enabled' ? 'on' : mode === 'disabled' ? 'off' : 'inherit'

/** 笔记设置；摘要相关集中到子页面。入口须独立于摘要区，否则关闭摘要后再无入口。 */
export function NoteSettingsDrawer({ open, onClose, noteId, onChanged }: {
  open: boolean
  onClose: () => void
  noteId: string
  onChanged: () => void
}) {
  const toast = useUi((s) => s.toast)
  /** 实例关闭 AI 摘要后，这两段开关没有意义，直接不渲染。 */
  const instanceAiEnabled = useSession((s) => s.site?.aiSummary.enabled ?? true)
  /** 实例不允许自动摘要时，单篇的「自动生成」也不会生效。 */
  const instanceAuto = useSession((s) => s.site?.aiSummary.allowAutoGenerate ?? true)
  const siteAi = useSession((s) => s.site?.aiSummary)
  const userAi = useSession((s) => s.settings.aiSummary)
  /** 摘要与单篇设置随笔记同步，打开抽屉就能直接用，不必等接口。 */
  const note = useNotes((s) => s.notes[noteId])
  const [busy, setBusy] = useState(false)
  const [page, setPage] = useState<Page>('root')

  useEffect(() => {
    if (!open) setPage('root')
  }, [open])

  const settings = note?.summarySettings ?? DEFAULT_NOTE_SUMMARY_SETTINGS
  const policy = computeSummaryPolicy({
    instance: siteAi ?? { enabled: true, allowAutoGenerate: false },
    user: { enabled: userAi.enabled, autoGenerate: userAi.autoGenerate },
    note: settings,
    hasSummary: Boolean(note?.summary),
  })

  /** `success` 让调用方说明到底改了什么，避免所有开关都报「摘要已保存」。 */
  const apply = async (
    patch: Parameters<typeof api.notes.setSummarySettings>[1],
    success?: string,
  ) => {
    if (busy) return
    setBusy(true)
    try {
      const next = await api.notes.setSummarySettings(noteId, patch)
      // 本地立即生效，后续 sync 会以服务端值为准。
      useNotes.getState().setNoteSummarySettings(noteId, next.settings)
      useNotes.getState().setNoteSummary(noteId, next.summary)
      onChanged()
      toast({ title: success ?? t('summary.saved') })
    } catch (error) {
      // 改设置不是生成，断网时不该说成「无法生成摘要」。
      toast(error instanceof ApiError && error.isOffline
        ? { title: t('summary.offline_save'), tone: 'warning' }
        : summaryFailure(error))
    } finally {
      setBusy(false)
    }
  }

  const switchNotice = (feature: string, on: boolean) =>
    t(on ? 'workspace.note_ai_feature_on' : 'workspace.note_ai_feature_off', { feature })

  const ask = (title: string, description: string) =>
    confirm({ title, description, confirmLabel: t('workspace.disable_confirm'), tone: 'danger' })

  /** 三态开关的提示：开启/关闭按功能名说清，跟随默认单独一句。 */
  const triNotice = (feature: string, next: Tri, cleared?: string) =>
    next === 'inherit'
      ? t('workspace.note_inherit', { feature })
      : next === 'off' && cleared
        ? cleared
        : switchNotice(feature, next === 'on')

  const changeSummary = async (next: Tri) => {
    if (next === 'off' && !(await ask(t('workspace.note_disable_summary_title'), t('workspace.note_disable_summary_warning')))) return
    await apply(
      { summaryEnabled: fromTri(next) },
      triNotice(t('workspace.note_summary_section'), next, t('workspace.note_summary_cleared')),
    )
  }

  const changeAi = async (next: Tri) => {
    if (next === 'off' && !(await ask(t('workspace.note_disable_ai_title'), t('workspace.note_disable_ai_warning')))) return
    await apply(
      { aiMode: next === 'inherit' ? 'inherit' : next === 'on' ? 'enabled' : 'disabled' },
      triNotice(t('workspace.note_ai_section'), next, t('workspace.note_ai_cleared')),
    )
  }

  const summaryState = toTri(policy.summaryEnabled)
  const statusText = summaryState === 'off' ? t('workspace.note_off') : t('workspace.note_on')
  /** 上级关闭时下级没有意义：实例禁了 AI 或用户不用 AI 摘要，子页这两段都不渲染。 */
  const showAiSections = instanceAiEnabled && userAi.enabled && policy.aiEnabled && policy.summaryEnabled !== false

  /** 关闭总闸会删掉摘要与向量，先确认。 */
  const changeAiEnabled = async (next: boolean) => {
    if (!next && !(await ask(t('workspace.note_ai_disable_title'), t('workspace.note_ai_disable_warning')))) return
    await apply({ aiEnabled: next }, switchNotice(t('workspace.note_ai_master_section'), next))
  }

  return (
    <Drawer open={open} onClose={onClose} side="right" width={340} title={t('workspace.note_settings')}>
      {page === 'root' ? (
        <div className="px-4 py-1">
          <div className="flex items-center justify-between gap-4 border-b border-[var(--border-subtle)] py-3">
            <div className="min-w-0 flex-1">
              <div className="text-[13px] font-medium text-[var(--text-primary)]">{t('workspace.note_ai_master_section')}</div>
              <div className="mt-0.5 text-[11.5px] leading-relaxed text-[var(--text-tertiary)]">
                {t('workspace.note_ai_master_hint')}
              </div>
            </div>
            <Switch
              checked={policy.aiEnabled}
              onChange={(next) => void changeAiEnabled(next)}
              label={t('workspace.note_ai_master_section')}
            />
          </div>

          {policy.aiEnabled && (
            <div className="flex items-center justify-between gap-4 border-b border-[var(--border-subtle)] py-3">
              <div className="min-w-0 flex-1">
                <div className="text-[13px] font-medium text-[var(--text-primary)]">{t('workspace.note_ai_search_section')}</div>
                <div className="mt-0.5 text-[11.5px] leading-relaxed text-[var(--text-tertiary)]">
                  {t('workspace.note_ai_search_hint')}
                </div>
              </div>
              <Switch
                checked={policy.aiSearchEnabled}
                onChange={(next) => void apply(
                  { aiSearchEnabled: next },
                  switchNotice(t('workspace.note_ai_search_section'), next),
                )}
                label={t('workspace.note_ai_search_section')}
              />
            </div>
          )}

          <button
            type="button"
            className="flex w-full items-center gap-2 py-3 text-left transition-colors"
            onClick={() => setPage('summary')}
          >
            <span className="min-w-0 flex-1">
              <span className="block text-[13px] font-medium text-[var(--text-primary)]">{t('workspace.note_summary_section')}</span>
              <span className="mt-0.5 block text-[11.5px] text-[var(--text-tertiary)]">{statusText}</span>
            </span>
            <ChevronRight size={14} className="shrink-0 text-[var(--text-quaternary)]" />
          </button>
        </div>
      ) : (
        <div className="space-y-4 px-4 py-3">
          <button
            type="button"
            className="flex items-center gap-1 text-[12px] text-[var(--text-secondary)] transition-colors hover:text-[var(--text-primary)]"
            onClick={() => setPage('root')}
          >
            <ChevronLeft size={14} />
            {t('workspace.note_settings')}
          </button>

              <div className="space-y-2">
                <h3 className="px-1 text-[11px] font-semibold tracking-[0.06em] text-[var(--text-quaternary)]">
                  {t('workspace.note_summary_section')}
                </h3>
                <Segmented
                  value={summaryState}
                  disabled={busy}
                  onChange={(value) => void changeSummary(value)}
                  options={[
                    { value: 'inherit', label: t('workspace.note_summary_auto') },
                    { value: 'on', label: t('workspace.note_on') },
                    { value: 'off', label: t('workspace.note_off') },
                  ]}
                />
                <p className="text-[11.5px] leading-relaxed text-[var(--text-tertiary)]">
                  {t('workspace.note_summary_hint')}
                </p>
              </div>

              {showAiSections && (
                <>
                  <div className="space-y-2 border-t border-[var(--border-subtle)] pt-3">
                    <h3 className="px-1 text-[11px] font-semibold tracking-[0.06em] text-[var(--text-quaternary)]">
                      {t('workspace.note_ai_section')}
                    </h3>
                    <Segmented
                      value={aiToTri(settings.aiMode)}
                      disabled={busy}
                      onChange={(value) => void changeAi(value)}
                      options={[
                        { value: 'inherit', label: t('workspace.note_summary_auto') },
                        { value: 'on', label: t('workspace.note_on') },
                        { value: 'off', label: t('workspace.note_off') },
                      ]}
                    />
                  </div>

                  {instanceAuto && userAi.autoGenerate && policy.aiMode !== 'disabled' && (
                    <div className="space-y-2 border-t border-[var(--border-subtle)] pt-3">
                      <h3 className="px-1 text-[11px] font-semibold tracking-[0.06em] text-[var(--text-quaternary)]">
                        {t('workspace.note_auto_section')}
                      </h3>
                      <Segmented
                        value={toTri(settings.autoGenerate)}
                        disabled={busy}
                        onChange={(value) => void apply(
                          { autoGenerate: fromTri(value) },
                          triNotice(t('workspace.note_auto_section'), value),
                        )}
                        options={[
                          { value: 'inherit', label: t('workspace.note_summary_auto') },
                          { value: 'on', label: t('workspace.note_on') },
                          { value: 'off', label: t('workspace.note_off') },
                        ]}
                      />
                    </div>
                  )}
                </>
              )}
        </div>
      )}
    </Drawer>
  )
}
