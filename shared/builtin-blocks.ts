import { arr, blocks, str, tpl, type BlockDef } from './block-registry'
import { admit, findActor, idList, roster, rollPassed } from './game-state/effects'
import type {
    ChoiceBlock, ChoicePromptBlock, ClearFlagBlock, DamageBlock, DefineItemBlock,
    EnterActorsBlock, GiveItemBlock, HealBlock, ImageBlock, InspectBlock, LeaveActorsBlock,
    NoOpContinueBlock, PauseBlock, RollEntry, RollRandomBlock, SetFlagBlock, SetHpBlock,
    SetLocationBlock, SpeechBlock, TakeItemBlock, TextBlock, TryUseBlock, UnformattedBlock,
    UseItemBlock, WebviewBlock,
} from './blocks'

/**
 * The app's own blocks, registered the way an extension registers one. There
 * is no privileged path: if something cannot be expressed here, an extension
 * could not express it either, which is the point.
 */
const BUILTIN: BlockDef[] = [
    {
        type: 'text',
        parse: (content: string): TextBlock => ({ type: 'text', content }),
        keep: (b: TextBlock) => b.content.trim() !== '',
        serialize: (b: TextBlock) => `text(${tpl(b.content)});`,
    },
    {
        type: 'speech',
        parse: (...args: any[]): SpeechBlock => {
            if (typeof args[1] === 'string') {
                const [actorId, dialogue, opts] = args as [string, string, { name?: string; expression?: string } | undefined]
                return {
                    type: 'speech',
                    actorId,
                    dialogue,
                    ...(opts?.name ? { name: opts.name } : {}),
                    ...(opts?.expression ? { expression: opts.expression } : {}),
                }
            }
            const [dialogue, opts] = args as [string, { name: string }]
            return { type: 'speech', dialogue, name: opts?.name }
        },
        keep: (b: SpeechBlock) => b.dialogue.trim() !== '',
        apply: (b: SpeechBlock, ctx, effects) => {
            if (b.actorId) admit(ctx, effects, [b.actorId])
        },
        serialize: (b: SpeechBlock) => {
            const dialogue = tpl(b.dialogue)
            if (b.actorId) {
                const parts: string[] = []
                if (b.name) parts.push(`name: ${str(b.name)}`)
                if (b.expression) parts.push(`expression: ${str(b.expression)}`)
                const opts = parts.length ? `, { ${parts.join(', ')} }` : ''
                return `speech(${str(b.actorId)}, ${dialogue}${opts});`
            }
            return `speech(${dialogue}, { name: ${str(b.name ?? '')} });`
        },
    },
    {
        type: 'pause',
        parse: (seconds: number): PauseBlock => ({ type: 'pause', seconds }),
        serialize: (b: PauseBlock) => `pause(${b.seconds});`,
    },
    {
        type: 'image',
        parse: (opts: { src: string; from: string; caption?: string; aspect?: ImageBlock['aspect'] }): ImageBlock => ({
            type: 'image',
            src: opts.src,
            from: opts.from,
            ...(opts.caption ? { caption: opts.caption } : {}),
            ...(opts.aspect ? { aspect: opts.aspect } : {}),
        }),
        serialize: (b: ImageBlock) => {
            const parts = [`src: ${str(b.src)}`, `from: ${str(b.from)}`]
            if (b.caption) parts.push(`caption: ${str(b.caption)}`)
            if (b.aspect) parts.push(`aspect: ${str(b.aspect)}`)
            return `image({ ${parts.join(', ')} });`
        },
    },
    {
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
    },
    {
        type: 'rollRandom',
        apply: (b: RollRandomBlock, _ctx, effects) => {
            const lines = b.rolls.map(r =>
                `${idList(r.actors)} rolled ${r.value} against a threshold of ${r.threshold} — ${rollPassed(r) ? 'SUCCESS' : 'FAILURE'}`)
            effects.push([`Rolled "${b.title}":`, ...lines].join('\n'))
        },
        parse: (opts: { title: string; subtitle: string; rolls: RollEntry[] }): RollRandomBlock => ({
            type: 'rollRandom',
            title: opts.title,
            subtitle: opts.subtitle,
            rolls: arr(opts.rolls),
        }),
        serialize: (b: RollRandomBlock) => {
            const rolls = b.rolls
                .map(r => `{ actors: [${r.actors.map(str).join(', ')}], threshold: ${r.threshold}, value: ${r.value} }`)
                .join(', ')
            return `rollRandom({ title: ${str(b.title)}, subtitle: ${str(b.subtitle)}, rolls: [${rolls}] });`
        },
    },
    {
        type: 'unformatted',
        parse: (content: string): UnformattedBlock => ({ type: 'unformatted', content }),
        serialize: (b: UnformattedBlock) => `unformatted(${tpl(b.content)});`,
    },
    {
        type: 'noOpContinue',
        parse: (): NoOpContinueBlock => ({ type: 'noOpContinue' }),
        serialize: () => `noOpContinue();`,
    },
    {
        type: 'enterActors',
        apply: (b: EnterActorsBlock, ctx, effects) => { admit(ctx, effects, b.actors, true) },
        parse: (actors: string[]): EnterActorsBlock => ({ type: 'enterActors', actors: arr(actors) }),
        serialize: (b: EnterActorsBlock) => `enterActors([${b.actors.map(str).join(', ')}]);`,
    },
    {
        type: 'leaveActors',
        apply: (b: LeaveActorsBlock, ctx, effects) => {
            const left: string[] = []
            const absent: string[] = []
            for (const id of b.actors) {
                const entry = ctx.scene.actors.active[id]
                if (!entry) { absent.push(id); continue }
                ctx.scene.actors.offscreen[id] = entry
                delete ctx.scene.actors.active[id]
                left.push(id)
            }
            const parts: string[] = []
            if (left.length > 0) parts.push(`${idList(left)} left the scene.`)
            if (absent.length > 0) parts.push(`${idList(absent)} were not in the scene.`)
            parts.push(`New scene state: ${roster(ctx)}`)
            effects.push(parts.join(' '))
        },
        parse: (actors: string[]): LeaveActorsBlock => ({ type: 'leaveActors', actors: arr(actors) }),
        serialize: (b: LeaveActorsBlock) => `leaveActors([${b.actors.map(str).join(', ')}]);`,
    },
    {
        type: 'setHp',
        apply: (b: SetHpBlock, ctx, effects) => {
            const found = findActor(ctx, b.actorId)
            if (found) found.entry.hp = b.value
            else admit(ctx, effects, [b.actorId])[0]!.hp = b.value
        },
        parse: (actorId: string, value: number): SetHpBlock => ({ type: 'setHp', actorId, value }),
        serialize: (b: SetHpBlock) => `setHp(${str(b.actorId)}, ${b.value});`,
    },
    {
        type: 'damage',
        apply: (b: DamageBlock, ctx, effects) => {
            const found = findActor(ctx, b.actorId)
            if (!found) return
            found.entry.hp = Math.max(0, found.entry.hp - b.amount)
            effects.push(`${b.actorId} took ${b.amount} damage (HP: ${found.entry.hp})`)
        },
        parse: (actorId: string, amount: number): DamageBlock => ({ type: 'damage', actorId, amount }),
        serialize: (b: DamageBlock) => `damage(${str(b.actorId)}, ${b.amount});`,
    },
    {
        type: 'heal',
        apply: (b: HealBlock, ctx, effects) => {
            const found = findActor(ctx, b.actorId)
            if (!found) return
            found.entry.hp = found.entry.hp + b.amount
            effects.push(`${b.actorId} healed ${b.amount} (HP: ${found.entry.hp})`)
        },
        parse: (actorId: string, amount: number): HealBlock => ({ type: 'heal', actorId, amount }),
        serialize: (b: HealBlock) => `heal(${str(b.actorId)}, ${b.amount});`,
    },
    {
        type: 'defineItem',
        apply: (b: DefineItemBlock, ctx, effects) => {
            ctx.itemDefs ??= {}
            const existed = ctx.itemDefs[b.key] !== undefined
            ctx.itemDefs[b.key] = {
                key: b.key,
                label: b.label,
                ...(b.description ? { description: b.description } : {}),
                ...(b.visualDescription ? { visualDescription: b.visualDescription } : {}),
                ...(b.icon ? { icon: b.icon } : {}),
            }
            effects.push(`${existed ? 'Redefined' : 'Defined'} item ${b.key} (${b.label})`)
        },
        parse: (opts: { key: string; label: string; description?: string; visualDescription?: string; icon?: string }): DefineItemBlock => ({
            type: 'defineItem',
            key: opts.key,
            label: opts.label,
            ...(opts.description ? { description: opts.description } : {}),
            ...(opts.visualDescription ? { visualDescription: opts.visualDescription } : {}),
            ...(opts.icon ? { icon: opts.icon } : {}),
        }),
        serialize: (b: DefineItemBlock) => {
            const parts = [`key: ${str(b.key)}`, `label: ${str(b.label)}`]
            if (b.description) parts.push(`description: ${str(b.description)}`)
            if (b.visualDescription) parts.push(`visualDescription: ${tpl(b.visualDescription)}`)
            if (b.icon) parts.push(`icon: ${str(b.icon)}`)
            return `defineItem({ ${parts.join(', ')} });`
        },
    },
    {
        type: 'giveItem',
        apply: (b: GiveItemBlock, ctx, effects) => {
            ctx.inventory[b.name] = (ctx.inventory[b.name] ?? 0) + b.qty
            effects.push(`Received ${b.qty}x ${ctx.itemDefs?.[b.name]?.label ?? b.name}`)
        },
        parse: (name: string, qty: number = 1): GiveItemBlock => ({ type: 'giveItem', name, qty: Number.isFinite(qty) ? qty : 1 }),
        serialize: (b: GiveItemBlock) => `giveItem(${str(b.name)}, ${b.qty});`,
    },
    {
        type: 'takeItem',
        apply: (b: TakeItemBlock, ctx, effects) => {
            const current = ctx.inventory[b.name] ?? 0
            const taken = Math.min(current, b.qty)
            ctx.inventory[b.name] = current - taken
            if (taken > 0) effects.push(`Lost ${taken}x ${ctx.itemDefs?.[b.name]?.label ?? b.name}`)
        },
        parse: (name: string, qty: number = 1): TakeItemBlock => ({ type: 'takeItem', name, qty: Number.isFinite(qty) ? qty : 1 }),
        serialize: (b: TakeItemBlock) => `takeItem(${str(b.name)}, ${b.qty});`,
    },
    {
        type: 'useItem',
        apply: (b: UseItemBlock, ctx, effects) => {
            const current = ctx.inventory[b.item] ?? 0
            const used = Math.min(current, b.qty)
            ctx.inventory[b.item] = current - used
            if (used > 0) effects.push(`Used ${used}x ${ctx.itemDefs?.[b.item]?.label ?? b.item} on ${b.target}`)
        },
        parse: (item: string, target: string, qty: number = 1): UseItemBlock => ({ type: 'useItem', item, target, qty }),
        serialize: (b: UseItemBlock) => `useItem(${str(b.item)}, ${str(b.target)}, ${b.qty});`,
    },
    {
        type: 'setFlag',
        apply: (b: SetFlagBlock, ctx, effects) => {
            const prev = ctx.flags[b.key]
            ctx.flags[b.key] = b.value
            if (prev === undefined) effects.push(`Flag set: ${b.key} = ${JSON.stringify(b.value)}`)
            else if (prev !== b.value) effects.push(`Flag updated: ${b.key} = ${JSON.stringify(b.value)} (was ${JSON.stringify(prev)})`)
        },
        parse: (key: string, value: string | number | boolean): SetFlagBlock => ({ type: 'setFlag', key, value }),
        serialize: (b: SetFlagBlock) => {
            const v = typeof b.value === 'string' ? str(b.value) : String(b.value)
            return `setFlag(${str(b.key)}, ${v});`
        },
    },
    {
        type: 'clearFlag',
        apply: (b: ClearFlagBlock, ctx, effects) => {
            if (ctx.flags[b.key] !== undefined) {
                delete ctx.flags[b.key]
                effects.push(`Flag cleared: ${b.key}`)
            }
        },
        parse: (key: string): ClearFlagBlock => ({ type: 'clearFlag', key }),
        serialize: (b: ClearFlagBlock) => `clearFlag(${str(b.key)});`,
    },
    {
        type: 'setLocation',
        apply: (b: SetLocationBlock, ctx, effects) => {
            const prev = ctx.scene.location
            ctx.scene.location = b.description
            if (prev !== b.description) effects.push(`Scene location: ${b.description}`)
        },
        parse: (description: string): SetLocationBlock => ({ type: 'setLocation', description }),
        serialize: (b: SetLocationBlock) => `setLocation(${str(b.description)});`,
    },
    {
        type: 'choicePrompt',
        parse: (options: string[]): ChoicePromptBlock => ({ type: 'choicePrompt', options: arr(options) }),
        serialize: (b: ChoicePromptBlock) => `choicePrompt([${b.options.map(str).join(', ')}]);`,
    },
    {
        type: 'choice',
        parse: (text: string): ChoiceBlock => ({ type: 'choice', text }),
        serialize: (b: ChoiceBlock) => `choice(${tpl(b.text)});`,
    },
    {
        type: 'tryUse',
        parse: (opts: { what: string; on: string }): TryUseBlock => ({ type: 'tryUse', what: opts.what, on: opts.on }),
        serialize: (b: TryUseBlock) => `tryUse({ what: ${str(b.what)}, on: ${str(b.on)} });`,
    },
    {
        type: 'inspect',
        parse: (target: string): InspectBlock => ({ type: 'inspect', target }),
        serialize: (b: InspectBlock) => `inspect(${str(b.target)});`,
    },
]

let registered = false

export function registerBuiltinBlocks(): void {
    if (registered) return
    registered = true
    for (const def of BUILTIN) blocks.define(def)
}
