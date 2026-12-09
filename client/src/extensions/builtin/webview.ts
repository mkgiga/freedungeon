import { render } from 'solid-js/web'
import { WEBVIEW_BLOCK_DEF } from '@shared/webview-block'
import type { WebviewBlock as WebviewBlockType } from '@shared/blocks'
import { WebviewBlock } from '../../components/chat/blocks/WebviewBlock'
import type { FreedungeonClient } from '../host'

/**
 * The browser half. It goes through `fd.ui.block` rather than reaching for the
 * renderer registry directly: a built-in that took a shortcut past its own
 * extension API would stop that API being the thing that has to work.
 *
 * `fd.ui.block` hands over an element, so the component is rendered into it
 * and the disposer returned - that is all Solid needs, and it keeps the mount
 * contract the same one a third-party extension gets.
 */
export function activate(fd: FreedungeonClient): void {
    fd.blocks.define(WEBVIEW_BLOCK_DEF)

    fd.ui.block('webview', (el, ctx) => {
        const block = ctx.block as WebviewBlockType
        return render(() => WebviewBlock({ block, onUpdate: () => {} }), el)
    })
}
