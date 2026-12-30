import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import type { ApiClient } from '@/api/client'
import type { ToolCallBlock } from '@/chat/types'
import { ToolCard } from '@/components/ToolCard/ToolCard'
import { codexPatchFiles } from './codexPatch'
import { I18nProvider } from '@/lib/i18n-context'

const diff = '@@ -1 +1 @@\n-const retries = 2;\n+const retries = 3;\n'
const path = '/workspace/client/retry.ts'

function renderPatch(changes: unknown) {
    const block: ToolCallBlock = {
        kind: 'tool-call', id: 'patch', localId: null, createdAt: 1, children: [],
        tool: {
            name: 'CodexPatch', id: 'patch', input: { changes }, state: 'completed',
            createdAt: 1, startedAt: 1, completedAt: 2, execStartedAt: null, execCompletedAt: null, description: null,
        },
    }
    return render(
        <I18nProvider><ToolCard api={{} as ApiClient} sessionId="session" metadata={null}
            terminalToolDisplayMode="detailed" disabled={false} onDone={() => {}} block={block} /></I18nProvider>
    )
}

describe('CodexPatch', () => {
    it('keeps non-contiguous hunks on the right files without re-diffing', () => {
        const files = codexPatchFiles({ unified_diff: [
            '--- a/x', '+++ b/x', '@@ -7 +7 @@', '-old', '+new', '@@ -91 +91 @@', '-foo', '+bar',
            '--- a/y', '+++ b/y', '@@ -13 +13 @@', '-a', '+b',
        ].join('\n') })
        expect(files.map(f => [f.path, f.diff?.sections.map(h => h.oldStart)])).toEqual([['x', [7, 91]], ['y', [13]]])
    })

    it.each([
        { [path]: { type: 'update', unified_diff: diff } },
        [{ path, kind: { type: 'update', move_path: null }, diff }],
    ])('shows one attributed hunk inline and in details', (changes) => {
        renderPatch(changes)
        const check = (view: Pick<typeof screen, 'getByText'>) => {
            expect(view.getByText(path)).toBeInTheDocument()
            expect(view.getByText('const retries = 2;')).toHaveAttribute('data-hapi-old-line', '1')
            expect(view.getByText('const retries = 3;')).toHaveAttribute('data-hapi-new-line', '1')
        }
        check(screen)
        fireEvent.click(screen.getByRole('button', { name: /Apply changes/ }))
        check(within(screen.getByRole('dialog')))
    })

    it('preserves move targets, hunk lines and literal additions and deletions', () => {
        renderPatch({
            'a/index.ts': { type: 'update', unified_diff: diff },
            'b/index.ts': { kind: { type: 'update', move_path: 'd/index.ts' }, diff: '@@ -7 +7 @@\n--- marker\n+++ marker' },
            'c/index.ts': { kind: { type: 'add' }, diff: 'literal content' },
            'e/index.ts': { type: 'delete', content: 'removed content' },
        })
        fireEvent.click(screen.getByRole('button', { name: /Apply changes/ }))
        const dialog = within(screen.getByRole('dialog'))
        expect(dialog.getByText('-- marker')).toHaveAttribute('data-hapi-old-line', '7')
        expect(dialog.getByText('++ marker')).toHaveAttribute('data-hapi-new-line', '7')
        fireEvent.click(dialog.getByText('b/index.ts → d/index.ts'))
        expect(dialog.queryByText('++ marker')).toBeNull()
        expect(dialog.getByText('literal content')).toHaveAttribute('data-hapi-new-line', '1')
        expect(dialog.getByText('removed content')).toHaveAttribute('data-hapi-old-line', '1')
    })

    it('defers multi-file patches that cannot fit inline until opening details', () => {
        let reads = 0
        const changes = Array.from({ length: 4 }, (_, i) => ({
            path: `file-${i}.ts`,
            get diff() {
                reads++
                return diff
            },
        }))
        renderPatch(changes)
        expect(reads).toBe(0)
        fireEvent.click(screen.getByRole('button', { name: /Apply changes/ }))
        expect(within(screen.getByRole('dialog')).getAllByText('const retries = 3;')).toHaveLength(4)
    })

    it('opens path-only details when no diff was supplied', () => {
        renderPatch({ [path]: { type: 'update' } })
        fireEvent.click(screen.getByRole('button', { name: /Apply changes/ }))
        const dialog = screen.getByRole('dialog')
        expect(within(dialog).getByText(path)).toBeInTheDocument()
        expect(dialog.querySelector('pre')).toBeNull()
    })
})
