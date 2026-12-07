import { query, forkSession, type SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { buildGameStateMcpServer, allTools } from './mcp';
import { rpcAnnounce, rpcRecordSdkUuid, rpcAnnounceTurnClosed } from './rpc';
import {
    setActiveChat,
    setCurrentSdkAssistantUuid,
    consumeEndTurnRequest,
    setLastTrailingWrapperUuid,
    consumeTurnState,
} from './bridge-state';

export type PromptArgs = {
    chatId: string;
    userMessageId: string;
    userContent: string;
    systemPrompt: string;
    resumeSessionId: string | null;
    model: string;
    enableChoicePrompts?: boolean;
    enableSceneImages?: boolean;
    enableItemIcons?: boolean;
    enableDiceRolls?: boolean;
    claudeCliPath?: string | null;
    turnId: string;
};

type ActiveTurn = { id: string; abort: AbortController; settled: Promise<void> };

let activeTurn: ActiveTurn | null = null;

/**
 * Resolves once the turn has actually finished unwinding, not merely once the
 * abort has been signalled. The caller flips the UI back to idle on the
 * strength of this returning, and the turn's own teardown still has a state
 * flush and two RPCs to get through - returning early is what let a dead turn
 * clear the flag out from under its successor.
 */
export async function cancelCurrentTurn(): Promise<void> {
    const turn = activeTurn;
    if (!turn) return;
    turn.abort.abort();
    await turn.settled.catch(() => {});
}

export type RunAgentPromptResult =
    | { ok: true; sessionId: string | null; aborted?: boolean }
    | { ok: false; sessionId: string | null; error: string; errorName?: string };

function isMissingSession(message: string): boolean {
    return /No conversation found with session ID|Session .* not found/i.test(message);
}

export async function runAgentPrompt(args: PromptArgs): Promise<RunAgentPromptResult> {
    if (activeTurn) {
        return {
            ok: false,
            sessionId: null,
            error: `a turn is already running (${activeTurn.id})`,
            errorName: 'TurnAlreadyRunning',
        };
    }

    let settled: () => void = () => {};
    const abort = new AbortController();
    const turn: ActiveTurn = { id: args.turnId, abort, settled: new Promise<void>(r => { settled = r }) };
    activeTurn = turn;

    setActiveChat(args.chatId);
    setCurrentSdkAssistantUuid(undefined);
    consumeEndTurnRequest();
    consumeTurnState();

    const enableSceneImages = args.enableSceneImages ?? false;
    const enableDiceRolls = args.enableDiceRolls ?? false;
    const mcpServer = buildGameStateMcpServer(args.enableChoicePrompts ?? false, enableSceneImages, args.enableItemIcons ?? false, enableDiceRolls);

    let capturedSessionId: string | null = args.resumeSessionId;
    let caughtError: { name?: string; message: string } | null = null;

    const q = query({
        prompt: args.userContent,
        options: {
            abortController: abort,
            mcpServers: { game_state: mcpServer },
            allowedTools: allTools(enableSceneImages, enableDiceRolls),
            tools: [],
            systemPrompt: args.systemPrompt,
            model: args.model,
            permissionMode: 'bypassPermissions',
            ...(args.resumeSessionId ? { resume: args.resumeSessionId } : {}),
            settingSources: [],
            // The flag-settings layer, which the CLI honours even with
            // `settingSources: []` - unlike the user's settings.json, which
            // that same option shuts out. Set here rather than only in the
            // environment because the env var in `spawnAgentProcess` reaches
            // an agent the server itself spawned and nothing else; this
            // travels with the call, whatever started the process.
            settings: { autoMemoryEnabled: false },
            persistSession: true,
            ...((args.claudeCliPath || process.env.CLAUDE_CLI_PATH)
                ? { pathToClaudeCodeExecutable: args.claudeCliPath || process.env.CLAUDE_CLI_PATH }
                : {}),
        },
    });

    try {
        // `end_turn` has to be binding, not advisory. The model gets "Turn
        // ended." back as an ordinary tool result and will happily call more
        // tools and narrate another beat; the SDK only stops when the model
        // stops, so reading on produces a second turn the user never asked
        // for. We stop reading instead - the same thing the AI SDK loop does
        // with `stopWhen: [hasToolCall('end_turn')]`.
        //
        // Not immediately, though: end_turn's own tool_result wrapper carries
        // the fork anchor `flushTurnState` needs, and it arrives one message
        // later. So we wait for exactly that, then stop.
        let endTurnPending = false;
        for await (const msg of q) {
            const wasToolResultWrapper = await handleSdkMessage(msg, args, (sessionId) => {
                capturedSessionId = sessionId;
            });
            if (consumeEndTurnRequest()) endTurnPending = true;
            if (endTurnPending && wasToolResultWrapper) break;
        }
    } catch (err) {
        const isAbort = abort.signal.aborted;
        if (!isAbort) {
            const e = err as { name?: string; message?: string };
            const message = e?.message ?? String(err);
            caughtError = {
                // The transcript this session id names lives on disk under the
                // CLI's control, not ours, so it can be gone while the id we
                // stored is not. Name that case so the caller can rebuild the
                // history instead of losing the turn.
                name: isMissingSession(message) ? 'SessionNotFound' : e?.name,
                message,
            };
            console.error('Agent runAgentPrompt error:', caughtError.name, caughtError.message);
        }
    } finally {
        try {
            await flushTurnState(args.chatId, args.userMessageId, capturedSessionId);
        } catch (flushErr) {
            console.error('flushTurnState failed:', flushErr);
        }
        if (activeTurn === turn) {
            activeTurn = null;
            setActiveChat(null);
            setCurrentSdkAssistantUuid(undefined);
        }
        try {
            await rpcAnnounce(args.chatId, 'turn_ended', undefined, args.turnId);
        } catch (annErr) {
            console.error('turn_ended announce failed:', annErr);
        }
        settled();
    }

    if (caughtError) {
        return {
            ok: false,
            sessionId: capturedSessionId,
            error: caughtError.message,
            errorName: caughtError.name,
        };
    }
    return {
        ok: true,
        sessionId: capturedSessionId,
        ...(abort.signal.aborted ? { aborted: true } : {}),
    };
}

async function flushTurnState(chatId: string, userMessageId: string, fallbackSessionId: string | null) {
    const { producedMessageIds, trailingWrapperUuid, trailingWrapperSessionId } = consumeTurnState();
    if (!trailingWrapperUuid) return;
    const sessionId = trailingWrapperSessionId ?? fallbackSessionId;
    if (!sessionId) return;
    const messageIds = [userMessageId, ...producedMessageIds];
    await rpcAnnounceTurnClosed(chatId, messageIds, trailingWrapperUuid, sessionId);
}

/** True when this message was a tool_result wrapper - see the loop above. */
async function handleSdkMessage(
    msg: SDKMessage,
    args: PromptArgs,
    onSessionCaptured: (sessionId: string) => void
): Promise<boolean> {
    switch (msg.type) {
        case 'system': {
            if ('subtype' in msg && (msg as { subtype?: string }).subtype === 'init') {
                const sid = (msg as { session_id?: string }).session_id;
                if (sid) {
                    onSessionCaptured(sid);
                    await rpcAnnounce(args.chatId, 'session_captured', sid, args.turnId);
                }
            }
            return false;
        }
        case 'assistant': {
            setCurrentSdkAssistantUuid(msg.uuid as unknown as string);
            return false;
        }
        case 'user': {
            const parentToolUseId = (msg as unknown as { parent_tool_use_id: string | null }).parent_tool_use_id;
            const isSynthetic = (msg as unknown as { isSynthetic?: boolean }).isSynthetic === true;
            if (parentToolUseId !== null) return false;

            const content = (msg.message as unknown as { content: unknown }).content;
            const isToolResultWrapper = Array.isArray(content) && content.some((b) =>
                typeof b === 'object' && b !== null && (b as { type?: string }).type === 'tool_result'
            );

            const uuid = msg.uuid as unknown as string | undefined;

            if (isToolResultWrapper) {
                if (uuid) {
                    const sid = (msg as unknown as { session_id?: string }).session_id;
                    setLastTrailingWrapperUuid(uuid, sid);
                }
                return true;
            }

            if (isSynthetic) return false;

            if (uuid) {
                await rpcRecordSdkUuid(args.chatId, args.userMessageId, uuid);
            }
            return false;
        }
        case 'result': {
            return false;
        }
        default:
            return false;
    }
}

export async function forkAndReturnNewSessionId(args: {
    sessionId: string;
    upToMessageId?: string;
}): Promise<{ newSessionId: string }> {
    const { sessionId } = await forkSession(args.sessionId, {
        ...(args.upToMessageId ? { upToMessageId: args.upToMessageId } : {}),
    });
    return { newSessionId: sessionId };
}

export type ScenarioPromptArgs = {
    chatId: string;
    userMessage: string;
    systemPrompt: string;
    model: string;
    history: Array<{ role: string; content: string }>;
    claudeCliPath?: string | null;
};

export type ScenarioPromptResult =
    | { ok: true; reply: string }
    | { ok: false; error: string };

/**
 * No session resume or fork anchors - the collaborator writes directly to
 * actors and notes rather than emitting blocks, so there is no transcript to
 * keep in sync. History is replayed as plain text each turn.
 */
export async function runScenarioPrompt(args: ScenarioPromptArgs): Promise<ScenarioPromptResult> {
    const { buildScenarioMcpServer, scenarioAllowedTools } = await import('./scenario-mcp');

    const replayed = args.history
        .map(m => `${m.role === 'user' ? 'User' : 'You'}: ${m.content}`)
        .join('\n');
    const prompt = replayed
        ? `<conversation_so_far>\n${replayed}\n</conversation_so_far>\n\n<user>\n${args.userMessage}\n</user>`
        : args.userMessage;

    try {
        const q = query({
            prompt,
            options: {
                mcpServers: { scenario: buildScenarioMcpServer(args.chatId) },
                allowedTools: [...scenarioAllowedTools(), 'WebFetch'],
                tools: [],
                systemPrompt: args.systemPrompt,
                model: args.model,
                permissionMode: 'bypassPermissions',
                settingSources: [],
                settings: { autoMemoryEnabled: false },
                persistSession: false,
                ...((args.claudeCliPath || process.env.CLAUDE_CLI_PATH)
                    ? { pathToClaudeCodeExecutable: args.claudeCliPath || process.env.CLAUDE_CLI_PATH }
                    : {}),
            },
        });

        let reply = '';
        for await (const msg of q) {
            if (msg.type === 'assistant') {
                for (const block of msg.message.content) {
                    if (block.type === 'text') reply += block.text;
                }
            }
        }
        return { ok: true, reply: reply.trim() };
    } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
}
