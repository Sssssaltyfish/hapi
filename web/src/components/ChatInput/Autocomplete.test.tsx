import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Suggestion } from '@/hooks/useActiveSuggestions'
import { Autocomplete } from './Autocomplete'
import { I18nProvider } from '@/lib/i18n-context'

function suggestion(key: string): Suggestion {
    return {
        key,
        text: key,
        label: key,
    }
}

describe('Autocomplete', () => {
    let originalScrollIntoView: typeof HTMLElement.prototype.scrollIntoView | undefined
    let scrollIntoView: ReturnType<typeof vi.fn>

    beforeEach(() => {
        originalScrollIntoView = HTMLElement.prototype.scrollIntoView
        scrollIntoView = vi.fn()
        Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
            configurable: true,
            value: scrollIntoView,
        })
    })

    afterEach(() => {
        if (originalScrollIntoView) {
            Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
                configurable: true,
                value: originalScrollIntoView,
            })
        } else {
            delete (HTMLElement.prototype as Partial<HTMLElement>).scrollIntoView
        }
        vi.restoreAllMocks()
    })

    it('lets selected rows reach both edges of the overlay', () => {
        const { container } = render(
            <Autocomplete
                suggestions={[suggestion('first'), suggestion('second')]}
                selectedIndex={1}
                onSelect={vi.fn()}
            />,
            { wrapper: I18nProvider }
        )

        const list = container.firstElementChild
        expect(list).not.toHaveClass('pt-1')
        expect(list).not.toHaveClass('pb-1')
        expect(screen.getByRole('option', { name: 'second' })).toHaveClass(
            'bg-[var(--app-button)]',
            'text-[var(--app-button-text)]'
        )
    })

    it('scrolls on keyboard movement but not when a refresh inserts rows above the selection', () => {
        const { rerender } = render(
            <Autocomplete
                suggestions={[suggestion('first'), suggestion('second')]}
                selectedIndex={0}
                navigation={0}
                onSelect={vi.fn()}
            />,
            { wrapper: I18nProvider }
        )
        expect(scrollIntoView).toHaveBeenCalledTimes(1)

        scrollIntoView.mockClear()
        rerender(
            <Autocomplete
                suggestions={[suggestion('new'), suggestion('first'), suggestion('second')]}
                selectedIndex={1}
                navigation={0}
                onSelect={vi.fn()}
            />
        )

        expect(scrollIntoView).not.toHaveBeenCalled()
        rerender(<Autocomplete suggestions={[suggestion('new'), suggestion('first'), suggestion('second')]}
            selectedIndex={2} navigation={1} onSelect={vi.fn()} />)
        expect(scrollIntoView).toHaveBeenCalledOnce()
    })

    it('exposes the inactive group control and keeps the selected index', () => {
        const onSelect = vi.fn()
        render(<Autocomplete suggestions={[
            suggestion('active'),
            { key: 'toggle', text: '', label: 'Inactive sessions', action: { expanded: false, onSelect: vi.fn() } },
            suggestion('file'),
        ]} selectedIndex={1} onSelect={onSelect} />, { wrapper: I18nProvider })
        const toggle = screen.getByRole('option', { name: 'Inactive sessions' })
        expect(toggle).toHaveAttribute('aria-expanded', 'false')
        fireEvent.click(toggle)
        expect(onSelect).toHaveBeenCalledWith(1)
        expect(screen.getByRole('option', { name: 'file' })).toBeInTheDocument()
    })
})
