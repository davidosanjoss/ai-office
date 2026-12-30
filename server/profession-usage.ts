// Mapeia cada sessão (Claude, Codex, Antigravity) à profissão Asgard que a executou,
// guardado em ~/.ai-office/uso/profissoes.json para sobreviver ao encerramento do worker
// e ao reinício do servidor. Assim a aba de Consumo mostra quanto cada deus/profissão gastou.

import fs from 'node:fs';
import path from 'node:path';
import { type ProfessionId, parseProfession, professionFromName } from '../shared/professions.ts';
import type { Agent } from '../shared/types.ts';
import type { UsageRecord } from '../shared/usage.ts';
import { DATA_DIR } from './platform.ts';

const FILE = path.join(DATA_DIR, 'uso', 'profissoes.json');
let cache: Record<string, ProfessionId> | undefined;

function load(): Record<string, ProfessionId> {
  if (cache) return cache;
  try {
    const raw = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    if (raw && typeof raw === 'object') {
      const out: Record<string, ProfessionId> = {};
      for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
        const p = parseProfession(v);
        if (k && p) out[k] = p;
      }
      return (cache = out);
    }
  } catch {}
  return (cache = {});
}

/** Registra qual profissão Asgard é dona desta sessão (Claude, Codex ou Antigravity). */
export function recordSessionProfession(sessionId: string | undefined, profession: ProfessionId | undefined) {
  const sid = sessionId?.trim();
  if (!sid || !profession) return;
  const map = load();
  if (map[sid] === profession) return;
  map[sid] = profession;
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  const tmp = `${FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(map, null, 2));
  fs.renameSync(tmp, FILE);
}

/**
 * Descobre a profissão de um registro de consumo:
 * 1) mapa persistido por sessionId;
 * 2) agentes atuais da sala (sessionId ou pastSessions, pela profession ou pelo nome nórdico);
 * 3) fallback pelo nome da pasta do worktree (ex.: .../worktrees/repo/sindri-12ab34cd).
 */
export function professionForRecord(record: UsageRecord, agents: Iterable<Agent>): ProfessionId | undefined {
  const map = load();
  if (record.session && map[record.session]) return map[record.session];
  if (record.session) {
    for (const a of agents) {
      const prof = a.profession ?? professionFromName(a.name);
      if (!prof) continue;
      if (a.sessionId === record.session || a.pastSessions?.includes(record.session)) return prof;
    }
  }
  const m = /[\\/]worktrees[\\/][^\\/]+[\\/]([a-z0-9-]+)-[0-9a-f]{6,12}(?:[\\/]|$)/i.exec(record.cwd ?? '');
  if (m) return parseProfession(m[1].split('-')[0]);
  return undefined;
}

/** Só para os testes. */
export function resetSessionProfessions() {
  cache = undefined;
  fs.rmSync(FILE, { force: true });
}
