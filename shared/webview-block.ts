import { tpl, type BlockDef } from './block-registry'
import type { WebviewBlock } from './blocks'

/**
 * Shipped in shared/ but registered by nobody until `core.webview` activates,
 * which is what makes it optional. Both halves of that extension import this
 * one definition: the server needs it to read and write messages, the browser
 * needs it to turn a message back into something to draw.
 */
export const WEBVIEW_BLOCK_DEF: BlockDef<WebviewBlock> = {
    type: 'webview',
    parse: (html: string, opts?: { css?: string; script?: string }): WebviewBlock => ({
        type: 'webview',
        html,
        ...(opts?.css ? { css: opts.css } : {}),
        ...(opts?.script ? { script: opts.script } : {}),
    }),
    serialize: (b: WebviewBlock) => {
        const parts: string[] = []
        if (b.css) parts.push(`css: ${tpl(b.css)}`)
        if (b.script) parts.push(`script: ${tpl(b.script)}`)
        const opts = parts.length ? `, { ${parts.join(', ')} }` : ''
        return `webview(${tpl(b.html)}${opts});`
    },
}
