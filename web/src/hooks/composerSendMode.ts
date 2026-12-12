import { createBrowserPreference } from './createBrowserPreference'

export const composerSendMode = createBrowserPreference(
    'hapi-composer-send-mode', 'hub', raw => raw === 'steer' || raw === 'queue' ? raw : 'hub'
)
