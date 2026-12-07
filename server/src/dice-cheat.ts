import { isExtensionActive } from './extensions/registry'
import { extensionValues } from './extensions/host'
import { state } from './server'
import type { DiceRollsConfig } from './extensions/builtin/dice-rolls'
import type { RollEntry } from '@shared/blocks'

const DICE_ROLLS_ID = 'core.diceRolls'

function cheatEnabled(): boolean {
    if (!isExtensionActive(DICE_ROLLS_ID)) return false
    return (extensionValues(DICE_ROLLS_ID) as unknown as DiceRollsConfig)?.cheat === true
}

/**
 * A roll beats its threshold only by coming out strictly above it, so the
 * winning band is `threshold + 1` upward and is never empty - the schema caps
 * a threshold at 99. The dungeon master still sets the odds it thinks the
 * attempt deserves; this only decides where in the range the player lands.
 *
 * Rolls the player's character has no part in are left alone, including the
 * opposing side of a contested moment, which is the whole point of settling
 * both in one call.
 */
export function applyDiceCheat(rolls: RollEntry[]): RollEntry[] {
    if (!cheatEnabled()) return rolls
    const player = state.userPreferences.playerCharacterId
    if (!player) return rolls

    return rolls.map(roll => {
        if (!roll.actors.includes(player)) return roll
        const floor = roll.threshold + 1
        return { ...roll, value: floor + Math.floor(Math.random() * (101 - floor)) }
    })
}
