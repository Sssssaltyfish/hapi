import { useEffect, useId, useMemo, useState } from 'react'
import { parseModelFilter } from '@hapi/protocol/modelFilters'
import type { HubSettingsResponse, UpdateHubSettingsRequest } from '@hapi/protocol'
import { AGENT_FLAVORS } from '@hapi/protocol'
import { getAgentIdentityLabel } from '@/lib/agentIdentity'
import { useTranslation } from '@/lib/use-translation'
import { SelectControl } from '@/components/ui/select-control'
import { SettingsSection } from './SettingsPrimitives'

export function ModelFilterSettings(props: {
    settings: HubSettingsResponse
    onSave: (patch: UpdateHubSettingsRequest) => void
    isSaving: boolean
    error: Error | null
}) {
    const { t } = useTranslation()
    const [provider, setProvider] = useState('agy')
    const saved = props.settings.modelFilterRegexes?.[provider] ?? ''
    const [draft, setDraft] = useState(saved)
    useEffect(() => setDraft(saved), [provider, saved])
    const { error } = useMemo(() => parseModelFilter(draft), [draft])
    const descriptionId = useId()

    return (
        <SettingsSection title={t('settings.models.filters')}>
            <form className="space-y-3 px-3 py-3" onSubmit={event => {
                event.preventDefault()
                if (!error && !props.isSaving && draft !== saved) props.onSave({ modelFilterRegexes: { [provider]: draft } })
            }}>
                <SelectControl aria-label={t('newSession.agent')} value={provider} disabled={props.isSaving}
                    onChange={event => setProvider(event.target.value)} className="w-full rounded-lg bg-[var(--app-secondary-bg)] px-3 py-2 text-sm">
                    {[...AGENT_FLAVORS, 'codex-native'].map(flavor => <option key={flavor} value={flavor}>{getAgentIdentityLabel(flavor)}</option>)}
                </SelectControl>
                <div className="flex items-center gap-2">
                    <input aria-label={t('settings.models.filters')} value={draft} onChange={event => setDraft(event.target.value)}
                        placeholder={t('settings.models.filters.all')} autoCapitalize="none" spellCheck={false}
                        aria-invalid={Boolean(error)} aria-describedby={descriptionId}
                        className="min-w-0 flex-1 rounded-lg bg-[var(--app-secondary-bg)] px-3 py-2 text-sm" />
                    <button type="submit" disabled={props.isSaving || Boolean(error) || draft === saved}
                        className="shrink-0 rounded-lg px-3 py-2 text-sm text-[var(--app-link)] hover:bg-[var(--app-secondary-bg)] disabled:opacity-40">
                        {t('button.save')}
                    </button>
                </div>
                <div id={descriptionId}>
                    {error ? <p role="alert" className="text-xs text-red-600">{t(`settings.models.filters.error.${error}`)}</p>
                        : <p className="text-xs text-[var(--app-hint)]">{t('settings.models.filters.hint')}</p>}
                </div>
                {props.error ? <p role="alert" className="text-xs text-red-600">{props.error.message}</p> : null}
            </form>
        </SettingsSection>
    )
}
