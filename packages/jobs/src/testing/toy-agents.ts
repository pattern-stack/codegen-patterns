import type { AgentRunnable } from '../define/calls.ts';
import type { DeciderAnswer, DeciderRunnable } from '../define/decide.ts';

/** What a scripted agent counts: the model and tool calls that really ran (a replayed one doesn't). */
export interface AgentCounts {
  model: number;
  tool: number;
}

/** A scripted agent's output: its last answer, and each tool's result or denial, in order. */
export interface ScriptedOutput {
  answer: string;
  tools: string[];
}

/**
 * An agent with a fixed script, for the J-3 proofs: `models` model calls, and after the turns named in `tools` a
 * tool call each. It counts the calls that really run (`counts`), so a test can prove a replay repeated none.
 * `onModel` runs inside each real model call before it is counted, with its number (a test kills the worker
 * there); a call that throws or hangs there never completes, and is not counted. A tool's
 * denial reaches it as `ToolDeniedError`, which it records and carries on from, as an agent reads a tool's error.
 */
export function scriptedAgent(options: {
  name?: string;
  models: number;
  tools?: Readonly<Record<number, { name: string; args: Record<string, unknown>; repeatSafe?: boolean }>>;
  counts: AgentCounts;
  onModel?: (n: number, signal: AbortSignal) => void | Promise<void>;
  provider?: string;
}): AgentRunnable<ScriptedOutput> {
  return {
    name: options.name ?? 'scripted',
    async run(input, seams) {
      let answer = '';
      const tools: string[] = [];
      for (let turn = 1; turn <= options.models; turn++) {
        answer = await seams.model(
          { input, turn, transcript: tools },
          async () => {
            await options.onModel?.(options.counts.model + 1, seams.signal);
            options.counts.model++;
            return { response: `answer ${turn}`, spend: { costUsd: 0.01, inputTokens: 100 } };
          },
          options.provider ? { provider: options.provider } : undefined,
        );
        const tool = options.tools?.[turn];
        if (!tool) continue;
        try {
          tools.push(
            await seams.tool(
              tool.name,
              tool.args,
              async () => {
                options.counts.tool++;
                return `${tool.name} ok`;
              },
              tool.repeatSafe ? { repeatSafe: true } : undefined,
            ),
          );
        } catch (err) {
          if ((err as Error).name !== 'ToolDeniedError') throw err;
          tools.push((err as Error).message);
        }
      }
      return { output: { answer, tools } };
    },
  };
}

/** A decider that answers from a fixed answer, counting its asks. */
export function fixedDecider<K extends string>(
  answer: DeciderAnswer<K>,
  counts: { asks: number },
  name = 'fixed',
): DeciderRunnable<K> {
  return {
    name,
    answers: 'fn',
    async ask() {
      counts.asks++;
      return answer;
    },
  };
}
