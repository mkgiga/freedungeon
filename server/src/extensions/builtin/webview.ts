import pkg from '../../../package.json' with { type: 'json' }
import type { ExtensionManifest } from '@shared/extensions'
import type { ExtensionModule } from '../sdk'
import { WEBVIEW_BLOCK_DEF } from '@shared/webview-block'

export const manifest: ExtensionManifest = {
    id: 'core.webview',
    name: 'Webview',
    version: pkg.version,
    description: 'The dungeon master can render sandboxed HTML inline.',
    author: 'freedungeon',
    main: '',
}

/**
 * Owns its block outright - how it is written, read back, and drawn - so this
 * is the whole feature in one place rather than a switch over machinery the
 * app keeps anyway.
 *
 * Switching it off does not edit history. A message that contains a webview
 * keeps it: the parse holds the call it cannot read, a re-save writes it back
 * untouched, and the feed marks the spot until this is on again.
 */
export const module: ExtensionModule = {
    activate(fd) {
        fd.blocks.define(WEBVIEW_BLOCK_DEF)
    },
}
