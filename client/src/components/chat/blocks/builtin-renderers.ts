import { defineBlockRenderer, type BlockRenderer } from './registry'
import { SpeechBlock } from './SpeechBlock'
import { TextBlock } from './TextBlock'
import { ImageBlock } from './ImageBlock'
import { PauseBlock } from './PauseBlock'
import { RollRandomBlock } from './RollRandomBlock'
import { UnformattedBlock } from './UnformattedBlock'
import { NoOpContinueBlock } from './NoOpContinueBlock'
import { DamageBlock } from './DamageBlock'
import { HealBlock } from './HealBlock'
import { GiveItemBlock } from './GiveItemBlock'
import { TakeItemBlock } from './TakeItemBlock'
import { UseItemBlock } from './UseItemBlock'
import { TryUseBlock } from './TryUseBlock'
import { InspectBlock } from './InspectBlock'
import { SetLocationBlock } from './SetLocationBlock'
import { ChoicePromptBlock } from './ChoicePromptBlock'
import { ChoiceBlock } from './ChoiceBlock'
import { UnknownBlock } from './UnknownBlock'

const BUILTIN: Record<string, BlockRenderer> = {
    speech: SpeechBlock as BlockRenderer,
    text: TextBlock as BlockRenderer,
    image: ImageBlock as BlockRenderer,
    pause: PauseBlock as BlockRenderer,
    rollRandom: RollRandomBlock as BlockRenderer,
    unformatted: UnformattedBlock as BlockRenderer,
    noOpContinue: NoOpContinueBlock as BlockRenderer,
    damage: DamageBlock as BlockRenderer,
    heal: HealBlock as BlockRenderer,
    giveItem: GiveItemBlock as BlockRenderer,
    takeItem: TakeItemBlock as BlockRenderer,
    useItem: UseItemBlock as BlockRenderer,
    tryUse: TryUseBlock as BlockRenderer,
    inspect: InspectBlock as BlockRenderer,
    setLocation: SetLocationBlock as BlockRenderer,
    choicePrompt: ChoicePromptBlock as BlockRenderer,
    choice: ChoiceBlock as BlockRenderer,
    unknown: UnknownBlock as BlockRenderer,
}

let registered = false

export function registerBuiltinRenderers(): void {
    if (registered) return
    registered = true
    for (const [type, renderer] of Object.entries(BUILTIN)) {
        defineBlockRenderer(type, renderer)
    }
}
