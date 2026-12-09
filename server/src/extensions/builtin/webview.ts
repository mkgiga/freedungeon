import pkg from '../../../package.json' with { type: 'json' }
import type { ExtensionManifest } from '@shared/extensions'
import type { ExtensionModule } from '../sdk'

export const manifest: ExtensionManifest = {
    id: 'core.webview',
    name: 'Webview',
    version: pkg.version,
    description: 'The dungeon master can render sandboxed HTML inline.',
    author: 'freedungeon',
    main: '',
}

/**
 * Only the tool is switched: the block and its renderer stay with the app.
 * Turning this off should stop new webviews being written, not blank the ones
 * already in the history - a message is a record of what happened, and a
 * setting changed today should not edit what was said last week.
 */
export const module: ExtensionModule = {
    activate() {},
}
