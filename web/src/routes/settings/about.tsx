import { useState, useSyncExternalStore, type ChangeEvent } from 'react'
import { PROTOCOL_VERSION } from '@hapi/protocol'
import { useTranslation } from '@/lib/use-translation'
import { downloadBlob } from '@/lib/file-download'
import { exportSettings, importSettings } from '@/lib/settingsTransfer'
import { NativeAppStoreLinks } from '@/components/NativeAppPromo'
import { SettingsPageContent, SettingsRow, SettingsSection, SettingsSwitch } from '@/components/settings/SettingsPrimitives'
import {
    clearHistoryMetrics, exportHistoryMetrics, historyMetricsEnabled, historyTelemetryStatus,
    setHistoryMetricsEnabled, subscribeHistoryMetrics,
} from '@/lib/history-metrics'

const buttonClassName = 'cursor-pointer rounded-lg bg-[var(--app-button)] px-3 py-2 text-sm font-medium text-[var(--app-button-text)]'

function HistoryMetricsSettings() {
    const { t } = useTranslation()
    const enabled = useSyncExternalStore(subscribeHistoryMetrics, historyMetricsEnabled, () => false)
    const sync = useSyncExternalStore(subscribeHistoryMetrics, historyTelemetryStatus, () => 'off' as const)
    const [status, setStatus] = useState<'error' | 'cleared' | null>(null)

    async function apply(action: boolean | 'clear' | 'export') {
        setStatus(null)
        try {
            if (action === 'export') {
                const file = await exportHistoryMetrics()
                const blob = new Blob([JSON.stringify(file, null, 2)], { type: 'application/json' })
                downloadBlob(`hapi-history-${file.exportedAt.slice(0, 10)}.json`, blob)
            } else if (action === 'clear') {
                await clearHistoryMetrics()
                setStatus('cleared')
            } else {
                await setHistoryMetricsEnabled(action)
            }
        } catch {
            setStatus('error')
        }
    }

    return (
        <SettingsSection>
            <SettingsSwitch
                label={t('settings.about.historyMetrics.title')}
                description={t('settings.about.historyMetrics.description')}
                checked={enabled}
                onChange={value => void apply(value)}
            />
            <p className="px-3 pb-2 text-xs leading-snug text-[var(--app-hint)]">
                {t('settings.about.historyMetrics.retention')}
            </p>
            <div className="flex flex-wrap items-center gap-2 px-3 pb-2">
                <button type="button" onClick={() => void apply('export')} className={buttonClassName}>
                    {t('settings.about.historyMetrics.export')}
                </button>
                <button type="button" onClick={() => void apply('clear')} className="cursor-pointer rounded-lg px-3 py-2 text-sm text-[var(--app-link)]">
                    {t('settings.about.historyMetrics.clear')}
                </button>
                <span className="text-xs text-[var(--app-hint)]">{t(`settings.about.historyMetrics.${sync}`)}</span>
                {status === 'error' && <span role="alert" className="text-xs text-red-600 dark:text-red-400">{t('settings.about.historyMetrics.error')}</span>}
                {status === 'cleared' && <span role="status" className="text-xs text-[var(--app-hint)]">{t('settings.about.historyMetrics.cleared')}</span>}
            </div>
        </SettingsSection>
    )
}

export default function SettingsAboutPage() {
    const { t } = useTranslation()
    const [importError, setImportError] = useState(false)

    const handleExport = () => {
        const file = exportSettings()
        const blob = new Blob([JSON.stringify(file, null, 2)], { type: 'application/json' })
        downloadBlob(`hapi-settings-${file.exportedAt.slice(0, 10)}.json`, blob)
    }

    const handleImport = async (event: ChangeEvent<HTMLInputElement>) => {
        const selected = event.target.files?.[0]
        event.target.value = ''
        if (!selected) return
        try {
            importSettings(await selected.text())
        } catch {
            setImportError(true)
            return
        }
        // Hooks cache their values on mount; reload so every setting is re-read.
        window.location.reload()
    }

    return (
        <SettingsPageContent>
            <SettingsSection>
                <SettingsRow label={t('settings.about.website')} trailing={
                    <a href="https://hapi.run" target="_blank" rel="noopener noreferrer" className="text-[var(--app-link)] hover:underline">hapi.run</a>
                } />
                <SettingsRow label={t('settings.about.appVersion')} trailing={<span className="text-[var(--app-hint)]">{__APP_VERSION__}</span>} />
                <SettingsRow label={t('settings.about.protocolVersion')} trailing={<span className="text-[var(--app-hint)]">{PROTOCOL_VERSION}</span>} />
            </SettingsSection>
            <SettingsSection>
                <SettingsRow label={t('settings.about.nativeApp.title')} description={t('settings.about.nativeApp.description')}>
                    <div className="mt-2"><NativeAppStoreLinks /></div>
                </SettingsRow>
            </SettingsSection>
            <SettingsSection>
                <SettingsRow label={t('settings.about.backup.title')} description={t('settings.about.backup.description')} trailing={
                    <div className="flex gap-2">
                        <button type="button" onClick={handleExport} className={buttonClassName}>
                            {t('settings.about.backup.exportButton')}
                        </button>
                        <label className={`${buttonClassName} focus-within:ring-2 focus-within:ring-[var(--app-link)]`}>
                            {t('settings.about.backup.importButton')}
                            <input type="file" accept="application/json,.json" className="sr-only" onChange={(event) => void handleImport(event)} />
                        </label>
                    </div>
                }>
                    {importError ? <div role="alert" className="mt-0.5 text-xs text-red-600 dark:text-red-400">{t('settings.about.backup.importError')}</div> : null}
                </SettingsRow>
            </SettingsSection>
            <HistoryMetricsSettings />
        </SettingsPageContent>
    )
}
