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
    /**
     * Bumped on every change. A parse is cached by content, and the same
     * content means different blocks before and after an extension registers
     * its verb - without this the first read of a message would be the one
     * that sticks, and the block would never recover from being unknown.
     */
    private revision = 0

    version(): number {
        return this.revision
    }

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
        this.revision++
        return () => {
            this.byVerb.delete(verb)
            this.byType.delete(def.type)
            this.revision++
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

/** The block that stands in for a call no registered verb claims. */
export const UNKNOWN_BLOCK = 'unknown'

export type UnknownBlock = { type: typeof UNKNOWN_BLOCK; verb: string; args: unknown[] }

const CALLABLE_NAME = /^[A-Za-z_$][\w$]*$/

/**
 * Which extension last claimed a verb, remembered past its deactivation so a
 * block left behind can say what it is waiting for rather than only that
 * nobody knows.
 */
const owners = new Map<string, string>()

export function rememberBlockOwner(verb: string, owner: string): void {
    owners.set(verb, owner)
}

export function blockOwner(verb: string): string | undefined {
    return owners.get(verb)
}

/**
 * Re-emits a call we cannot read, from the arguments we captured. JSON covers
 * what block arguments are made of - strings, numbers, booleans, arrays and
 * plain objects - so the call that comes back out parses to the same values
 * that went in.
 */
export function serializeUnknown(block: UnknownBlock): string {
    const args = block.args.map(a => (a === undefined ? 'undefined' : JSON.stringify(a) ?? 'null'))
    return `${block.verb}(${args.join(', ')});`
}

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
 * parse total: the blocks around an unrecognised call survive. It also closes
 * the scope - the content cannot reach a global it was never offered, which
 * matters for text a model wrote.
 *
 * An unrecognised call is *kept*, not skipped. A message is a record of what
 * happened; the app not currently knowing how to read part of it is a fact
 * about the app, not about the message. Dropping it would be invisible until
 * the next time anything re-saved that message - attaching an image is
 * enough - and by then the original wording is gone for good.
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
            if (typeof key === 'string' && CALLABLE_NAME.test(key)) {
                // Records the call and still yields VOID, so an unknown name
                // used as a value - or chained off - behaves as before.
                return (...args: unknown[]) => {
                    out.push({ type: UNKNOWN_BLOCK, verb: key, args })
                    return VOID
                }
            }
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
            if (b.type === UNKNOWN_BLOCK) return serializeUnknown(b as UnknownBlock)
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
