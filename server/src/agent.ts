import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { nanoid } from 'nanoid';
import { Hono } from 'hono';
import { COMMANDS, enabledCommandNames, type CommandName } from '@shared/game-state/commands';
import { QUERIES, type QueryName } from '@shared/game-state/queries';
import { applyBlockToCtx } from '@shared/game-state';
import { parseBlocks, serializeBlocks, type Block } from '@shared/blocks';
import { mutate, state } from './server';
import { db, hydrateChatMessage, saveMessage } from './db';
import { parseMacros } from './macro';
import { applyDiceCheat } from './dice-cheat';
import { emit, isExtensionActive, promptSections } from './extensions/registry';
import { visible } from '@shared/visibility';
import { queueItemIcon, itemIconsEnabled, queueSceneImage, sceneImagesEnabled, type ImageAspect } from './item-icons';
import { runTurn, setCurrentTurnResult } from './game-state';
import { normalizeModelMessage } from './game-state/debug';
import { log } from './logger';
import { isEmbedded } from './embedded';
import { dependencyPath, verifyDependency } from './dependencies';
import { ActionableError, notification } from './notifications';
import { DEPENDENCIES } from '@shared/dependencies';
import { getDefaultSystemPrompt } from './system-prompt';
import { runScenarioTool } from './scenario-agent';
import type { ScenarioToolName } from '@shared/scenario-agent/tools';
import type { ModelMessage } from 'ai';
import type { GameStateContext, LLMConfig } from '@shared/types';
import { runAiSdkTurn, loadAiTranscript, saveAiTranscript } from './ai-agent';

const AGENT_PORT = Number(process.env.AGENT_PORT ?? 8076);
const AGENT_URL = `http://127.0.0.1:${AGENT_PORT}`;
const CANCEL_TIMEOUT_MS = 15_000;

let agentProcess: ChildProcess | null = null;

const NO_AGENT = 'The agent process has not been started.';

/**
 * Why the server has to prove the agent is its own: the port is fixed, and on
 * Windows a kill doesn't run exit handlers, so an agent stranded by a previous
 * run keeps listening. Our own child then dies of EADDRINUSE and the stranded
 * one answers `/prompt` with a 200 - running whatever code and whatever
 * environment it was started with. That is invisible from here, and it is how
 * a switch like auto-memory can look enabled again long after being turned
 * off. A token we hand only our own child tells the two apart.
 *
 * Holds the reason the agent is unusable, or null once it has answered.
 */
let agentFault: Promise<string | null> = Promise.resolve(NO_AGENT);

export async function spawnAgentProcess() {
    if (agentProcess) return;
    const token = nanoid();

    const [command, args, cwd] = isEmbedded()
        ? [process.execPath, ['--agent'], undefined]
        : ['bun', ['run', 'index.ts'], path.join(import.meta.dirname, '..', '..', 'integrations', 'agent-claude')];

    const claudeCli = await dependencyPath('claudeCli');

    log.server.info(`Spawning agent process${cwd ? ` from ${cwd}` : ''} on port ${AGENT_PORT}...`);
    const proc = spawn(command, args, {
        cwd,
        env: {
            ...process.env,
            AGENT_PORT: String(AGENT_PORT),
            SERVER_RPC_URL: `http://127.0.0.1:${process.env.FREEDUNGEON_PORT ?? process.env.SERVER_PORT ?? 8078}/agent-rpc`,
            ...(claudeCli ? { CLAUDE_CLI_PATH: claudeCli } : {}),
            // The dungeon master must not keep notes between sessions. Auto
            // memory is on by default and keyed to the git repository, so every
            // chat would share one memory directory and recall actors and notes
            // the user has since deleted. `bridge.ts` asks for the same thing
            // per call through `settings.autoMemoryEnabled`; this is the belt
            // to that braces, and it is the stronger of the two - the CLI
            // checks the variable before it reads any settings layer.
            CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
            AGENT_TOKEN: token,
        },
        stdio: 'inherit',
    });
    proc.on('exit', (code) => {
        log.server.warn(`Agent process exited with code ${code}`);
        agentProcess = null;
    });
    proc.on('error', (err) => {
        log.server.error(`Agent process error: ${err.message}`);
    });
    agentProcess = proc;
    agentFault = confirmOwnAgent(token);
}

async function confirmOwnAgent(token: string): Promise<string | null> {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
        const answer = await fetch(`${AGENT_URL}/health`).then(r => r.text()).catch(() => null);
        if (answer === token) return null;
        if (answer !== null) {
            const fault = `Port ${AGENT_PORT} is held by an agent this server did not start `
                + '- another copy of freedungeon is probably still running. '
                + 'Close it and restart.';
            log.server.error(fault);
            notification({
                title: 'Agent port taken',
                content: fault,
                backgroundColor: '#7a1f1f',
                textColor: '#fff',
                show: true,
                toast: true,
                push: false,
            });
            return fault;
        }
        await Bun.sleep(250);
    }
    const fault = `The agent did not come up on port ${AGENT_PORT}.`;
    log.server.error(fault);
    return fault;
}

/**
 * The CLI path is passed through the environment at spawn time, so a process
 * started before the download keeps running without it until restarted.
 */
export async function restartAgentProcess() {
    killAgentProcess();
    await spawnAgentProcess();
}

export function killAgentProcess() {
    if (agentProcess) {
        agentProcess.kill('SIGTERM');
        agentProcess = null;
    }
    agentFault = Promise.resolve(NO_AGENT);
}

type ExecRequest = {
    kind: 'exec';
    chatId: string;
    command: CommandName;
    args: Record<string, unknown>;
    sdkUuid?: string;
};

type QueryRequest = {
    kind: 'query';
    chatId: string;
    query: QueryName;
    args: Record<string, unknown>;
};

type AnnouncementRequest = {
    kind: 'announce';
    chatId: string;
    sessionId?: string;
    turnId?: string;
    event: 'turn_started' | 'turn_ended' | 'session_captured';
};

type SdkUuidRequest = {
    kind: 'sdk_uuid';
    chatId: string;
    messageId: string;
    sdkUuid: string;
};

type TurnClosedRequest = {
    kind: 'turn_closed';
    chatId: string;
    messageIds: string[];
    trailingWrapperUuid: string;
    trailingWrapperSessionId: string;
};

type ScenarioRequest = {
    kind: 'scenario';
    chatId: string;
    tool: string;
    args: Record<string, unknown>;
};

type RpcRequest = ExecRequest | QueryRequest | AnnouncementRequest | SdkUuidRequest | TurnClosedRequest | ScenarioRequest;

export const agentRpcRouter = new Hono();

agentRpcRouter.post('/', async (c) => {
    let body: RpcRequest;
    try {
        body = await c.req.json();
    } catch {
        return c.json({ error: 'invalid_json' }, 400);
    }

    if (body.kind === 'exec') return c.json(await handleExec(body));
    if (body.kind === 'query') return c.json(handleQuery(body));
    if (body.kind === 'announce') return c.json(handleAnnounce(body));
    if (body.kind === 'sdk_uuid') return c.json(handleSdkUuid(body));
    if (body.kind === 'turn_closed') return c.json(handleTurnClosed(body));
    if (body.kind === 'scenario') {
        return c.json(await runScenarioTool(body.chatId, body.tool as ScenarioToolName, body.args));
    }
    return c.json({ error: 'unknown_kind' }, 400);
});

function handleTurnClosed(req: TurnClosedRequest) {
    let stamped = 0;
    for (const messageId of req.messageIds) {
        const msg = state.currentChat.messages[messageId];
        if (!msg) continue;
        const nextMeta = {
            ...(msg.metadata ?? {}),
            sdkTurnCloserUuid: req.trailingWrapperUuid,
            sdkTurnCloserSessionId: req.trailingWrapperSessionId,
        };
        const updated = { ...msg, metadata: nextMeta, updatedAt: Date.now() };
        mutate(s => { s.currentChat.messages[messageId] = updated });
        stamped++;
    }
    log.server.info(`Turn closer ${req.trailingWrapperUuid.slice(0, 8)}… in session ${req.trailingWrapperSessionId.slice(0, 8)}… stamped on ${stamped}/${req.messageIds.length} messages for chat ${req.chatId}`);
    return { ok: true, stamped };
}

function handleSdkUuid(req: SdkUuidRequest) {
    const msg = state.currentChat.messages[req.messageId];
    if (!msg) return { error: 'message_not_found' };
    const nextMeta = { ...(msg.metadata ?? {}), sdkUuid: req.sdkUuid };
    const updated = { ...msg, metadata: nextMeta, updatedAt: Date.now() };
    mutate(s => { s.currentChat.messages[req.messageId] = updated });
    return { ok: true };
}

export async function execCommand(
    chatId: string,
    command: CommandName,
    args: Record<string, unknown>,
    sdkUuid?: string,
) {
    const spec = COMMANDS[command];
    if (!spec) return { error: `unknown_command: ${command}` };

    const parsed = spec.schema.safeParse(args);
    if (!parsed.success) {
        return { error: `invalid_args: ${parsed.error.message}` };
    }

    if (state.currentChat.id !== chatId) {
        return { error: `chat_mismatch: agent is acting on ${chatId} but server's current chat is ${state.currentChat.id}` };
    }

    if (spec.validate) {
        const invalid = (spec.validate as (a: unknown, c: GameStateContext) => string | null)(
            parsed.data,
            state.currentChat.gameState,
        );
        if (invalid) return { error: `invalid_action: ${invalid}` };
    }

    const block = (spec.toBlock as (a: unknown) => ReturnType<typeof spec.toBlock>)(parsed.data);

    if (command === 'show_image') {
        const { key } = parsed.data as { key: string };
        const image = (state.currentChat.assets.images ?? [])
            .map((id) => state.assets.images[id])
            .find((i) => i?.key === key);
        if (!image) return { error: `unknown_image: no image with key "${key}" is attached to this chat. Call list_images for the available keys.` };
        (block as { src: string }).src = image.url;
    }

    if (block.type === 'defineItem') {
        const existing = state.currentChat.gameState.itemDefs?.[block.key]?.icon;
        if (existing) block.icon = existing;
    }

    if (block.type === 'rollRandom') {
        block.rolls = applyDiceCheat(block.rolls);
    }

    const effects: string[] = [];
    const ctxBefore = JSON.parse(JSON.stringify(state.currentChat.gameState));
    // Inside the draft, not on the live store. Mutating `state` directly and
    // then assigning it back emits nothing Immer can see as a change, so the
    // client kept last turn's game state until the next turn's `runTurn`
    // replay happened to assign a fresh object.
    mutate(s => { applyBlockToCtx(s.currentChat.gameState, block, effects) });

    const messageId = nanoid();
    const now = Date.now();
    const serialized = serializeBlocks([block]);

    const metadata: Record<string, unknown> = { agent: true };
    if (sdkUuid) metadata.sdkUuid = sdkUuid;

    const message = {
        id: messageId,
        role: 'assistant' as const,
        chatId,
        content: serialized,
        createdAt: now,
        updatedAt: now,
        metadata,
    };
    mutate(s => { s.currentChat.messages[messageId] = message });

    if (command === 'generate_image') {
        const args = parsed.data as { description: string; aspect: ImageAspect };
        queueSceneImage(args.description, args.aspect, messageId, (url) =>
            void attachGeneratedImage(chatId, messageId, url));
    }

    if (block.type === 'defineItem' && !block.icon && itemIconsEnabled()) {
        const prompt = block.visualDescription ?? block.description ?? block.label;
        const key = block.key;
        queueItemIcon(block.label, prompt, key, (url) => void attachItemIcon(chatId, messageId, key, url));
    }

    emit('command.executed', {
        chatId,
        command,
        args: parsed.data as Record<string, unknown>,
        messageId,
        gameState: state.currentChat.gameState,
    });

    return {
        ok: true,
        messageId,
        effects: effects.length > 0 ? effects.join('\n') : describeNoOp(command, parsed.data, ctxBefore, state.currentChat.gameState),
    };
}

/**
 * Patch one message's blocks from a job that finished after the fact.
 *
 * The chat the job belongs to may no longer be the loaded one by the time the
 * backend answers, so a background chat is written straight to the database -
 * the store copy is rebuilt from it on the next load. `rewrite` returns null
 * to abandon the patch when the block it wanted is gone or already filled.
 */
async function patchMessageBlocks(
    chatId: string,
    messageId: string,
    rewrite: (blocks: Block[]) => Block[] | null,
): Promise<boolean> {
    if (state.currentChat.id === chatId) {
        const msg = state.currentChat.messages[messageId];
        if (!msg) return false;
        const next = rewrite(parseBlocks(msg.content));
        if (!next) return false;
        mutate(s => { s.currentChat.messages[messageId] = {
            ...msg,
            content: serializeBlocks(next),
            updatedAt: Date.now(),
        } });
        return true;
    }

    const row = await db.selectFrom('chat_messages').selectAll()
        .where('id', '=', messageId).executeTakeFirst();
    if (!row) return false;
    const next = rewrite(parseBlocks(row.content));
    if (!next) return false;
    saveMessage({
        ...hydrateChatMessage(row),
        content: serializeBlocks(next),
        updatedAt: Date.now(),
    });
    return true;
}

function attachGeneratedImage(chatId: string, messageId: string, url: string): Promise<boolean> {
    return patchMessageBlocks(chatId, messageId, (blocks) => {
        const target = blocks.find(b => b.type === 'image' && b.from === 'generated' && !b.src);
        if (!target) return null;
        return blocks.map(b => (b === target ? { ...target, src: url } : b));
    });
}

async function attachItemIcon(chatId: string, messageId: string, key: string, url: string): Promise<void> {
    const patched = await patchMessageBlocks(chatId, messageId, (blocks) => {
        const target = blocks.find(b => b.type === 'defineItem' && b.key === key);
        if (!target || target.type !== 'defineItem' || target.icon) return null;
        return blocks.map(b => (b === target ? { ...target, icon: url } : b));
    });
    if (!patched) return;

    // Only the loaded chat has a live game state; a background chat rebuilds
    // its own from the message log the next time it is opened.
    if (state.currentChat.id !== chatId) return;
    const defs = state.currentChat.gameState.itemDefs;
    if (defs?.[key]) {
        mutate(s => { s.currentChat.gameState.itemDefs[key] = { ...defs[key]!, icon: url } });
    }
}

function handleExec(req: ExecRequest) {
    return execCommand(req.chatId, req.command, req.args, req.sdkUuid);
}

function describeNoOp(command: string, args: any, ctxBefore: any, ctxAfter: any): string {
    if (JSON.stringify(ctxBefore) === JSON.stringify(ctxAfter)) {
        return `${command} accepted (no state change). args: ${JSON.stringify(args)}`;
    }
    return `${command} accepted. args: ${JSON.stringify(args)}`;
}

export function runQuery(chatId: string, query: QueryName, args: Record<string, unknown>) {
    const spec = QUERIES[query];
    if (!spec) return { error: `unknown_query: ${query}` };

    const parsed = spec.schema.safeParse(args);
    if (!parsed.success) {
        return { error: `invalid_args: ${parsed.error.message}` };
    }

    if (state.currentChat.id !== chatId) {
        return { error: `chat_mismatch: agent is querying ${chatId} but server's current chat is ${state.currentChat.id}` };
    }

    const actors = visible(
        state.currentChat.assets.actors
            .map((id) => state.assets.actors[id])
            .filter((a): a is NonNullable<typeof a> => Boolean(a)),
    )
        .map((a) => ({
            id: a.customId || a.id,
            name: a.name,
            description: a.description,
            expressions: Object.keys(a.expressions),
        }));

    const notes = visible(
        Object.entries(state.currentChat.assets.notes)
            .filter(([, ref]) => ref.enabled)
            .map(([id]) => state.assets.notes[id])
            .filter((n): n is NonNullable<typeof n> => Boolean(n)),
    )
        .map((n) => ({ title: n.title, type: n.type, content: n.content }));

    const images = (state.currentChat.assets.images ?? [])
        .map((id) => state.assets.images[id])
        .filter((i): i is NonNullable<typeof i> => Boolean(i))
        .map((i) => ({ key: i.key, label: i.label }));

    const deps = {
        ctx: state.currentChat.gameState,
        actors,
        notes,
        images,
    };

    const result = (spec.run as (a: unknown, d: typeof deps) => string)(parsed.data, deps);
    return { ok: true, result };
}

function handleQuery(req: QueryRequest) {
    return runQuery(req.chatId, req.query, req.args);
}

function handleAnnounce(req: AnnouncementRequest) {
    if (req.event === 'session_captured' && req.sessionId) {
        db.updateTable('chats')
            .set({ agent_session_id: req.sessionId })
            .where('id', '=', req.chatId)
            .execute();
        if (state.currentChat.id === req.chatId && state.currentChat.agentRehydration !== null) {
            mutate(s => { s.currentChat.agentRehydration = null });
        }
        log.server.info(`Captured agent session ${req.sessionId} for chat ${req.chatId}`);
    }
    if (req.event === 'turn_ended') {
        if (!endTurn(req.turnId)) {
            log.server.info(`Ignoring turn_ended from superseded turn ${req.turnId ?? '(none)'}`);
            return { ok: true };
        }
        if (state.currentChat.id === req.chatId) {
            void writeFlagsSnapshot(req.chatId, state.currentChat.gameState.flags);
        }
        emit('turn.end', { chatId: req.chatId });
    }
    return { ok: true };
}

async function writeFlagsSnapshot(chatId: string, flags: Record<string, unknown>) {
    try {
        await db.updateTable('chats')
            .set({ last_agent_flags_snapshot: JSON.stringify(flags) })
            .where('id', '=', chatId)
            .execute();
    } catch (err) {
        log.server.error(`Failed to snapshot flags for chat ${chatId}: ${err instanceof Error ? err.message : String(err)}`);
    }
}

/**
 * Call after any destructive op (regen, rewind) that re-replays history -
 * otherwise the next prompt's delta compares against a snapshot of a pruned
 * reality and produces noise.
 */
export async function resetFlagsSnapshotToCurrent(chatId: string) {
    if (state.currentChat.id !== chatId) return;
    await writeFlagsSnapshot(chatId, state.currentChat.gameState.flags);
}

function buildFlagsDelta(
    snapshot: Record<string, unknown> | null,
    current: Record<string, unknown>,
): string {
    if (snapshot === null) return '';
    const lines: string[] = [];
    for (const [key, val] of Object.entries(current)) {
        if (!(key in snapshot)) {
            lines.push(`- flag "${key}" added (value: ${JSON.stringify(val)})`);
        } else if (JSON.stringify(snapshot[key]) !== JSON.stringify(val)) {
            lines.push(`- flag "${key}" changed: ${JSON.stringify(snapshot[key])} -> ${JSON.stringify(val)}`);
        }
    }
    for (const key of Object.keys(snapshot)) {
        if (!(key in current)) {
            lines.push(`- flag "${key}" removed`);
        }
    }
    return lines.join('\n');
}

type SystemNoticeSection = { heading: string; body: string };

function wrapWithSystemNotice(sections: SystemNoticeSection[], userContent: string): string {
    const lines: string[] = ['<system_notice>'];
    const nonEmpty = sections.filter(s => s.body.trim() !== '');
    nonEmpty.forEach((s, i) => {
        if (i > 0) lines.push('');
        lines.push(s.heading);
        lines.push('');
        lines.push(s.body);
    });
    lines.push('</system_notice>', '', userContent);
    return lines.join('\n');
}

function wrapWithHistoryPreamble(
    allMessages: import('@shared/types').ChatMessage[],
    excludeMessageId: string,
    newUserContent: string,
): string {
    const prior = allMessages
        .filter(m => m.id !== excludeMessageId)
        .sort((a, b) => (a.createdAt - b.createdAt) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

    if (prior.length === 0) return newUserContent;

    const sections: string[] = [];
    let runRole: string | null = null;
    let runLines: string[] = [];

    const flush = () => {
        if (runRole === null || runLines.length === 0) return;
        const tag = runRole === 'user' ? 'user' : 'agent';
        sections.push(`[${tag}]\n${runLines.join('\n')}`);
        runLines = [];
    };

    for (const msg of prior) {
        if (msg.role !== runRole) {
            flush();
            runRole = msg.role;
        }
        runLines.push(msg.content);
    }
    flush();

    return [
        '<replayed_history>',
        'The simulation has been running. The following events have already occurred — your memory of the conversation so far, reconstructed from persisted records. They are ground truth; the current game state (queryable via the read tools) reflects their cumulative effect. Do NOT respond to them as if they are happening now.',
        '',
        sections.join('\n\n'),
        '</replayed_history>',
        '',
        '<current_input>',
        newUserContent,
        '</current_input>',
    ].join('\n');
}

/**
 * The turn the UI is currently showing as in-flight. Everything that ends a
 * turn - the sidecar's announce, the dispatch promise settling, an explicit
 * cancel - has to prove it owns this one before clearing it. A turn that was
 * cancelled still takes time to unwind, and without the check its teardown
 * lands on whatever turn started in the meantime and declares the app idle
 * while that one is still streaming.
 */
let activeTurn: { id: string; chatId: string } | null = null;

function beginTurn(chatId: string): string {
    if (activeTurn) throw new Error('A turn is already in progress.');
    const id = nanoid();
    activeTurn = { id, chatId };
    mutate(s => { s.isGenerating = true });
    return id;
}

function endTurn(turnId: string | undefined): boolean {
    if (!activeTurn || turnId !== activeTurn.id) return false;
    activeTurn = null;
    mutate(s => { s.isGenerating = false });
    return true;
}

const inFlightAiTurns = new Map<string, AbortController>();

async function runAiTurn(args: {
    chatId: string;
    turnId: string;
    systemPrompt: string;
    userContent: string;
    llmConfig: LLMConfig;
    transcript: ModelMessage[];
    enabledCommands: string[];
    enableChoicePrompts: boolean;
    enableItemIcons: boolean;
}) {
    const controller = new AbortController();
    inFlightAiTurns.set(args.turnId, controller);
    try {
        const { transcript } = await runAiSdkTurn({
            chatId: args.chatId,
            systemPrompt: args.systemPrompt,
            userContent: args.userContent,
            llmConfig: args.llmConfig,
            transcript: args.transcript,
            enabledCommands: args.enabledCommands,
            enableChoicePrompts: args.enableChoicePrompts,
            enableItemIcons: args.enableItemIcons,
            signal: controller.signal,
        });
        await saveAiTranscript(args.chatId, transcript);
        void writeFlagsSnapshot(args.chatId, state.currentChat.gameState.flags);
        if (state.currentChat.id === args.chatId && state.currentChat.agentRehydration !== null) {
            mutate(s => { s.currentChat.agentRehydration = null });
        }
    } catch (err) {
        if (controller.signal.aborted) {
            log.server.info(`AI SDK turn aborted for chat ${args.chatId}`);
            return;
        }
        throw new Error(`AI SDK turn failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
        inFlightAiTurns.delete(args.turnId);
    }
}

export async function dispatchPromptToAgent(args: {
    chatId: string;
    userMessageId: string;
    userContent: string;
}) {
    const llmConfig = state.assets.llmConfigs[state.userPreferences.activeLLMConfigId!];
    if (!llmConfig) throw new Error('No model selected — choose one in Preferences first.');

    const turnId = beginTurn(args.chatId);
    try {
        await runDispatch(args, turnId, llmConfig);
    } finally {
        endTurn(turnId);
    }
}

async function runDispatch(
    args: { chatId: string; userMessageId: string; userContent: string },
    turnId: string,
    llmConfig: LLMConfig,
) {
    emit('turn.start', {
        chatId: args.chatId,
        userMessageId: args.userMessageId,
        userContent: args.userContent,
    });

    const turnResult = runTurn(Object.values(state.currentChat.messages));
    mutate(s => { s.currentChat.gameState = turnResult.ctx });
    setCurrentTurnResult(turnResult);

    let expandedSystemPrompt = '';
    let macroFeatures: Record<string, unknown> = {};
    try {
        const override = state.assets.chats[args.chatId]?.systemPrompt?.trim();
        const result = parseMacros(override || getDefaultSystemPrompt());
        expandedSystemPrompt = result.parsed;
        macroFeatures = result.features;
    } finally {
        setCurrentTurnResult(null);
    }

    const enableChoicePrompts = isExtensionActive('core.choicePrompts');
    const enableDiceRolls = isExtensionActive('core.diceRolls');

    // A template that never names the macro still gets what extensions
    // contributed, so switching one on works whatever prompt is in use.
    if (!macroFeatures['EXTENSION_PROMPT_SECTIONS']) {
        const sections = promptSections();
        if (sections.length > 0) expandedSystemPrompt += `\n\n${sections.join('\n\n')}`;
    }

    const enableSceneImages = sceneImagesEnabled();
    const enableItemIcons = itemIconsEnabled();

    // Decided once, here, and handed to whichever loop runs. Both used to
    // re-derive it from the same booleans, which is two copies of one rule.
    const enabledCommands = enabledCommandNames({
        sceneImages: enableSceneImages,
        diceRolls: enableDiceRolls,
        webview: isExtensionActive('core.webview'),
    });

    const currentLoop: 'claude' | 'ai-sdk' =
        llmConfig.provider === 'anthropic' ? 'claude'
            : (llmConfig.provider === 'openai' || llmConfig.provider === 'custom' || llmConfig.provider === 'deepseek') ? 'ai-sdk'
                : (() => { throw new Error(`Provider "${llmConfig.provider}" isn't supported yet — use an Anthropic model or an OpenAI-v1-compatible (openai/custom) endpoint.`); })();

    if (currentLoop === 'claude') {
        const claudeStatus = await verifyDependency('claudeCli').catch(() => 'missing' as const);
        if (claudeStatus !== 'satisfied') {
            throw new ActionableError(
                claudeStatus === 'unauthenticated'
                    ? 'No Claude account is connected, so this model can\'t run.'
                    : `${DEPENDENCIES.claudeCli.label} isn't ready — Anthropic models run through it.`,
                { label: 'Fix this', kind: 'openLlmConfig' },
            );
        }
    }

    const chatRow = await db.selectFrom('chats')
        .select(['agent_session_id', 'last_agent_loop', 'last_agent_flags_snapshot'])
        .where('id', '=', args.chatId)
        .executeTakeFirst();

    const providerSwitched = (chatRow?.last_agent_loop ?? null) !== null
        && chatRow!.last_agent_loop !== currentLoop;

    const resumeSessionId = currentLoop === 'claude' && !providerSwitched
        ? (chatRow?.agent_session_id ?? null)
        : null;
    const transcript: ModelMessage[] = currentLoop === 'ai-sdk' && !providerSwitched
        ? await loadAiTranscript(args.chatId)
        : [];
    const needsPreamble = currentLoop === 'claude' ? resumeSessionId === null : transcript.length === 0;

    const flagsSnapshot = chatRow?.last_agent_flags_snapshot
        ? JSON.parse(chatRow.last_agent_flags_snapshot) as Record<string, unknown>
        : null;
    const flagsDelta = buildFlagsDelta(flagsSnapshot, state.currentChat.gameState.flags);

    const directorNote = state.currentChat.pendingSystemNotice.trim();
    if (directorNote) mutate(s => { s.currentChat.pendingSystemNotice = '' });

    const sections: SystemNoticeSection[] = [];
    if (flagsDelta) {
        sections.push({
            heading: 'State changes occurred outside the agent loop since the previous turn. Treat these as ground truth:',
            body: flagsDelta,
        });
    }
    if (directorNote) {
        sections.push({
            heading: 'Out-of-character note from the controller — not user dialogue. Do not narrate, acknowledge, or repeat any of this content. Adjust behavior silently:',
            body: directorNote,
        });
    }
    // Built on demand rather than once: a resume that turns out to name a
    // transcript the CLI no longer has must be retried with the whole history
    // in the prompt, and that is the same content with the preamble put back.
    const buildUserContent = (withPreamble: boolean) => {
        const base = withPreamble
            ? wrapWithHistoryPreamble(
                Object.values(state.currentChat.messages),
                args.userMessageId,
                args.userContent,
            )
            : args.userContent;
        return sections.length > 0 ? wrapWithSystemNotice(sections, base) : base;
    };

    const userContent = buildUserContent(needsPreamble);

    if (state.userPreferences.debug) {
        const messages = currentLoop === 'ai-sdk'
            ? [...transcript.map(normalizeModelMessage), { role: 'user', content: userContent }]
            : [{ role: 'user', content: userContent }];
        mutate(s => { s.currentChat.lastPrompt = {
            capturedAt: Date.now(),
            provider: llmConfig.provider,
            model: llmConfig.model,
            loop: currentLoop,
            systemPrompt: expandedSystemPrompt,
            messages,
            rehydratedFromLog: needsPreamble,
            resumedSessionId: resumeSessionId,
        } });
    }

    if (currentLoop === 'claude') {
        const fault = await agentFault;
        if (fault) throw new Error(fault);

        type AgentResult =
            | { ok: true; sessionId: string | null; aborted?: boolean }
            | { ok: false; sessionId: string | null; error: string; errorName?: string };

        const callAgent = async (resume: string | null, content: string): Promise<AgentResult> => {
            let response: Response;
            try {
                response = await fetch(`${AGENT_URL}/prompt`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        chatId: args.chatId,
                        turnId,
                        userMessageId: args.userMessageId,
                        userContent: content,
                        systemPrompt: expandedSystemPrompt,
                        resumeSessionId: resume,
                        model: llmConfig.model || 'claude-sonnet-4-6',
                        enabledCommands,
                        enableChoicePrompts,
                        enableItemIcons,
                        claudeCliPath: await dependencyPath('claudeCli'),
                    }),
                });
            } catch (err) {
                throw new Error(`Agent unreachable: ${err instanceof Error ? err.message : String(err)}`);
            }

            if (!response.ok) {
                const errText = await response.text().catch(() => '');
                throw new Error(`Agent transport error ${response.status}: ${errText.slice(0, 200)}`);
            }

            return await response.json().catch(() => ({ ok: false, sessionId: null, error: 'invalid agent response body' })) as AgentResult;
        };

        let result = await callAgent(resumeSessionId, userContent);

        // The session id is a name for a file the CLI owns and prunes, so it
        // can go missing while our copy of the id does not. The transcript is
        // only ever a shortcut - the chat itself is the record - so rebuild the
        // history and take the turn rather than dropping it. The same thing
        // `loadAiTranscript` does when its blob will not parse.
        if (!result.ok && result.errorName === 'SessionNotFound' && resumeSessionId !== null) {
            log.server.warn(
                `Agent session ${resumeSessionId.slice(0, 8)}… is gone for chat ${args.chatId}; `
                + 'invalidating and retrying this turn with the full history.',
            );
            await invalidateAgentSession(args.chatId);
            result = await callAgent(null, buildUserContent(true));
        }

        if (!result.ok) {
            throw new Error(`Agent reported failure${result.errorName ? ` (${result.errorName})` : ''}: ${result.error}`);
        }
        log.server.info(`Agent turn complete for chat ${args.chatId}: ${JSON.stringify(result).slice(0, 200)}`);
    } else {
        await runAiTurn({
            chatId: args.chatId,
            turnId,
            systemPrompt: expandedSystemPrompt,
            userContent,
            llmConfig,
            transcript,
            enabledCommands,
            enableChoicePrompts,
            enableItemIcons,
        });
        log.server.info(`AI SDK turn complete for chat ${args.chatId}`);
        // The Claude loop announces its own end over RPC; this one has no
        // announcement channel, so the hook fires where the turn actually ends.
        endTurn(turnId);
        emit('turn.end', { chatId: args.chatId });
    }

    await db.updateTable('chats').set({ last_agent_loop: currentLoop }).where('id', '=', args.chatId).execute();
}

/**
 * Cancels the turn the UI is showing, and only that one. Returns once it has
 * actually stopped: the caller reports the app idle on the strength of this,
 * and a turn that is still unwinding has teardown left that would otherwise
 * land on its successor.
 */
export async function cancelAgentTurn() {
    const turn = activeTurn;
    if (!turn) return;

    const ctrl = inFlightAiTurns.get(turn.id);
    if (ctrl) {
        ctrl.abort();
        return;
    }

    try {
        const response = await fetch(`${AGENT_URL}/cancel`, {
            method: 'POST',
            signal: AbortSignal.timeout(CANCEL_TIMEOUT_MS),
        });
        if (!response.ok) {
            log.server.warn(`Agent cancel returned ${response.status}`);
        }
    } catch (err) {
        // Waiting on the agent is what keeps a dead turn from clearing its
        // successor's flag, but it must not be able to stand on the button
        // forever: an agent that will not answer gives up its claim instead.
        log.server.error(`Agent cancel failed: ${err instanceof Error ? err.message : String(err)}`);
        endTurn(turn.id);
    }
}

/**
 * Arms rehydration: the next prompt injects the full history as a preamble. If
 * the chat is the loaded one and has messages, flags it so the next send warns
 * and confirms the cost.
 */
export async function invalidateAgentSession(chatId: string) {
    await db.updateTable('chats')
        .set({ agent_session_id: null, ai_transcript: null })
        .where('id', '=', chatId)
        .execute();
    if (state.currentChat.id === chatId) {
        const msgs = Object.values(state.currentChat.messages);
        if (msgs.length > 0) {
            const chars = msgs.reduce((sum, m) => sum + m.content.length, 0);
            mutate(s => { s.currentChat.agentRehydration = {
                messageCount: msgs.length,
                estimatedTokens: Math.ceil(chars / 4),
            } });
        }
    }
    log.server.info(`Invalidated agent session for chat ${chatId}`);
}

function findForkAnchorIn(
    messages: Record<string, import('@shared/types').ChatMessage>,
    keepUntilMessageId: string,
    currentSessionId: string
): string | null {
    const sorted = Object.values(messages)
        .sort((a, b) => (a.createdAt - b.createdAt) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const cutoffIdx = sorted.findIndex(m => m.id === keepUntilMessageId);
    if (cutoffIdx === -1) return null;
    let staleSkipped = 0;
    for (let i = cutoffIdx; i >= 0; i--) {
        const meta = sorted[i]?.metadata;
        const closer = meta?.sdkTurnCloserUuid as string | undefined;
        const sessionId = meta?.sdkTurnCloserSessionId as string | undefined;
        if (!closer) continue;
        if (sessionId !== currentSessionId) {
            staleSkipped++;
            continue;
        }
        if (staleSkipped > 0) {
            log.server.info(`findForkAnchor skipped ${staleSkipped} stale closer(s) from prior sessions before matching session ${currentSessionId.slice(0, 8)}…`);
        }
        return closer;
    }
    if (staleSkipped > 0) {
        log.server.info(`findForkAnchor found ${staleSkipped} stale closer(s) but none matched session ${currentSessionId.slice(0, 8)}…; returning null`);
    }
    return null;
}

/**
 * Fork the SDK session at a clean turn boundary at or before
 * `keepUntilMessageId`, persisting the new id to `chat.agent_session_id`.
 *
 * Any failure INVALIDATES the session so the next prompt rehydrates from the
 * displayed chat - a diverged transcript makes characters ignore events the
 * user can see. No source session at all is a no-op.
 */
export async function forkAgentSession(args: {
    chatId: string;
    keepUntilMessageId: string;
}): Promise<string | null> {
    const sessionRow = await db.selectFrom('chats')
        .select('agent_session_id')
        .where('id', '=', args.chatId)
        .executeTakeFirst();
    const oldSessionId = sessionRow?.agent_session_id;
    if (!oldSessionId) {
        await db.updateTable('chats').set({ ai_transcript: null }).where('id', '=', args.chatId).execute();
        log.server.info(`No agent session to fork for chat ${args.chatId}; cleared ai_transcript; first prompt will rehydrate`);
        return null;
    }

    const anchor = findForkAnchorIn(state.currentChat.messages, args.keepUntilMessageId, oldSessionId);
    if (!anchor) {
        log.server.warn(`No fork anchor in session ${oldSessionId.slice(0, 8)}… at or before ${args.keepUntilMessageId} for chat ${args.chatId}; invalidating session, next prompt will rehydrate`);
        await invalidateAgentSession(args.chatId);
        return null;
    }

    const response = await fetch(`${AGENT_URL}/fork`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: oldSessionId, upToMessageId: anchor }),
    });
    if (!response.ok) {
        const errText = await response.text();
        log.server.error(`Fork failed: ${errText}; invalidating session for chat ${args.chatId}, next prompt will rehydrate`);
        await invalidateAgentSession(args.chatId);
        return null;
    }
    const { newSessionId } = await response.json() as { newSessionId: string };
    await db.updateTable('chats')
        .set({ agent_session_id: newSessionId, ai_transcript: null })
        .where('id', '=', args.chatId)
        .execute();
    log.server.info(`Forked agent session for chat ${args.chatId}: ${oldSessionId} -> ${newSessionId} @ ${anchor.slice(0, 8)}…`);
    return newSessionId;
}

/**
 * `untilMessage` resolves its anchor against `sourceMessages`, which must still
 * hold the pre-clone ids. Null on no session, no anchor, or a failed fork - the
 * derived chat then starts fresh.
 */
export async function forkAgentSessionForChat(
    args:
        | { sourceChatId: string; targetChatId: string; mode: 'fullCopy' }
        | { sourceChatId: string; targetChatId: string; mode: 'untilMessage';
            sourceMessages: Record<string, import('@shared/types').ChatMessage>;
            keepUntilMessageId: string }
): Promise<string | null> {
    const sourceRow = await db.selectFrom('chats')
        .select('agent_session_id')
        .where('id', '=', args.sourceChatId)
        .executeTakeFirst();
    const sourceSessionId = sourceRow?.agent_session_id;
    if (!sourceSessionId) {
        log.server.info(`Source chat ${args.sourceChatId} has no agent session; ${args.targetChatId} starts fresh`);
        return null;
    }

    let anchor: string | undefined = undefined;
    if (args.mode === 'untilMessage') {
        const found = findForkAnchorIn(args.sourceMessages, args.keepUntilMessageId, sourceSessionId);
        if (!found) {
            log.server.warn(`Source chat ${args.sourceChatId} has no anchor in session ${sourceSessionId.slice(0, 8)}… at ${args.keepUntilMessageId}; ${args.targetChatId} starts fresh (will rehydrate on first prompt)`);
            return null;
        }
        anchor = found;
    }

    const response = await fetch(`${AGENT_URL}/fork`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            sessionId: sourceSessionId,
            ...(anchor ? { upToMessageId: anchor } : {}),
        }),
    });
    if (!response.ok) {
        const errText = await response.text();
        log.server.error(`Fork failed for ${args.sourceChatId} -> ${args.targetChatId}: ${errText}`);
        return null;
    }
    const { newSessionId } = await response.json() as { newSessionId: string };
    await db.updateTable('chats')
        .set({ agent_session_id: newSessionId, ai_transcript: null })
        .where('id', '=', args.targetChatId)
        .execute();
    log.server.info(`Forked session ${sourceSessionId} -> ${newSessionId} for ${args.sourceChatId} -> ${args.targetChatId}${anchor ? ` @ ${anchor.slice(0, 8)}…` : ' (full copy)'}`);
    return newSessionId;
}
