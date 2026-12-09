import type { FreedungeonClient } from '../host'
import * as webview from './webview'

export type BuiltinClientModule = {
    activate(fd: FreedungeonClient): void | Promise<void>
}

/**
 * The browser halves of the app's own extensions. A dropped-in extension is
 * fetched from the URL the server publishes for it; these ship inside the
 * bundle, so they are resolved from here instead - but they activate through
 * the same host, with the same `fd`, and are torn down the same way when the
 * extension is switched off.
 */
export const BUILTIN_CLIENT_MODULES: Record<string, BuiltinClientModule> = {
    'core.webview': webview,
}
