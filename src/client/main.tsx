import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './styles/inter.css'
import './styles/app.css'
import './styles/summary.css'
import { App } from './App'
import * as i18n from './lib/i18n'
import { useSession } from './store/session'
import { LOCALE_STORAGE_KEY, UI_STORAGE_KEY } from './lib/runtime'
import { installViewportSizing } from './lib/viewport'

installViewportSizing()

async function start(): Promise<void> {
  if (import.meta.env.MODE === 'demo') {
    localStorage.removeItem(UI_STORAGE_KEY)
    localStorage.removeItem(LOCALE_STORAGE_KEY)
    const { installDemoRuntime } = await import('./demo/runtime')
    await installDemoRuntime()
  }

  const sharePage = location.pathname.startsWith('/s/')

  // 外壳不在这里预取：未登录时它连带 notes/overlay（约 116 KB）用不上；改由拿到缓存会话后触发。
  // App / i18n / session 都是首帧必需，静态导入让它们进同一个 chunk，少一整波往返。
  performance.mark('inkstone:modules-ready')
  if (!sharePage)
    void useSession.getState().load()
  await i18n.initI18n()
  performance.mark('inkstone:i18n-ready')
  const container = document.getElementById('root')
  if (!container) throw new Error(i18n.t("app.missing_root_mount_point"))
  createRoot(container).render(
    <StrictMode>
      <App />
    </StrictMode>,
  )
}

void start()
