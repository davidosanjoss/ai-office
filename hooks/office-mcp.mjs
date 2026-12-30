#!/usr/bin/env node
// MCP do AI Office (stdio, JSON-RPC por linha, sem dependências): dá a qualquer agente do
// escritório (Claude Code, Codex, Antigravity) as ferramentas para abrir um subagente de outro
// provedor. Cada chamada vai para o servidor do escritório (AI_OFFICE_URL), que sabe quem pediu
// por AI_OFFICE_AGENT_ID. Fora do escritório (sem essas variáveis), não oferece ferramenta nenhuma.
// As descrições são curtas de propósito: elas entram no contexto de toda sessão.

import readline from 'node:readline';

const url = process.env.AI_OFFICE_URL;
const agentId = process.env.AI_OFFICE_AGENT_ID;
const agentRole = process.env.AI_OFFICE_AGENT_ROLE;

const TOOLS = [
  {
    name: 'cotas',
    description: 'Consulta cota 5h/semanal dos provedores e recomenda por profissão.',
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
    description: 'Abre subagente (auto/claude/codex/antigravity). Com auto+profissao usa cota 5h/7d e perfil Asgard.',
    inputSchema: {
      type: 'object',
      properties: {
        provedor: { type: 'string', enum: ['auto', 'claude', 'codex', 'antigravity'] },
        tarefa: { type: 'string' },
        profissao: { type: 'string', description: 'backend/sindri, frontend/freya, debugger/huginn, reviewer/tyr, security/heimdall, qa/skadi, architect/mimir, marketing/bragi' },
        excluir_provedor: { type: 'string', enum: ['claude', 'codex', 'antigravity'] },
        projeto: { type: 'string' },
        worktree: { type: 'boolean' },
        escopo: {
          type: 'object',
          properties: {
            permitir: { type: 'array', items: { type: 'string' } },
            proibir: { type: 'array', items: { type: 'string' } },
            criterio: { type: 'string' },
          },
        },
      },
      required: ['provedor', 'tarefa'],
    },
  },
  {
    name: 'aguardar',
    description: 'Espera subagente(s) terminar. Sem id/ids, lista os seus.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        ids: { type: 'array', items: { type: 'string' } },
        qualquer: { type: 'boolean', description: 'Com ids: acorda no primeiro que terminar (padrão sim)' },
        segundos: { type: 'number', description: 'Espera (padrão 50, máx 240)' },
      },
    },
  },
  {
    name: 'enviar',
    description: 'Manda correção/próximo passo a um subagente; resposta via aguardar.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, mensagem: { type: 'string' } },
      required: ['id', 'mensagem'],
    },
  },
];

/** Ferramentas extras exclusivas do Agente Mestre (Odin): verificação de escopo e ciclo de vida dos workers. */
const MASTER_TOOLS = [
  {
    name: 'verificar_escopo',
    description: 'Confere diff, arquivos alterados, violações de escopo e conflitos do worker (0 tokens).',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
  },
  {
    name: 'encerrar_worker',
    description: 'Encerra um worker só se o usuário pedir ou faltar vaga; prefira manter aberto e reutilizar via enviar.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
  },
  {
    name: 'transferir_worker',
    description: 'Move um worker para outro provedor (ex.: rate limit) mantendo o mesmo worktree/branch e dossiê.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        provedor: { type: 'string', enum: ['auto', 'claude', 'codex', 'antigravity'] },
        tarefa: { type: 'string', description: 'Instrução opcional de continuação' },
      },
      required: ['id'],
    },
  },
  {
    name: 'integrar_worker',
    description: 'Traz branch do worker para a sala (merge) ou abre PR. Só chame após aprovação do usuário.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        acao: { type: 'string', enum: ['merge', 'pr'] },
        titulo: { type: 'string' },
        corpo: { type: 'string' },
      },
      required: ['id', 'acao'],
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
      return reply(id, { tools: url && agentId ? (agentRole === 'master' ? [...TOOLS, ...MASTER_TOOLS] : TOOLS) : [] });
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
