import { beforeAll, describe, expect, it, vi } from 'vitest'
import mermaid from 'mermaid'

beforeAll(() => {
  // jsdom 没有 canvas 实现，measureText 会刷 "Not implemented" 警告；强制回退到内置测量。
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
})

// 既有配置必须始终被接受：enhance.ts 的 initializeMermaid 用的就是这一组字段。
describe('mermaid 运行时兼容性', () => {
  it('initialize 接受现有配置', () => {
    expect(() =>
      mermaid.initialize({
        startOnLoad: false,
        theme: 'dark',
        securityLevel: 'strict',
        suppressErrorRendering: true,
        themeVariables: { fontSize: '13px', background: 'transparent' },
      }),
    ).not.toThrow()
  })

  it('parse 接受有效语法、拒绝无效语法', async () => {
    mermaid.initialize({ startOnLoad: false, theme: 'default', securityLevel: 'strict' })
    await expect(mermaid.parse('graph TD; A-->B;')).resolves.toBeTruthy()
    await expect(mermaid.parse('graph TD; A-->')).rejects.toThrow()
  })

  // enhance.ts 的调用形态：render(id, source, container)。第三参在 v12 是容器元素，v13 忽略但仍接受。
  it('render 返回含标签的 SVG', async () => {
    mermaid.initialize({ startOnLoad: false, theme: 'default', securityLevel: 'strict' })
    const host = document.createElement('div')
    const { svg } = await mermaid.render('ink-compat-flowchart', 'flowchart TD\n  A[开始] --> B[结束]', host)
    expect(svg.startsWith('<svg')).toBe(true)
    expect(svg).toContain('开始')
    expect(svg).toContain('结束')
  })

  it.each([
    ['flowchart', 'flowchart LR\n  A[开始] --> B[结束]', ['开始', '结束']],
    ['sequenceDiagram', 'sequenceDiagram\n  Alice->>Bob: Hello\n  Bob-->>Alice: Hi', ['Alice', 'Bob', 'Hello']],
    ['classDiagram', 'classDiagram\n  class Foo\n  Foo : +bar()', ['Foo', 'bar']],
    ['stateDiagram-v2', 'stateDiagram-v2\n  [*] --> Still\n  Still --> [*]', ['Still']],
    ['erDiagram', 'erDiagram\n  CUSTOMER ||--o{ ORDER : places', ['CUSTOMER', 'ORDER']],
    ['gantt', 'gantt\n  title Demo\n  dateFormat YYYY-MM-DD\n  section A\n  Task1 :a1, 2024-01-01, 30d', ['Demo', 'Task1']],
    ['pie', 'pie title Pets\n  "Dogs" : 386\n  "Cats" : 85', ['Pets', 'Dogs', 'Cats']],
    ['mindmap', 'mindmap\n  root\n    child1\n    child2', ['root', 'child1']],
  ])('%s 能渲染成 SVG', async (name, source, labels) => {
    mermaid.initialize({ startOnLoad: false, theme: 'default', securityLevel: 'strict' })
    const { svg } = await mermaid.render(`ink-compat-${name}`, source)
    expect(svg.startsWith('<svg')).toBe(true)
    for (const label of labels)
      expect(svg).toContain(label)
  })

  it('render 对无效语法抛错（错误展示路径依赖此行为）', async () => {
    mermaid.initialize({ startOnLoad: false, theme: 'default', securityLevel: 'strict' })
    await expect(mermaid.render('ink-compat-invalid', 'graph TD; A-->')).rejects.toThrow()
  })

  it('严格模式下不把图例里的脚本标签原样注入 SVG', async () => {
    mermaid.initialize({ startOnLoad: false, theme: 'default', securityLevel: 'strict' })
    const { svg } = await mermaid.render('ink-compat-strict', 'graph TD\n  A["<script>alert(1)</script>"] --> B')
    expect(svg).not.toMatch(/<script[\s>]/i)
  })
})
