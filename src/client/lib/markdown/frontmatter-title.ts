import { parseFrontMatter } from '@shared/markdown-utils'

/** frontmatter 里显式写的 title（trim 后）；没有 frontmatter、没有该字段或值不是字符串时返回 null。 */
export function frontMatterTitleValue(content: string): string | null {
  const value = parseFrontMatter(content).data.title
  return typeof value === 'string' && value.trim() ? value.trim() : null
}
