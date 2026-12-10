import { lazy, Suspense, useEffect, useLayoutEffect, useState } from 'react'
import { ConfirmHost } from './components/overlay'
import { Toaster } from './components/feedback'
import { Spinner, Button } from './components/primitives'
import { ErrorBoundary } from './components/ErrorBoundary'
import { LoginPage } from './features/auth/LoginPage'
import { dismissBootScreen } from './lib/boot'
import { t, useLocale } from './lib/i18n'
import { startRetryChain } from './lib/retry-chain'
import { initializePwa, requestOfflineWarmup } from './store/pwa'
import { useSession, watchSystemTheme } from './store/session'

const AppShell = lazy(() =>
  import('./features/shell/AppShell').then((module) => ({ default: module.AppShell })),
)
const SharePage = lazy(() =>
  import('./features/share/SharePage').then((module) => ({ default: module.SharePage })),
)

/** 会话失败后的自动重试间隔；用尽即停，之后只能等 online 事件或用户点重试。 */
const UNAVAILABLE_RETRY_DELAYS_MS = [3_000, 8_000, 20_000, 45_000] as const

export function App() {

  useLocale()
  const status = useSession((s) => s.status)
  const load = useSession((s) => s.load)
  const [slowSession, setSlowSession] = useState(false)
  const [shareSlug] = useState(() => {
    const match = /^\/s\/([A-Za-z0-9_-]+)/.exec(location.pathname)
    return match?.[1] ?? null
  })

  // 会话加载由 main.tsx 在渲染前发起；这里不再调一次，否则瞬时失败会立刻补发第二个请求。

  useLayoutEffect(() => {
    performance.mark('inkstone:app-mounted')
  }, [])

  useEffect(() => watchSystemTheme(), [])

  useEffect(() => {
    initializePwa()
  }, [])

  useEffect(() => {
    // 只预热已登录场景：登录页与断网失败态不需要拉 7.6 MB。
    if (!shareSlug && status === 'authed') requestOfflineWarmup()
  }, [shareSlug, status])

  useEffect(() => {
    if (shareSlug || status === 'anonymous' || status === 'unavailable') dismissBootScreen()
  }, [status, shareSlug])

  useEffect(() => {
    if (shareSlug || status !== 'loading') {
      setSlowSession(false)
      return
    }
    // 会话迟迟没有结果时别一直盖着启动图：2 秒后露出可重试界面。
    const timer = window.setTimeout(() => {
      setSlowSession(true)
      dismissBootScreen()
    }, 2000)
    return () => window.clearTimeout(timer)
  }, [shareSlug, status])

  useEffect(() => {
    if (shareSlug || status !== 'unavailable') return
    const retry = () => { void load() }
    const onVisible = () => { if (!document.hidden) retry() }
    window.addEventListener('online', retry)
    document.addEventListener('visibilitychange', onVisible)
    // 超时 / 5xx 不触发 online，窗口也一直可见，靠有限次退避兜住才不卡死。
    // 最后一拍排在会话请求 30 s 超时之后，否则「挂起到超时」一次机会都没有。
    const stop = startRetryChain({
      delays: UNAVAILABLE_RETRY_DELAYS_MS,
      shouldRun: () => navigator.onLine && !document.hidden,
      run: retry,
    }, {
      setTimeout: (callback, delayMs) => window.setTimeout(callback, delayMs),
      clearTimeout: (id) => window.clearTimeout(id),
    })
    return () => {
      stop()
      window.removeEventListener('online', retry)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [shareSlug, status, load])

  if (shareSlug) {
    return (
      <>
        <ErrorBoundary>
          <Suspense fallback={<PageFallback />}>
            <SharePage slug={shareSlug} />
          </Suspense>
        </ErrorBoundary>
        <Toaster />
      </>
    )
  }

  return (
    <>
      <ErrorBoundary>
        {status === 'loading' && (slowSession
          ? <LoadingScreen onRetry={() => { void load() }} message={t('common.loading')} />
          : <div className="h-full" />)}
        {status === 'unavailable' && (
          <LoadingScreen onRetry={() => { void load() }} message={t('session.could_not_connect_to_the_server')} />
        )}
        {status === 'anonymous' && <LoginPage />}
        {status === 'authed' && (
          <Suspense fallback={<PageFallback />}>
            <AppShell />
          </Suspense>
        )}
      </ErrorBoundary>
      <Toaster />
      <ConfirmHost />
    </>
  )
}

function LoadingScreen({ onRetry, message }: { onRetry: () => void; message: string }) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 bg-[var(--bg-base)] px-6 text-center">
      <Spinner size={18} />
      <div className="max-w-[36ch] text-[12.5px] leading-relaxed text-[var(--text-tertiary)]">
        {message}
      </div>
      <Button size="sm" variant="secondary" onClick={onRetry}>{t("common.retry")}</Button>
    </div>
  )
}

function PageFallback() {
  return (
    <div
      role="status"
      aria-label={t("common.loading")}
      className="flex h-full items-center justify-center bg-[var(--bg-base)] text-[var(--text-tertiary)]"
    >
      <Spinner size={18} />
    </div>
  )
}
