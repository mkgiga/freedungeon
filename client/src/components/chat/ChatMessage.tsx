import { createMemo, For, Show } from 'solid-js'
import { Dynamic } from 'solid-js/web'
import { MdFillMore_horiz } from 'solid-icons/md'
import type { ChatMessage as ChatMessageType } from '@shared/types'
import { parseBlocks, serializeBlocks, type Block } from './blocks'
import { trpc } from '../../trpc'
import { Dropdown } from '../Dropdown'
import { useModal } from '../Modal'
import { Text } from '../typography/Text'
import { Em } from '../typography/Em'
import { blockRenderer } from './blocks/registry'
import { registerBuiltinRenderers } from './blocks/builtin-renderers'
import { latestMessageId } from './latest'
import { extensionEnabled } from '@shared/extensions'
import { state } from '../../state'
import { usePlayback } from './playback'
import { useRehydrationConfirm } from './rehydration'

registerBuiltinRenderers()

const SILENT_BLOCK_TYPES = new Set<Block['type']>([
    'enterActors', 'leaveActors', 'setHp', 'defineItem', 'setFlag', 'clearFlag',
])

export const isRenderedBlock = (block: Block) => !SILENT_BLOCK_TYPES.has(block.type)

export function lastRenderedBlock(content: string): Block | undefined {
    const blocks = parseBlocks(content)
    for (let i = blocks.length - 1; i >= 0; i--) {
        const b = blocks[i]
        if (b && isRenderedBlock(b)) return b
    }
    return undefined
}

export function ChatMessage(props: {
    message: ChatMessageType
    prevBlock?: Block
}) {
    const blocks = createMemo(() => parseBlocks(props.message.content))

    const precedingRendered = (i: number): Block | undefined => {
        const bs = blocks()
        for (let k = i - 1; k >= 0; k--) {
            const b = bs[k]
            if (b && isRenderedBlock(b)) return b
        }
        return props.prevBlock
    }
    const modal = useModal()
    const playback = usePlayback()
    const withRehydrationConfirm = useRehydrationConfirm()

    const isFutureBlock = (i: number) =>
        props.message.id === playback.playingMessageId() && i >= playback.cursor()

    const isPlaying = () => props.message.id === playback.playingMessageId()

    // A block that is already showing when it mounts in a message that arrived
    // live animates in; one held back by playback gets the reveal transition
    // instead. Indexes are remembered so an edit's re-parse doesn't replay it.
    const isLive = playback.isLiveMessage(props.message.id)
    const mountedBlocks = new Set<number>()
    const markEntering = (el: HTMLDivElement, i: number) => {
        if (isLive && !mountedBlocks.has(i) && !isFutureBlock(i)) el.classList.add('chat-block-enter')
        mountedBlocks.add(i)
    }

    const isLatest = () => latestMessageId() === props.message.id
    const choiceEnabled = () => extensionEnabled(state.userPreferences, 'core.choicePrompts')
    const chosenIndex = () => props.message.metadata?.chosenIndex as number | undefined

    const isVisible = () =>
        props.message.role !== 'assistant' || playback.isMessageRevealed(props.message.id)

    const handleMessageClick = (e: MouseEvent) => {
        if (!isPlaying()) return
        const target = e.target as HTMLElement | null
        if (target?.closest('button:not(:disabled), input, textarea, select, .editable-text, a[href]')) return
        playback.tap()
    }

    const chooseOption = async (optionIndex: number) => {
        if (state.isGenerating) return
        await withRehydrationConfirm('Choose anyway', () => {
            playback.skipAll()
            return trpc.chat.chooseOption
                .mutate({ messageId: props.message.id, optionIndex })
                .then(() => {})
        })
    }

    const updateBlock = (index: number, updated: Block) => {
        const current = blocks()
        const newBlocks = current.map((b, i) => (i === index ? updated : b))
        const newContent = serializeBlocks(newBlocks)
        if (newContent === props.message.content) return
        trpc.chat.updateMessage.mutate({ id: props.message.id, content: newContent })
    }

    const confirmDelete = () => {
        modal.open({
            title: 'Delete Message',
            content: () => (
                <div>
                    <Text>Are you sure you want to delete this <Em type="danger" bold>message</Em>?</Text>
                    <div class="modal-confirm-actions">
                        <button class="modal-btn modal-btn-cancel" onClick={() => modal.close()}>Cancel</button>
                        <button
                            class="modal-btn modal-btn-confirm"
                            onClick={() => {
                                trpc.chat.deleteMessage.mutate({ id: props.message.id })
                                modal.close()
                            }}
                        >
                            Delete
                        </button>
                    </div>
                </div>
            ),
        })
    }

    return (
        <Show when={isVisible()}>
        <div
            class="chat-message"
            classList={{ 'chat-message-playing': isPlaying() }}
            onClick={handleMessageClick}
        >
            <div class="chat-message-actions">
                <Dropdown
                    trigger={<MdFillMore_horiz size={18} />}
                    items={[
                        { label: 'Regenerate', onClick: () => trpc.chat.regenerateMessage.mutate({ id: props.message.id }) },
                        { label: 'Rewind here', onClick: () => trpc.chat.rewindToMessage.mutate({ id: props.message.id }) },
                        { label: 'Branch from here', onClick: () => trpc.chat.branchFromMessage.mutate({ id: props.message.id }) },
                        { label: 'Delete', danger: true, onClick: confirmDelete },
                    ]}
                />
            </div>
            <For each={blocks()}>
                {(block, i) => (
                    <div
                        ref={(el) => markEntering(el, i())}
                        classList={{ 'chat-block-future': isFutureBlock(i()), 'block-container': true }}
                    >
                        <Dynamic
                            component={blockRenderer(block.type)}
                            block={block}
                            onUpdate={(b: Block) => updateBlock(i(), b)}
                            isActive={playback.isActiveBlock(props.message.id, i())}
                            onAdvance={() => playback.advance()}
                            prevBlock={precedingRendered(i())}
                            interactive={block.type === 'choicePrompt'
                                ? choiceEnabled() && isLatest() && chosenIndex() == null
                                : !isPlaying()}
                            messageId={props.message.id}
                            chosenIndex={chosenIndex() ?? null}
                            onChoose={(index: number) => chooseOption(index)}
                        />
                    </div>
                )}
            </For>
        </div>
        </Show>
    )
}
