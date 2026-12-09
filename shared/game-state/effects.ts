import type { GameStateContext, ActorGameState } from '../types'
import type { RollEntry } from '../blocks'

export const DEFAULT_ACTOR_HP = 100

/**
 * A roll beats its threshold only by coming out strictly above it. One place,
 * because the renderer colours the result and the agent is told pass or fail,
 * and the two disagreeing would be worse than either being wrong.
 */
export function rollPassed(r: RollEntry): boolean {
    return r.value > r.threshold
}

export function findActor(ctx: GameStateContext, id: string):
    { bucket: 'active' | 'offscreen'; entry: ActorGameState } | null {
    const active = ctx.scene.actors.active[id]
    if (active) return { bucket: 'active', entry: active }
    const offscreen = ctx.scene.actors.offscreen[id]
    if (offscreen) return { bucket: 'offscreen', entry: offscreen }
    return null
}

export const idList = (ids: string[]) => `[${ids.map(id => `'${id}'`).join(', ')}]`

export const roster = (ctx: GameStateContext) => idList(Object.keys(ctx.scene.actors.active))

export function moveIn(ctx: GameStateContext, id: string): ActorGameState {
    const present = ctx.scene.actors.active[id]
    if (present) return present

    const restored = ctx.scene.actors.offscreen[id]
    const entry = restored ?? { hp: DEFAULT_ACTOR_HP }
    if (restored) delete ctx.scene.actors.offscreen[id]
    ctx.scene.actors.active[id] = entry
    return entry
}

export function admit(
    ctx: GameStateContext,
    arr: string[],
    ids: string[],
    reportUnchanged = false,
): ActorGameState[] {
    const added: string[] = []
    const already: string[] = []
    const entries: ActorGameState[] = []

    for (const id of ids) {
        const wasPresent = ctx.scene.actors.active[id] !== undefined
        entries.push(moveIn(ctx, id))
        ;(wasPresent ? already : added).push(id)
    }

    if (added.length > 0 || (reportUnchanged && already.length > 0)) {
        const parts: string[] = []
        if (added.length > 0) parts.push(`${idList(added)} added to the scene.`)
        if (already.length > 0) parts.push(`${idList(already)} already present in the scene.`)
        parts.push(`New scene state: ${roster(ctx)}`)
        arr.push(parts.join(' '))
    }

    return entries
}
