import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'
import { RenameSessionDialog } from './RenameSessionDialog'

afterEach(cleanup)

function renderDialog(overrides: Partial<Parameters<typeof RenameSessionDialog>[0]> = {}) {
    return render(
        <I18nProvider>
            <RenameSessionDialog
                isOpen
                onClose={vi.fn()}
                currentName="My session"
                onRename={vi.fn(async () => {})}
                isPending={false}
                {...overrides}
            />
        </I18nProvider>
    )
}

describe('RenameSessionDialog title-lock FUE', () => {
    afterEach(() => {
        window.localStorage.removeItem('hapi.fue.v1.session-title-lock')
    })

    it('shows a pulsing FUE dot on the lock toggle until acknowledged', () => {
        renderDialog()

        const lockButton = screen.getByRole('button', { name: 'Lock title against agent updates' })
        expect(within(lockButton).getByRole('status', { name: 'New feature available' })).toBeInTheDocument()
    })

    it('toggles the lock and shows the explainer on first click', () => {
        renderDialog()

        const lockButton = screen.getByRole('button', { name: 'Lock title against agent updates' })
        fireEvent.click(lockButton)

        expect(lockButton).toHaveAttribute('aria-pressed', 'true')
        expect(screen.getByRole('dialog', { name: 'New: lock this title' })).toBeInTheDocument()
    })

    it('dismisses and persists acknowledgement on Got it', () => {
        renderDialog()

        fireEvent.click(screen.getByRole('button', { name: 'Lock title against agent updates' }))
        fireEvent.click(screen.getByRole('button', { name: 'Got it' }))

        expect(window.localStorage.getItem('hapi.fue.v1.session-title-lock')).toBe('1')
        expect(screen.queryByRole('dialog', { name: 'New: lock this title' })).not.toBeInTheDocument()
    })

    it('does not close the whole dialog when interacting with the callout', async () => {
        const onClose = vi.fn()
        renderDialog({ onClose })

        // Radix's dismissable layer defers attaching its outside-pointerdown
        // listener by a setTimeout(0), specifically so it doesn't fire on the
        // same click that opened the dialog. Wait past that tick so the
        // listener is actually live before testing the outside interaction —
        // without this wait the test passes vacuously regardless of whether
        // the behavior below is real.
        await act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 10))
        })

        fireEvent.click(screen.getByRole('button', { name: 'Lock title against agent updates' }))
        const gotIt = screen.getByRole('button', { name: 'Got it' })

        fireEvent.pointerDown(gotIt)
        fireEvent.click(gotIt)

        expect(onClose).not.toHaveBeenCalled()
    })

    it('keeps the callout clickable while the modal disables outside pointer events', async () => {
        renderDialog()

        await act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 10))
        })

        fireEvent.click(screen.getByRole('button', { name: 'Lock title against agent updates' }))
        const gotIt = screen.getByRole('button', { name: 'Got it' })

        expect(getComputedStyle(document.body).pointerEvents).toBe('none')
        expect(getComputedStyle(gotIt).pointerEvents).toBe('auto')
    })

    it('can focus the tip and dismiss it with Escape before closing the dialog', () => {
        const onClose = vi.fn()
        renderDialog({ onClose })

        const lock = screen.getByRole('button', { name: 'Lock title against agent updates' })
        fireEvent.click(lock)
        const gotIt = screen.getByRole('button', { name: 'Got it' })
        gotIt.focus()

        expect(document.activeElement).toBe(gotIt)
        fireEvent.keyDown(gotIt, { key: 'Escape' })
        expect(gotIt).not.toBeInTheDocument()
        expect(lock).toHaveFocus()
        expect(onClose).not.toHaveBeenCalled()
        fireEvent.keyDown(lock, { key: 'Escape' })
        expect(onClose).toHaveBeenCalledOnce()
    })
})
