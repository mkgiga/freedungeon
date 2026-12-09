
import { Howl } from 'howler'
import { state } from './state'

export type Cue = 'message' | 'pick-up' | 'drop'

const VOLUME = 0.5

const loaded = new Map<Cue, Howl>()

const soundEnabled = () => state.userPreferences.interface?.sound?.enabled ?? true

function howlFor(cue: Cue): Howl {
    let howl = loaded.get(cue)
    if (!howl) {
        howl = new Howl({ src: [`/sfx/${cue}.wav`], volume: VOLUME })
        loaded.set(cue, howl)
    }
    return howl
}

/**
 * Play an interaction cue. Silent when the user has sound switched off, and
 * never throws — a cue that fails to load or play is not worth interrupting
 * the interaction it was decorating.
 */
export function playCue(cue: Cue) {
    if (!soundEnabled()) return
    try {
        howlFor(cue).play()
    } catch {
        // Audio is decoration. Losing it should cost nothing.
    }
}
