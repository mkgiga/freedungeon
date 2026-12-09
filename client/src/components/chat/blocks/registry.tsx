import { onCleanup, type Component } from 'solid-js'
import type { Block } from '../blocks'

/**
 * Everything a block could want to draw itself. One shape for every renderer
 * rather than a bespoke call per type: a renderer reads the fields it cares
 * about and ignores the rest, which is what lets the feed look a block's
 * renderer up instead of knowing them all by name.
 */
export type BlockRenderProps = {
    block: any
    onUpdate: (block: any) => void
    isActive: boolean
    onAdvance: () => void
    prevBlock: Block | undefined
    interactive: boolean
    messageId: string
    chosenIndex: number | null
    onChoose: (index: number) => void
}

export type BlockRenderer = Component<BlockRenderProps>

/**
 * What an extension's browser code is handed: an empty element and the block
 * to draw into it. Imperative, exactly like `fd.ui.slot`, so extension code
 * needs no framework of ours - and the returned teardown is called when the
 * block leaves the feed.
 */
export type BlockMount = (
    el: HTMLElement,
    ctx: { block: any; messageId: string; interactive: boolean },
) => void | (() => void)

const renderers = new Map<string, BlockRenderer>()

export function defineBlockRenderer(type: string, renderer: BlockRenderer): () => void {
    if (renderers.has(type)) {
        console.warn(`[blocks] renderer for "${type}" replaced`)
    }
    renderers.set(type, renderer)
    return () => {
        if (renderers.get(type) === renderer) renderers.delete(type)
    }
}

/** Register an imperative mount, wrapped so the feed only ever sees a component. */
export function defineBlockMount(type: string, mount: BlockMount): () => void {
    const renderer: BlockRenderer = (props) => {
        const bind = (el: HTMLDivElement) => {
            let teardown: void | (() => void)
            try {
                teardown = mount(el, {
                    block: props.block,
                    messageId: props.messageId,
                    interactive: props.interactive,
                })
            } catch (err) {
                console.error(`[blocks] mount for "${type}" threw`, err)
            }
            onCleanup(() => {
                try { teardown?.() } catch (err) {
                    console.warn(`[blocks] teardown for "${type}" threw`, err)
                }
                el.replaceChildren()
            })
        }
        return <div class="chat-block chat-block-custom" data-block-type={type} ref={bind} />
    }
    return defineBlockRenderer(type, renderer)
}

/**
 * Undefined for a block nobody draws - a type from a newer build, or one whose
 * extension is switched off. The feed renders nothing for it and carries on,
 * which is the same thing it already did for a type the switch never matched.
 */
export function blockRenderer(type: string): BlockRenderer | undefined {
    return renderers.get(type)
}

export function registeredBlockTypes(): string[] {
    return [...renderers.keys()]
}
