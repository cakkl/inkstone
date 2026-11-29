import { ApiError } from './api'
import { t } from './i18n'

/**
 * 摘要相关请求失败的统一提示：断网、额度耗尽、服务不可用各有自己的文案，
 * 其余才落到「生成失败」。四处调用（笔记设置、摘要面板、两个设置页）共用这一份。
 */
export function summaryFailure(error: unknown): { title: string; tone: 'warning' | 'danger' } {
  if (error instanceof ApiError) {
    // 断网是环境问题，不该说成「生成失败」。
    if (error.isOffline) return { title: t('summary.offline'), tone: 'warning' }
    if (error.code === 'ai_quota_exhausted') return { title: t('summary.quota'), tone: 'danger' }
    if (error.code === 'ai_not_configured') return { title: t('summary.not_configured'), tone: 'danger' }
    if (error.code === 'ai_unavailable') return { title: t('summary.unavailable'), tone: 'danger' }
  }
  return { title: t('summary.failed'), tone: 'danger' }
}
