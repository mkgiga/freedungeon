import type { GameStateContext } from './types'

/**
 * One block type, in one place: how it is written in a message, how it is read
 * back, and what it does to game state. The app registers its own blocks
 * through this same call, so an extension's block is not a second-class
 * citizen of the format - there is no other way to add one.
 */
export type BlockDef<B extends { type: string } = any> = {
    /** The `block.type` discriminator, and the default verb. */
    type: string
    /** The function name in message source, when it differs from `type`. */
    verb?: string
    /**
     * Turn one call in a message into a block. Returning nothing drops it,
     * which is how a retired verb stays readable without coming back.
     */
    parse: (...args: any[]) => B | void
    /** Turn the block back into the call that produces it. */
    serialize: (block: B) => string
    /** Drop the block on the way out - an empty line of text, say. */
    keep?: (block: B) => boolean
    /**
     * Fold the block into game state. `effects` is what the agent is told came
     * of its call, so push a line per observable change and nothing for a
     * block that only draws something.
     */
    apply?: (block: B, ctx: GameStateContext, effects: string[]) => void
}

export class BlockRegistry {
    private byVerb = new Map<string, BlockDef>()
    private byType = new Map<string, BlockDef>()

    define(def: BlockDef): () => void {
        const verb = def.verb ?? def.type
        if (this.byVerb.has(verb)) {
            throw new Error(`Block verb "${verb}" is already defined.`)
        }
        if (this.byType.has(def.type)) {
            throw new Error(`Block type "${def.type}" is already defined.`)
        }
        this.byVerb.set(verb, def)
        this.byType.set(def.type, def)
        return () => {
            this.byVerb.delete(verb)
            this.byType.delete(def.type)
        }
    }

    get(type: string): BlockDef | undefined {
        return this.byType.get(type)
    }

    has(type: string): boolean {
        return this.byType.has(type)
    }

    verbs(): string[] {
        return [...this.byVerb.keys()]
    }

    types(): string[] {
        return [...this.byType.keys()]
    }

    entries(): [string, BlockDef][] {
        return [...this.byVerb.entries()]
    }
}

export const blocks = new BlockRegistry()

/**
 * Stands in for anything the content names that we do not define. It is
 * callable, constructible, and every property of it is itself, so a whole
 * expression built on an unknown name collapses instead of throwing partway
 * through and taking the rest of the message with it.
 */
const VOID: any = new Proxy(function () {} as unknown as object, {
    apply: () => VOID,
    construct: () => VOID,
    get: (_target, key) => {
        if (typeof key === 'symbol') return undefined
        if (key === 'toString' || key === 'valueOf') return () => ''
        return VOID
    },
})

/**
 * Message source is evaluated, not pattern-matched, so every name it mentions
 * has to resolve to something. A bare `new Function(...verbs)` cannot: an
 * unknown verb throws a ReferenceError mid-call and the message is truncated
 * at that point, silently losing everything after it. That is what a disabled
 * extension, or a message written by a newer build, looks like from here.
 *
 * Resolving names through a proxy that claims to hold all of them makes the
 * parse total: an unrecognised call does nothing and the blocks around it
 * survive. It also closes the scope - the content cannot reach a global it was
 * never offered, which matters for text a model wrote.
 */
export function runParse(content: string, registry: BlockRegistry): unknown[] {
    const out: unknown[] = []
    if (!content || !content.trim()) return out

    const api: Record<string, (...args: any[]) => void> = {}
    for (const [verb, def] of registry.entries()) {
        api[verb] = (...args: any[]) => {
            const block = def.parse(...args)
            if (block) out.push(block)
        }
    }

    const scope = new Proxy(api, {
        has: () => true,
        get: (target, key) => {
            if (key === Symbol.unscopables) return undefined
            if (key in target) return (target as any)[key]
            // `undefined` and friends are ordinary identifiers, not keywords,
            // so closing the scope would shadow them and quietly turn a real
            // value into a stand-in.
            if (key === 'undefined') return undefined
            if (key === 'NaN') return NaN
            if (key === 'Infinity') return Infinity
            return VOID
        },
    })

    try {
        // eslint-disable-next-line no-new-func
        const fn = new Function('__scope__', `with (__scope__) { ${content}\n}`)
        fn(scope)
    } catch (e) {
        console.error('Failed to parse blocks', e, '\ncontent:', content)
    }

    return out
}

export function runSerialize(blockList: { type: string }[], registry: BlockRegistry): string {
    return blockList
        .map((b) => {
            const def = registry.get(b.type)
            if (!def) return ''
            if (def.keep && !def.keep(b)) return ''
            return def.serialize(b)
        })
        .filter(Boolean)
        .join('\n')
}

export function runApply(
    block: { type: string },
    registry: BlockRegistry,
    ctx: GameStateContext,
    effects: string[],
): void {
    registry.get(block.type)?.apply?.(block, ctx, effects)
}

export function escapeTemplate(s: string): string {
    return s.replace(/\\/g, '\\\\').replace(/`/g, '\\`').replace(/\$\{/g, '\\${')
}

export function escapeString(s: string): string {
    return s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

/**
 * A model that was asked for a list sometimes sends one item instead, and the
 * block keeps whatever it was handed. Coercing on the way in means the rest of
 * the pipeline - serializing above all - can trust the shape.
 */
export function arr<T>(v: T | T[] | undefined | null): T[] {
    if (Array.isArray(v)) return v
    if (v === undefined || v === null) return []
    return [v]
}

/** A double-quoted string literal. */
export const str = (s: string): string => `"${escapeString(s)}"`

/** A template literal, for text that may run to several lines. */
export const tpl = (s: string): string => `\`${escapeTemplate(s)}\``
