#!/usr/bin/env node
// MCP do AI Office (stdio, JSON-RPC por linha, sem dependências): dá a qualquer agente do
// escritório (Claude Code, Codex, Antigravity) as ferramentas para abrir um subagente de outro
// provedor. Cada chamada vai para o servidor do escritório (AI_OFFICE_URL), que sabe quem pediu
// por AI_OFFICE_AGENT_ID. Fora do escritório (sem essas variáveis), não oferece ferramenta nenhuma.
// As descrições são curtas de propósito: elas entram no contexto de toda sessão.

import readline from 'node:readline';

const url = process.env.AI_OFFICE_URL;
const agentId = process.env.AI_OFFICE_AGENT_ID;

const TOOLS = [
  {
    name: 'cotas',
    description: 'Consulta cota 5h/semanal dos provedores (claude, codex, antigravity) e recomenda por profissão.',
    inputSchema: {
      type: 'object',
      properties: {
        profissao: { type: 'string', description: 'Opcional: backend, frontend, debugger, reviewer, security, qa, architect, marketing' },
        excluir_provedor: { type: 'string', enum: ['claude', 'codex', 'antigravity'] },
      },
    },
  },
  {
    name: 'delegar',
    description:
      'Abre subagente (auto, claude, codex ou antigravity) nesta sala. Com auto + profissao, escolhe pela cota 5h/semanal e aplica papel/skills Asgard. Devolve id; use aguardar.',
    inputSchema: {
      type: 'object',
      properties: {
        provedor: { type: 'string', enum: ['auto', 'claude', 'codex', 'antigravity'] },
        tarefa: { type: 'string' },
        profissao: { type: 'string', description: 'Opcional: backend/sindri, frontend/freya, debugger/huginn, reviewer/tyr, security/heimdall, qa/skadi, architect/mimir, marketing/bragi' },
        excluir_provedor: { type: 'string', enum: ['claude', 'codex', 'antigravity'], description: 'Evita provedor (revisão cross-model)' },
        projeto: { type: 'string', description: 'Projeto da sala (padrão: o seu)' },
        worktree: { type: 'boolean', description: 'Branch própria (padrão segue a profissão ou não)' },
      },
      required: ['provedor', 'tarefa'],
    },
  },
  {
    name: 'aguardar',
    description: 'Espera subagente terminar e devolve a resposta final. Sem id, lista os seus.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        segundos: { type: 'number', description: 'Espera (padrão 50, máx 240)' },
      },
    },
  },
  {
    name: 'enviar',
    description: 'Manda mensagem a um subagente seu (correção ou próximo passo); resposta via aguardar.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, mensagem: { type: 'string' } },
      required: ['id', 'mensagem'],
    },
  },
];

const write = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);
const reply = (id, result) => write({ jsonrpc: '2.0', id, result });
const fail = (id, code, message) => write({ jsonrpc: '2.0', id, error: { code, message } });

async function call(name, args) {
  const res = await fetch(`${url}/api/delegacao`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ agentId, tool: name, args: args ?? {} }),
    // O aguardar espera até 240 s no servidor.
    signal: AbortSignal.timeout(280_000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) return { content: [{ type: 'text', text: data.error ?? `O escritório respondeu ${res.status}` }], isError: true };
  return { content: [{ type: 'text', text: String(data.text ?? '') }] };
}

async function handle(msg) {
  const { id, method, params } = msg;
  if (id === undefined || id === null) return; // notificação (initialized, cancelled…)
  switch (method) {
    case 'initialize':
      return reply(id, {
        protocolVersion: params?.protocolVersion ?? '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'ai-office', version: '1.0.0' },
      });
    case 'ping':
      return reply(id, {});
    case 'tools/list':
      return reply(id, { tools: url && agentId ? TOOLS : [] });
    case 'tools/call': {
      if (!url || !agentId) return reply(id, { content: [{ type: 'text', text: 'Fora do AI Office: não há subagentes.' }], isError: true });
      try {
        return reply(id, await call(params?.name, params?.arguments));
      } catch (err) {
        return reply(id, { content: [{ type: 'text', text: `O escritório não respondeu: ${err?.message ?? err}` }], isError: true });
      }
    }
    default:
      return fail(id, -32601, `Método não suportado: ${method}`);
  }
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return fail(null, -32700, 'JSON inválido');
  }
  handle(msg).catch((err) => fail(msg.id ?? null, -32603, String(err?.message ?? err)));
});
