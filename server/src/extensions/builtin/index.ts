import type { ExtensionManifest } from '@shared/extensions'
import type { ExtensionModule } from '../sdk'
import * as choicePrompts from './choice-prompts'
import * as diceRolls from './dice-rolls'
import * as imageGeneration from './image-generation'
import * as webview from './webview'

/**
 * The app's own optional behaviour, expressed as extensions - same manifest,
 * same `activate`, same host, same switch. They differ from a dropped-in
 * folder in two ways only: they ship in the bundle rather than on disk, and
 * they own the reserved `core.` namespace so nothing can impersonate one.
 *
 * Adding one means adding a file here, not a branch in the app.
 */
export type BuiltinExtension = {
    manifest: ExtensionManifest
    module: ExtensionModule
    required?: boolean
    defaultEnabled?: boolean
}

export const BUILTIN_EXTENSIONS: BuiltinExtension[] = [
    { manifest: choicePrompts.manifest, module: choicePrompts.module },
    { manifest: diceRolls.manifest, module: diceRolls.module },
    { manifest: imageGeneration.manifest, module: imageGeneration.module },
    { manifest: webview.manifest, module: webview.module, defaultEnabled: true },
]
