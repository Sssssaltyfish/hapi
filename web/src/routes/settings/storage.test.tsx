import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'
import SettingsStoragePage from './storage'

const getSqliteStorageUsage = vi.fn().mockResolvedValue({
    path: 'C:\\hapi\\hapi.db',
    databaseBytes: 1,
    walBytes: 2,
    shmBytes: 3,
    totalBytes: 6,
})

vi.mock('@/lib/app-context', () => ({
    useAppContext: () => ({ api: { getSqliteStorageUsage } }),
}))

describe('SettingsStoragePage', () => {
    it('refreshes the storage chart in place', async () => {
        const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
        render(
            <QueryClientProvider client={queryClient}>
                <I18nProvider>
                    <SettingsStoragePage />
                </I18nProvider>
            </QueryClientProvider>,
        )

        await screen.findByRole('img', { name: /Relative share/i })

        expect(screen.queryByRole('heading', { name: /Exact sizes/i })).not.toBeInTheDocument()
        expect(screen.getByTestId('storage-pie-legend-database')).toBeInTheDocument()
        expect(screen.getByTestId('storage-pie-total')).toHaveTextContent('6 B')
        expect(screen.getByTestId('storage-pie-path')).toHaveTextContent('C:\\hapi\\hapi.db')
        getSqliteStorageUsage.mockResolvedValueOnce({
            path: 'C:\\hapi\\hapi.db', databaseBytes: 42, walBytes: 0, shmBytes: 0, totalBytes: 42,
        })
        fireEvent.click(screen.getByRole('button', { name: /refresh/i }))
        await waitFor(() => expect(screen.getByTestId('storage-pie-total')).toHaveTextContent('42 B'))
    })
})
