import { describe, expect, it } from 'vitest';
import { frontMatterTitleValue } from './frontmatter-title';

const note = (front: string, body = '正文') => `---\n${front}\n---\n\n${body}`;

describe('frontMatterTitleValue', () => {
    it('returns the trimmed property title', () => {
        expect(frontMatterTitleValue(note('title: "  属性标题  "'))).toBe('属性标题');
        expect(frontMatterTitleValue(note('title: 属性标题\ntags: [环境]'))).toBe('属性标题');
    });

    it('returns null without front matter, without the field, or for an empty value', () => {
        expect(frontMatterTitleValue('正文')).toBeNull();
        expect(frontMatterTitleValue(note('tags: [环境]'))).toBeNull();
        expect(frontMatterTitleValue(note('title: ""'))).toBeNull();
        expect(frontMatterTitleValue(note('title:'))).toBeNull();
    });

    it('ignores non-string values and nested keys', () => {
        expect(frontMatterTitleValue(note('title:\n  - 属性标题'))).toBeNull();
        expect(frontMatterTitleValue(note('tags:\n  title: 内部'))).toBeNull();
    });
});
