import type { Agent } from '../shared/types.ts';
import { digestOf, tailLines, transcriptOf } from './context.ts';
import { memoryTool } from './obsidian.ts';
import { memoryScope } from './projects.ts';

// Só resultados explícitos de ferramentas. Uma mensagem do agente não prova que o teste rodou.
export function lastTest(lines: string[]) {
  const commands = new Map<string, string>();
  let result: { command: string; passed: boolean } | undefined;
  for (const line of lines) {
    if (!line.includes('tool_use') && !line.includes('tool_result') && !line.includes('function_call')) continue;
    try {
      const row = JSON.parse(line);
      const items = row.type === 'response_item' ? [row.payload] : row.message?.content;
      if (!Array.isArray(items)) continue;
      for (const item of items) {
        if (item.type === 'tool_use' || item.type === 'function_call') {
          const input = item.input ?? JSON.parse(item.arguments ?? '{}');
          const command = input.command ?? input.cmd;
          if (typeof command === 'string' && /^(?:(?:npm|pnpm|yarn|bun) (?:run )?test|go test|pytest|cargo test|(?:npx )?vitest|(?:npx )?jest|python(?:3)? -m pytest)(?: |$)/.test(command)) {
            commands.set(item.id ?? item.call_id, command.slice(0, 240));
          }
        } else if (item.type === 'tool_result' || item.type === 'function_call_output') {
          const command = commands.get(item.tool_use_id ?? item.call_id);
          if (!command) continue;
          const code = typeof item.output === 'string' && /^.*?Process exited with code (\d+)/m.exec(item.output);
          if (code) result = { command, passed: code[1] === '0' };
          else if (typeof item.is_error === 'boolean') result = { command, passed: !item.is_error };
        }
      }
    } catch {
      continue;
    }
  }
  return result;
}

export function mobileReview(agent: Agent) {
  const file = transcriptOf(agent);
  const lines = file ? tailLines(file, 1024 * 1024) : [];
  return {
    prompt: digestOf(agent, lines).prompts.at(-1)?.slice(0, 700),
    test: lastTest(lines),
    tasks: agent.todos?.filter(t => t.status !== 'completed').slice(0, 12).map(t => t.content),
  };
}

export async function mobileMemory(dir: string) {
  const response = await memoryTool('memory_recent', { ...memoryScope(dir), limit: 12 }) as {
    hits?: { path: string; title: string; snippet: string }[];
  };
  return (response?.hits ?? []).filter(p => typeof p.path === 'string' && !p.path.startsWith('_')).slice(0, 6).map(p => ({
    title: String(p.title ?? p.path).slice(0, 140),
    text: String(p.snippet ?? '').slice(0, 500),
    session: /^sessions\/([a-f0-9-]{36})\.md$/i.exec(p.path)?.[1],
  }));
}
