import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from '@/lib/use-translation'
import { useAppContext } from '@/lib/app-context'
import { getComposerEnterBehaviorOptions, useComposerEnterBehavior } from '@/hooks/useComposerEnterBehavior'
import { getTerminalToolDisplayModeOptions, getToolGroupingModeOptions, useToolDisplayPreferences } from '@/hooks/useToolDisplayPreferences'
import { useToolGroupCollapse } from '@/hooks/useToolGroupCollapse'
import { useReasoningCollapse } from '@/hooks/useReasoningCollapse'
import { composerSendMode } from '@/hooks/composerSendMode'
import { useConciseChatMode } from '@/hooks/useConciseChatMode'
import { DISCLOSURE_DURATIONS, setDisclosureDuration, useDisclosureDuration } from '@/hooks/useDisclosureDuration'
import {
    getChatSurfaceColorPickerValue,
    getChatSurfaceColorPresetOptions,
    toCustomChatSurfaceColorPreference,
    toPresetChatSurfaceColorPreference,
    useChatSurfaceColors,
    type ChatSurfaceColorPreference,
    type ChatSurfaceColorPreset,
} from '@/hooks/useChatSurfaceColors'
import { SettingsChoiceGroup, SettingsFieldLabel, SettingsPageContent, SettingsSection, SettingsSwitch } from '@/components/settings/SettingsPrimitives'
import { getNamespaceFromToken } from '@/components/settings/SettingsNav'
import { ComposerToolbarLayoutControl } from '@/components/settings/ComposerToolbarLayoutControl'
import { queryKeys } from '@/lib/query-keys'
import { writeAutoBridgeTransientModelErrors } from '@/lib/modelErrorBridgePrefs'
import { getColorThemePreview, useColorTheme } from '@/hooks/useColorTheme'
import { useLongPasteAttachment } from '@/hooks/useLongPasteAttachment'
import { useEffect, useState } from 'react'
import { defaultOutputRules, outputRules, parseOutputRules } from '@/components/ToolCard/outputRules'

function OutputRuleSettings() {
    const { t } = useTranslation()
    const saved = outputRules.useValue()
    const [draft, setDraft] = useState(saved)
    useEffect(() => setDraft(saved), [saved])
    const invalid = !parseOutputRules(draft)
    return <details className="min-w-0 px-3 py-3 text-sm">
        <summary className="cursor-pointer font-medium">{t('settings.chat.outputRules')}</summary>
        <p className="my-2 text-xs leading-5 text-[var(--app-hint)]">{t('settings.chat.outputRules.help')}</p>
        <textarea rows={8} aria-label={t('settings.chat.outputRules')} spellCheck={false} autoCapitalize="off"
            value={draft} onChange={event => setDraft(event.target.value)} aria-invalid={invalid}
            className="block w-full rounded-md bg-[var(--app-subtle-bg)] p-2 font-mono text-sm" />
        {invalid && <p role="alert" className="mt-2 text-xs text-red-500">{t('settings.chat.outputRules.invalid')}</p>}
        <div className="mt-2 flex justify-end gap-4 text-[var(--app-link)]">
            <button type="button" onClick={() => setDraft(defaultOutputRules)}>{t('sessions.view.reset')}</button>
            <button type="button" className="disabled:opacity-50" disabled={invalid || draft === saved}
                onClick={() => outputRules.set(draft)}>{t('button.save')}</button>
        </div>
    </details>
}

function ChatSurfaceColorControl(props: {
    label: string
    preference: ChatSurfaceColorPreference
    onPresetChange: (preset: ChatSurfaceColorPreset) => void
    onCustomChange: (value: string) => void
}) {
    const { t } = useTranslation()
    const pickerValue = getChatSurfaceColorPickerValue(props.preference)
    const { colorTheme } = useColorTheme()
    const defaultPreview = getColorThemePreview(colorTheme)
    return (
        <div className="px-3 py-3">
            <SettingsFieldLabel>{props.label}</SettingsFieldLabel>
            <div role="radiogroup" aria-label={props.label} className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                {getChatSurfaceColorPresetOptions().map((option) => {
                    const preference = toPresetChatSurfaceColorPreference(option.value)
                    const selected = props.preference === preference
                    return (
                        <button key={option.value} type="button" role="radio" aria-checked={selected} onClick={() => props.onPresetChange(option.value)} className={`flex min-w-0 items-center gap-2 rounded-md px-2.5 py-2 text-sm ${selected ? 'bg-[var(--app-subtle-bg)] font-semibold text-[var(--app-link)]' : 'text-[var(--app-fg)] hover:bg-[var(--app-subtle-bg)]'}`}>
                            <span aria-hidden="true" className="relative h-4 w-4 shrink-0 overflow-hidden rounded-full border border-[var(--app-border)]" style={{ backgroundColor: option.value === 'default' ? defaultPreview.light : getChatSurfaceColorPickerValue(preference) }}>
                                {option.value === 'default' ? <span className="absolute inset-y-0 right-0 w-1/2" style={{ backgroundColor: defaultPreview.dark }} /> : null}
                            </span>
                            <span className="whitespace-normal break-words">{t(option.labelKey)}</span>
                        </button>
                    )
                })}
            </div>
            <label className="mt-3 flex items-center justify-between gap-3 text-sm text-[var(--app-hint)]">
                {t('settings.chat.surfaceColor.custom')}
                <input type="color" value={pickerValue} onChange={(event) => props.onCustomChange(event.target.value)} className="h-9 w-12 cursor-pointer border-0 bg-transparent p-0" />
            </label>
        </div>
    )
}

export default function SettingsChatPage() {
    const { t } = useTranslation()
    const { api, token } = useAppContext()
    const isOwner = Boolean(token) && getNamespaceFromToken(token) === 'default'
    const queryClient = useQueryClient()
    const { composerEnterBehavior, setComposerEnterBehavior } = useComposerEnterBehavior()
    const longPaste = useLongPasteAttachment()
    const [pasteThresholdDraft, setPasteThresholdDraft] = useState(String(longPaste.threshold))
    useEffect(() => setPasteThresholdDraft(String(longPaste.threshold)), [longPaste.threshold])
    const commitPasteThreshold = () => {
        const threshold = Number(pasteThresholdDraft)
        if (pasteThresholdDraft.trim() && Number.isSafeInteger(threshold) && threshold > 0) {
            longPaste.setThreshold(threshold)
            setPasteThresholdDraft(String(threshold))
        } else {
            setPasteThresholdDraft(String(longPaste.threshold))
        }
    }
    const { terminalToolDisplayMode, setTerminalToolDisplayMode, toolGroupingMode, setToolGroupingMode, groupReasoning, setGroupReasoning } = useToolDisplayPreferences()
    const { toolGroupsCollapsed, setToolGroupsCollapsed } = useToolGroupCollapse()
    const { mode: reasoningMode, setMode: setReasoningMode } = useReasoningCollapse()
    const sendMode = composerSendMode.useValue()
    const disclosureDuration = useDisclosureDuration()
    const { conciseChatMode, setConciseChatMode } = useConciseChatMode()
    const { toolGroupBackground, userMessageBackground, setToolGroupBackground, setUserMessageBackground } = useChatSurfaceColors()

    const hubSettingsQuery = useQuery({
        queryKey: queryKeys.hubSettings,
        queryFn: async () => {
            if (!api) throw new Error('API unavailable')
            return await api.getHubSettings()
        },
        enabled: Boolean(api) && isOwner,
        staleTime: 30_000,
        retry: false,
    })

    const autoBridgeMutation = useMutation({
        mutationFn: async (enabled: boolean) => {
            if (!api) throw new Error('API unavailable')
            // Hub persists + fans out to active Cursor CLIs under one lock
            // (and rolls back on fanout failure). Web only mirrors the result.
            const next = await api.updateHubSettings({ autoBridgeTransientModelErrors: enabled })
            writeAutoBridgeTransientModelErrors(enabled)
            return next
        },
        onSuccess: (data) => {
            queryClient.setQueryData(queryKeys.hubSettings, data)
        },
        onError: async () => {
            await queryClient.invalidateQueries({ queryKey: queryKeys.hubSettings })
        },
    })

    const followUpMutation = useMutation({
        mutationFn: async (followUpDefault: 'queue' | 'steer') => {
            if (!api) throw new Error('API unavailable')
            return await api.updateHubSettings({ followUpDefault })
        },
        onSuccess: (data) => {
            queryClient.setQueryData(queryKeys.hubSettings, data)
        },
        onError: async () => {
            await queryClient.invalidateQueries({ queryKey: queryKeys.hubSettings })
        },
    })

    return (
        <SettingsPageContent>
            <SettingsSection title={t('settings.chat.input')}>
                <SettingsChoiceGroup
                    label={t('settings.chat.enterBehavior')}
                    value={composerEnterBehavior}
                    options={getComposerEnterBehaviorOptions().map((option) => ({ value: option.value, label: t(option.labelKey) }))}
                    onChange={setComposerEnterBehavior}
                />
                {isOwner && hubSettingsQuery.data ? (
                    <SettingsChoiceGroup
                        label={t('settings.chat.followUpDefault')}
                        description={followUpMutation.error instanceof Error ? followUpMutation.error.message : undefined}
                        value={followUpMutation.isPending ? followUpMutation.variables : hubSettingsQuery.data.followUpDefault ?? 'steer'}
                        options={[
                            { value: 'steer', label: t('settings.chat.followUpDefault.steer') },
                            { value: 'queue', label: t('settings.chat.followUpDefault.queue') },
                        ]}
                        onChange={(value) => {
                            if (!followUpMutation.isPending) followUpMutation.mutate(value)
                        }}
                    />
                ) : null}
                <SettingsChoiceGroup
                    label={t('settings.chat.followUpBrowser')}
                    value={sendMode}
                    options={[
                        { value: 'hub', label: t('settings.chat.followUpHub') },
                        { value: 'steer', label: t('settings.chat.followUpDefault.steer') },
                        { value: 'queue', label: t('settings.chat.followUpDefault.queue') },
                    ]}
                    onChange={composerSendMode.set}
                />
                <ComposerToolbarLayoutControl />
                <SettingsSwitch label={t('settings.chat.longPaste.enabled')} checked={longPaste.enabled} onChange={longPaste.setEnabled} />
                {longPaste.enabled && <label className="flex items-center justify-between gap-3 px-3 pb-3 text-sm">
                    {t('settings.chat.longPaste.threshold')}
                    <input type="number" min={1} step={1} value={pasteThresholdDraft}
                        onChange={event => setPasteThresholdDraft(event.target.value)} onBlur={commitPasteThreshold}
                        className="w-28 rounded-md bg-[var(--app-subtle-bg)] px-2 py-1.5 focus-visible:outline-2 focus-visible:outline-[var(--app-link)]" />
                </label>}
            </SettingsSection>
            <SettingsSection title={t('settings.chat.tools')}>
                <SettingsSwitch
                    label={t('settings.chat.conciseView')}
                    description={t('settings.chat.conciseView.desc')}
                    checked={conciseChatMode}
                    onChange={setConciseChatMode}
                />
                <SettingsChoiceGroup
                    label={t('settings.chat.terminalToolDisplay')}
                    value={terminalToolDisplayMode}
                    options={getTerminalToolDisplayModeOptions().map((option) => ({ value: option.value, label: t(option.labelKey), description: t(`${option.labelKey}.desc`) }))}
                    onChange={setTerminalToolDisplayMode}
                    columns={3}
                />
                <SettingsChoiceGroup
                    label={t('settings.chat.toolGrouping')}
                    value={toolGroupingMode}
                    options={getToolGroupingModeOptions().map(option => ({ value: option.value, label: t(option.labelKey) }))}
                    onChange={setToolGroupingMode}
                    columns={3}
                />
                <SettingsSwitch
                    label={t('settings.chat.groupReasoning')}
                    checked={groupReasoning}
                    disabled={toolGroupingMode === 'legacy'}
                    onChange={setGroupReasoning}
                />
                <SettingsSwitch
                    label={t('settings.chat.toolGroupsCollapsed')}
                    checked={toolGroupsCollapsed}
                    onChange={setToolGroupsCollapsed}
                    description={t('settings.chat.toolGroupsCollapsed.desc')}
                />
                <OutputRuleSettings />
                <SettingsChoiceGroup
                    label={t('settings.chat.reasoning.mode')}
                    value={reasoningMode}
                    options={(['collapsed', 'streaming', 'expanded'] as const).map(value => ({
                        value, label: t(`settings.chat.reasoning.${value}`),
                    }))}
                    columns={3}
                    onChange={setReasoningMode}
                />
                <SettingsChoiceGroup
                    label={t('settings.chat.disclosureDuration')}
                    value={disclosureDuration}
                    options={DISCLOSURE_DURATIONS.map(value => ({
                        value,
                        label: value === 0 ? t('settings.chat.disclosureDuration.off') : t('settings.chat.disclosureDuration.ms', { ms: value }),
                    }))}
                    onChange={setDisclosureDuration}
                    columns={4}
                />
            </SettingsSection>
            <SettingsSection title={t('settings.chat.colors')}>
                <ChatSurfaceColorControl label={t('settings.chat.groupedToolBackground')} preference={toolGroupBackground} onPresetChange={(preset) => setToolGroupBackground(toPresetChatSurfaceColorPreference(preset))} onCustomChange={(value) => setToolGroupBackground(toCustomChatSurfaceColorPreference(value))} />
                <ChatSurfaceColorControl label={t('settings.chat.userMessageBackground')} preference={userMessageBackground} onPresetChange={(preset) => setUserMessageBackground(toPresetChatSurfaceColorPreference(preset))} onCustomChange={(value) => setUserMessageBackground(toCustomChatSurfaceColorPreference(value))} />
            </SettingsSection>
            {isOwner ? (
                <SettingsSection title={t('settings.chat.modelErrors')}>
                    {hubSettingsQuery.data ? (
                        <>
                            <SettingsSwitch
                                label={t('settings.chat.autoBridgeTransientModelErrors')}
                                description={t('settings.chat.autoBridgeTransientModelErrors.description')}
                                checked={hubSettingsQuery.data.autoBridgeTransientModelErrors}
                                onChange={(next) => {
                                    if (autoBridgeMutation.isPending) return
                                    autoBridgeMutation.mutate(next)
                                }}
                            />
                            {autoBridgeMutation.isError ? (
                                <p className="px-3 pb-2 text-sm text-[var(--app-danger)]" role="alert">
                                    {t('settings.chat.autoBridgeTransientModelErrors.syncFailed')}
                                </p>
                            ) : null}
                        </>
                    ) : null}
                </SettingsSection>
            ) : null}
        </SettingsPageContent>
    )
}
