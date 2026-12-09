import type { GameStateContext } from '@shared/types';
// Relative, not `@shared/...`: this is a value import, so it has to resolve
// at runtime, and the alias only exists inside the server and client packages.
import type { Block } from '../blocks';
import { blocks, runApply } from '../block-registry';
import { registerBuiltinBlocks } from '../builtin-blocks';

export function createInitialContext(): GameStateContext {
    return {
        inventory: {},
        itemDefs: {},
        scene: {
            actors: {
                active: {},
                offscreen: {},
            },
        },
        flags: {},
    };
}

/**
 * Every block's own `apply`, looked up rather than switched on. A block type
 * the registry does not know - an extension's, with that extension switched
 * off - simply has no effect, which is the same thing a display-only block
 * does and needs no special case.
 */
export function applyBlockToCtx(ctx: GameStateContext, block: Block, arr: string[]): void {
    registerBuiltinBlocks()
    runApply(block, blocks, ctx, arr)
}
