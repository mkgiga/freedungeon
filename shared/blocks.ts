import { blocks, runParse, runSerialize } from './block-registry'
import { registerBuiltinBlocks } from './builtin-blocks'

export { blocks as blockRegistry } from './block-registry'
export type { BlockDef } from './block-registry'
export { str, tpl, escapeString, escapeTemplate } from './block-registry'
export { blockOwner, rememberBlockOwner, UNKNOWN_BLOCK } from './block-registry'
export type { UnknownBlock } from './block-registry'
export { rollPassed } from './game-state/effects'


export type TextBlock = { type: 'text'; content: string }
export type SpeechBlock = {
    type: 'speech'
    actorId?: string
    name?: string
    dialogue: string
    expression?: string
}
export type PauseBlock = { type: 'pause'; seconds: number }
export type ImageBlock = {
    type: 'image'
    src: string
    from: string
    caption?: string
    aspect?: 'square' | 'landscape' | 'portrait'
}
export type WebviewBlock = { type: 'webview'; html: string; css?: string; script?: string }
export type RollEntry = { actors: string[]; threshold: number; value: number }
export type RollRandomBlock = {
    type: 'rollRandom'
    title: string
    subtitle: string
    rolls: RollEntry[]
}
export type UnformattedBlock = { type: 'unformatted'; content: string }
export type NoOpContinueBlock = { type: 'noOpContinue' }
export type EnterActorsBlock = { type: 'enterActors'; actors: string[] }
export type LeaveActorsBlock = { type: 'leaveActors'; actors: string[] }
export type SetHpBlock = { type: 'setHp'; actorId: string; value: number }
export type DamageBlock = { type: 'damage'; actorId: string; amount: number }
export type HealBlock = { type: 'heal'; actorId: string; amount: number }
export type GiveItemBlock = { type: 'giveItem'; name: string; qty: number }
export type TakeItemBlock = { type: 'takeItem'; name: string; qty: number }
export type DefineItemBlock = {
    type: 'defineItem'
    key: string
    label: string
    description?: string
    visualDescription?: string
    icon?: string
}
export type SetFlagBlock = { type: 'setFlag'; key: string; value: import('./types').FlagValue }
export type ClearFlagBlock = { type: 'clearFlag'; key: string }
export type SetLocationBlock = { type: 'setLocation'; description: string }
export type ChoicePromptBlock = { type: 'choicePrompt'; options: string[] }
export type ChoiceBlock = { type: 'choice'; text: string }
export type TryUseBlock = { type: 'tryUse'; what: string; on: string }
export type UseItemBlock = { type: 'useItem'; item: string; target: string; qty: number }
export type InspectBlock = { type: 'inspect'; target: string }

export type Block =
    | import('./block-registry').UnknownBlock
    | TextBlock
    | SpeechBlock
    | PauseBlock
    | ImageBlock
    | WebviewBlock
    | RollRandomBlock
    | UnformattedBlock
    | NoOpContinueBlock
    // State-mutating commands
    | EnterActorsBlock
    | LeaveActorsBlock
    | SetHpBlock
    | DamageBlock
    | HealBlock
    | DefineItemBlock
    | GiveItemBlock
    | TakeItemBlock
    | UseItemBlock
    | SetFlagBlock
    | ClearFlagBlock
    | SetLocationBlock
    // Choice flow
    | ChoicePromptBlock
    | ChoiceBlock
    // Mechanical user actions (HUD gestures, not typed text)
    | TryUseBlock
    | InspectBlock

/**
 * Block types that pause the playback queue until the user advances. Everything
 * else applies its effect and lets playback continue.
 */
export const BLOCKING_BLOCK_TYPES = new Set<Block['type']>(['text', 'speech', 'pause', 'rollRandom'])

export function isBlockingBlock(b: Block): boolean {
    return BLOCKING_BLOCK_TYPES.has(b.type)
}

const parseCache = new Map<string, Block[]>()
const PARSE_CACHE_MAX = 50_000

let cachedRevision = -1

export function parseBlocks(content: string): Block[] {
    registerBuiltinBlocks()
    if (blocks.version() !== cachedRevision) {
        parseCache.clear()
        cachedRevision = blocks.version()
    }

    const cached = parseCache.get(content)
    if (cached) return cached

    const parsed = runParse(content, blocks) as Block[]

    if (parseCache.size >= PARSE_CACHE_MAX) {
        parseCache.delete(parseCache.keys().next().value!)
    }
    parseCache.set(content, parsed)
    return parsed
}

export function serializeBlocks(blockList: Block[]): string {
    registerBuiltinBlocks()
    return runSerialize(blockList, blocks)
}
