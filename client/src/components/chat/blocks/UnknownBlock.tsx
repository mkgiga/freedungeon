import { MdFillExtension } from 'solid-icons/md'
import { blockOwner, type UnknownBlock as UnknownBlockType } from '@shared/blocks'
import { state } from '../../../state'
import { Text } from '../../typography/Text'

/**
 * Something the turn produced that nothing currently registered can draw -
 * usually an extension that is switched off. The message keeps it either way:
 * the parse holds on to the call so a re-save puts it back untouched, so this
 * marks where it will reappear once whatever draws it is on again.
 */
export function UnknownBlock(props: { block: UnknownBlockType }) {
    const owner = () => {
        const id = blockOwner(props.block.verb)
        if (!id) return null
        return state.extensions?.[id]?.manifest?.name ?? null
    }

    return (
        <div class="chat-block chat-block-unavailable">
            <MdFillExtension size={16} aria-hidden="true" />
            <Text size="sm">
                {owner() ? `Turn on ${owner()} to see this` : 'Not available right now'}
            </Text>
        </div>
    )
}
