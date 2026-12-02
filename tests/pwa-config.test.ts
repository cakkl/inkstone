import { describe, expect, it } from 'vitest'
import { Script } from 'node:vm'
import { inkstonePwa } from '../pwa.config'

type Chunk = {
  type: 'chunk'
  fileName: string
  code: string
  isEntry: boolean
  imports: string[]
  facadeModuleId: string | null
  viteMetadata?: { importedCss?: Set<string> }
}

const chunk = (fileName: string, facadeModuleId: string | null, imports: string[] = [], isEntry = false): Chunk => ({
  type: 'chunk',
  fileName,
  code: `/* ${fileName} */`,
  isEntry,
  imports,
  facadeModuleId,
})

/** 与真实构建同形的 bundle：入口、外壳、Workspace（会带进 CodeMirror）、一个纯资源。 */
function buildBundle(): Record<string, Chunk | { type: 'asset'; fileName: string; source: string }> {
  return {
    'assets/index-hash.js': chunk('assets/index-hash.js', '/src/client/main.tsx', ['assets/runtime-hash.js', 'assets/initial-hash.js'], true),
    'assets/runtime-hash.js': chunk('assets/runtime-hash.js', null),
    'assets/initial-hash.js': chunk('assets/initial-hash.js', '/src/client/App.tsx', ['assets/runtime-hash.js']),
    'assets/shell-hash.js': chunk('assets/shell-hash.js', '/src/client/features/shell/AppShell.tsx', ['assets/initial-hash.js']),
    'assets/workspace-hash.js': chunk('assets/workspace-hash.js', '/src/client/features/workspace/Workspace.tsx', ['assets/shell-hash.js']),
    'assets/editor-hash.js': chunk('assets/editor-hash.js', null),
    'assets/initial-hash.css': { type: 'asset', fileName: 'assets/initial-hash.css', source: '.a{}' },
    'index.html': {
      type: 'asset',
      fileName: 'index.html',
      source: '<script type="module" src="/assets/index-hash.js"></script><link rel="stylesheet" href="/assets/initial-hash.css">',
    },
  }
}

function generate(): string {
  const plugin = inkstonePwa()
  const emitted: { fileName: string; source: string }[] = []
  const generateBundle = plugin.generateBundle as unknown as (
    this: { emitFile: (file: { type: 'asset'; fileName: string; source: string }) => void },
    options: Record<string, never>,
    bundle: ReturnType<typeof buildBundle>,
  ) => void
  generateBundle.call(
    { emitFile: (file) => emitted.push(file) },
    {},
    buildBundle(),
  )
  const sw = emitted.find((file) => file.fileName === 'sw.js')
  if (!sw) throw new Error('插件没有产出 sw.js')
  return sw.source
}

const readArray = (source: string, name: string): string[] => {
  const match = new RegExp(`const ${name} = (\\[[^\\]]*\\])`).exec(source)
  if (!match) throw new Error(`生成的 sw.js 缺少 ${name}`)
  return JSON.parse(match[1]) as string[]
}

describe('inkstonePwa service worker', () => {
  // 模板字符串里出现未转义的反引号会直接破坏产物，而这类错误只有构建后才暴露。
  it('产出语法合法的 sw.js', () => {
    // 只解析不执行：顶层会访问 self.addEventListener，执行会抛出无关的运行时错误。
    expect(() => new Script(generate())).not.toThrow()
  })

  it('核心预缓存不包含 Workspace 及其编辑器依赖', () => {
    const core = readArray(generate(), 'CORE_URLS')
    expect(core).toContain('/assets/shell-hash.js')
    expect(core).toContain('/assets/initial-hash.js')
    expect(core).not.toContain('/assets/workspace-hash.js')
    expect(core).not.toContain('/assets/editor-hash.js')
  })

  it('导航走缓存优先，且区分「投放校验」与「读取校验」', () => {
    const source = generate()
    expect(source).toContain("if (request.mode === 'navigate')")
    expect(source).toContain('revalidateShell(request)')
    expect(source).toContain('async function shellIsServableFromCache')
    expect(source).toContain('async function allShellAssetsCached')
  })

  it('离线清单仍然覆盖全部产物', () => {
    const all = readArray(generate(), 'ALL_OFFLINE_URLS')
    expect(all).toContain('/assets/workspace-hash.js')
    expect(all).toContain('/index.html'.replace('/index.html', '/'))
  })
})
