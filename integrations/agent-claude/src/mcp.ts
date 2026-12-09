import { tool, createSdkMcpServer, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { COMMANDS, commandSchema, type CommandName } from '@shared/game-state/commands';
import { QUERIES } from '@shared/game-state/queries';
import { rpcExec, rpcQuery } from './rpc';
import { getActiveChatId, getCurrentSdkAssistantUuid, requestEndTurn, recordProducedMessageId } from './bridge-state';

/**
 * One server per prompt, but the handlers read the active chat at call time
 * rather than closing over it, so they are only correct while a single turn
 * owns the bridge - which `runAgentPrompt` enforces by refusing to start a
 * second one.
 */
export function buildGameStateMcpServer(enabledCommands: string[], enableChoicePrompts: boolean, enableItemIcons = false) {
    const writeTools = commandEntries(enabledCommands).map(([key, spec]) => {
        const shape = unwrapToShape(commandSchema(key as CommandName, { itemIcons: enableItemIcons }));
        return tool(
            spec.name,
            spec.description,
            shape,
            async (args) => {
                const chatId = getActiveChatId();
                if (!chatId) {
                    return {
                        content: [{ type: 'text', text: 'Error: no active chat — agent state is broken.' }],
                        isError: true,
                    };
                }
                const sdkUuid = getCurrentSdkAssistantUuid();
                const result = await rpcExec(chatId, key, args as Record<string, unknown>, sdkUuid);
                if ('error' in result) {
                    return {
                        content: [{ type: 'text', text: `Tool error: ${result.error}` }],
                        isError: true,
                    };
                }
                recordProducedMessageId(result.messageId);
                return {
                    content: [{ type: 'text', text: result.effects }],
                };
            },
            spec.destructive ? { annotations: { destructiveHint: true } } : undefined
        );
    });

    const readTools = Object.entries(QUERIES).map(([key, spec]) => {
        const shape = unwrapToShape(spec.schema);
        return tool(
            spec.name,
            spec.description,
            shape,
            async (args) => {
                const chatId = getActiveChatId();
                if (!chatId) {
                    return {
                        content: [{ type: 'text', text: 'Error: no active chat — agent state is broken.' }],
                        isError: true,
                    };
                }
                const result = await rpcQuery(chatId, key, args as Record<string, unknown>);
                if ('error' in result) {
                    return {
                        content: [{ type: 'text', text: `Query error: ${result.error}` }],
                        isError: true,
                    };
                }
                return {
                    content: [{ type: 'text', text: result.result }],
                };
            },
            { annotations: { readOnlyHint: true } }
        );
    });

    const endTurnBase = 'Call this when the causal chain initiated by the user\'s prompt is fully resolved and you have nothing more to do. After end_turn, the conversation hands control back to the user.';
    const endTurnDescription = enableChoicePrompts
        ? `${endTurnBase} You may optionally pass \`choices\`: an enumerated set of 2+ candidate next actions salient to the focus actor at this branch point. The focus actor's controller may take one — it returns next tick as \`choice("...")\` — or disregard the set and supply any other action via \`unformatted(...)\`. Enumerate only when the branch genuinely narrows to a few distinct, material actions; otherwise leave the next move open.`
        : endTurnBase;
    const endTurnShape: z.ZodRawShape = enableChoicePrompts
        ? { choices: z.array(z.string()).min(2).optional().describe('2+ candidate next actions for the focus actor, each phrased as an action the focus actor takes, present tense.') }
        : {};
    const endTurn = tool(
        'end_turn',
        endTurnDescription,
        endTurnShape,
        async (args) => {
            const choices = enableChoicePrompts ? (args as { choices?: string[] }).choices : undefined;
            if (choices && choices.length > 0) {
                const chatId = getActiveChatId();
                if (chatId) {
                    const sdkUuid = getCurrentSdkAssistantUuid();
                    const result = await rpcExec(chatId, 'choice_prompt', { options: choices }, sdkUuid);
                    if (!('error' in result)) recordProducedMessageId(result.messageId);
                    // On error we still end the turn — the menu just won't persist.
                }
            }
            requestEndTurn();
            return { content: [{ type: 'text', text: 'Turn ended.' }] };
        },
        { annotations: { readOnlyHint: !enableChoicePrompts } }
    );

    return createSdkMcpServer({
        name: 'game_state',
        version: '1.0.0',
        tools: [...writeTools, ...readTools, endTurn],
        alwaysLoad: true,
    });
}

/**
 * Qualified MCP tool names for `allowedTools`. Once the server is registered
 * under "game_state", tools become `mcp__game_state__<tool>`. Listed
 * explicitly rather than wildcarded, to keep deferred-loading semantics.
 */
export function allTools(enabledCommands: string[]): string[] {
    const cmds = commandEntries(enabledCommands).map(([, c]) => `mcp__game_state__${c.name}`);
    const queries = Object.values(QUERIES).map(q => `mcp__game_state__${q.name}`);
    return [...cmds, ...queries, 'mcp__game_state__end_turn'];
}

/**
 * Which commands the agent may call is decided by the server - it is the only
 * side that knows what is switched on - and arrives as a list. Re-deriving the
 * rules here is how the two loops drifted apart before.
 */
function commandEntries(enabledCommands: string[]): [string, (typeof COMMANDS)[keyof typeof COMMANDS]][] {
    const allowed = new Set(enabledCommands);
    return Object.entries(COMMANDS).filter(([key]) => allowed.has(key));
}

function unwrapToShape(schema: z.ZodTypeAny): Record<string, z.ZodTypeAny> {
    if (schema instanceof z.ZodObject) {
        return (schema as z.ZodObject<any>).shape as Record<string, z.ZodTypeAny>;
    }
    return {} as Record<string, z.ZodTypeAny>;
}
