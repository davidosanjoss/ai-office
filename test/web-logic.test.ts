import { describe, expect, it } from 'vitest';
import * as logic from '../web/logic.ts';
import type { Agent, Floor, Incident, IncidentMessage, MemoryStatus, Room } from '../shared/types.ts';
import {
  IDLE_RELEASE_MS,
  agoText,
  contextNotice,
  TYPING_GRACE_MS,
  attentionQueue,
  becameAttention,
  exitedMessage,
  memoryView,
  roomTabs,
  warTabs,
  nextAutoFocus,
  childPath,
  parentPath,
  fileNameError,
  renamedPath,
  removedWith,
  treeMarks,
  editorButtons,
  headState,
  gitSectionOpen,
  officeAgents,
  resumeLabel,
  roomAgents,
  TERREO,
  agentsOnFloor,
  attentionByFloor,
  elevatorStops,
  floorOfAgent,
  nextStop,
  roomsOnFloor,
  directoryTree,
  normalize,
  officeCounters,
  canRemoveWarRoom,
  canShare,
  chatAuthor,
  incidentAgents,
  incidentAt,
  incidentCandidates,
  warRoomsOf,
} from '../web/logic.ts';

const agent = (id: string, patch: Partial<Agent> = {}): Agent => ({
  id,
  kind: 'claude',
  roomId: 'r1',
  name: id,
  cwd: '/x',
  sessionId: id,
  status: 'working',
  activity: '',
  subagents: 0,
  createdAt: 0,
  ...patch,
});

const NOW = 1_000_000;
const focus = (agents: Agent[], selectedId: string | undefined, patch: Partial<Parameters<typeof nextAutoFocus>[0]> = {}) =>
  nextAutoFocus({ agents, selectedId, enabled: true, now: NOW, lastKeyAt: 0, selectedAt: 0, ...patch });

describe('fila de atenção', () => {
  it('ordena quem terminou ou pediu aprovação, do mais antigo para o mais novo', () => {
    const q = attentionQueue([
      agent('a', { status: 'done', attentionAt: 30 }),
      agent('b', { status: 'working' }),
      agent('c', { status: 'waiting', attentionAt: 10 }),
      agent('d', { status: 'done' }), // sem attentionAt: já visto
    ]);
    expect(q.map((a) => a.id)).toEqual(['c', 'a']);
  });

  it('avisa só quando o status muda para terminou/aprovação', () => {
    expect(becameAttention(agent('a', { status: 'working' }), agent('a', { status: 'done' }))).toBe(true);
    expect(becameAttention(agent('a', { status: 'done' }), agent('a', { status: 'done', activity: 'x' }))).toBe(false);
    expect(becameAttention(undefined, agent('a', { status: 'waiting' }))).toBe(true);
    expect(becameAttention(undefined, agent('a', { status: 'idle' }))).toBe(false);
  });
});

describe('foco automático', () => {
  const done = (id: string, at: number) => agent(id, { status: 'done', attentionAt: at });

  it('abre o terminal de quem terminou primeiro', () => {
    expect(focus([agent('atual'), done('b', 20), done('c', 10)], 'atual')).toBe('c');
  });

  it('regressão: não troca de agente com o explorador aberto (escondia o arquivo que você editava)', () => {
    expect(focus([agent('atual', { status: 'working' }), done('b', 5)], 'atual', { exploring: true })).toBeUndefined();
    expect(focus([agent('atual', { status: 'working' }), done('b', 5)], 'atual', { exploring: false })).toBe('b');
  });

  it('sem ninguém selecionado, vai para o primeiro da fila', () => {
    expect(focus([done('b', 5)], undefined)).toBe('b');
  });

  it('desligado, não troca', () => {
    expect(focus([agent('atual'), done('b', 1)], 'atual', { enabled: false })).toBeUndefined();
  });

  it('regressão: não troca enquanto você digita', () => {
    expect(focus([agent('atual'), done('b', 1)], 'atual', { lastKeyAt: NOW - TYPING_GRACE_MS + 100 })).toBeUndefined();
  });

  it('regressão: não sai de um agente que terminou enquanto você lê a resposta dele', () => {
    const agents = [done('lendo', 1), done('outro', 2)];
    expect(focus(agents, 'lendo', { selectedAt: NOW - 60_000 })).toBeUndefined();
  });

  it('não sai de quem está pedindo aprovação', () => {
    expect(focus([agent('atual', { status: 'waiting', attentionAt: 1 }), done('b', 2)], 'atual')).toBeUndefined();
  });

  it('agente parado só libera o foco depois de um tempo sem você digitar', () => {
    const agents = [agent('atual', { status: 'idle' }), done('b', 1)];
    expect(focus(agents, 'atual', { selectedAt: NOW - 1000 })).toBeUndefined();
    expect(focus(agents, 'atual', { selectedAt: NOW - IDLE_RELEASE_MS - 1 })).toBe('b');
  });

  it('agente encerrado libera o foco', () => {
    expect(focus([agent('atual', { status: 'exited' }), done('b', 1)], 'atual')).toBe('b');
  });

  it('fila vazia, fica onde está', () => {
    expect(focus([agent('atual')], 'atual')).toBeUndefined();
  });
});

describe('abas e escritório', () => {
  it('abas da sala em ordem de chegada, incluindo terminais comuns', () => {
    const list = roomAgents(
      [agent('b', { createdAt: 2 }), agent('x', { roomId: 'r2' }), agent('sh', { kind: 'shell', createdAt: 3 }), agent('a', { createdAt: 1 })],
      'r1',
    );
    expect(list.map((a) => a.id)).toEqual(['a', 'b', 'sh']);
  });

  it('terminais comuns não viram funcionários no escritório', () => {
    expect(officeAgents([agent('a'), agent('sh', { kind: 'shell' }), agent('old', { kind: undefined })]).map((a) => a.id)).toEqual(['a', 'old']);
  });
});

describe('faixa de "encerrado"', () => {
  it('terminal comum: reabrir', () => {
    const sh = agent('Terminal 1', { kind: 'shell', status: 'exited' });
    expect(resumeLabel(sh)).toBe('Reabrir terminal');
    expect(exitedMessage(sh)).toContain('servidor reiniciou');
  });

  it('agente: retomar conversa, com o código de saída', () => {
    const a = agent('Ana', { status: 'exited', activity: 'Saiu do escritório', exitCode: 0 });
    expect(resumeLabel(a)).toBe('Retomar conversa');
    expect(exitedMessage(a)).toBe('Ana saiu do escritório (código 0). A conversa continua salva.');
  });

  it('regressão: mostra o motivo quando o Claude não conseguiu abrir', () => {
    const a = agent('Ana', { status: 'exited', activity: 'Não conseguiu abrir: No conversation found', exitCode: 1 });
    expect(exitedMessage(a)).toBe('Ana não conseguiu abrir: No conversation found');
  });
});

describe('andares', () => {
  const floors: Floor[] = [
    { id: 'empresa', name: 'Empresa', color: '#7aa2f7', order: 1, createdAt: 0 },
    { id: 'pessoal', name: 'Pessoal', color: '#9ece6a', order: 2, createdAt: 0 },
  ];
  const rooms: Room[] = [
    { id: 'r1', name: 'api', path: '/api', createdAt: 0, floorId: 'empresa' },
    { id: 'r2', name: 'site', path: '/site', createdAt: 0, floorId: 'pessoal' },
  ];

  it('salas e agentes de cada andar; o térreo não tem salas', () => {
    const agents = [agent('a', { roomId: 'r1' }), agent('b', { roomId: 'r2' })];
    expect(roomsOnFloor(rooms, 'empresa').map((r) => r.id)).toEqual(['r1']);
    expect(roomsOnFloor(rooms, TERREO)).toEqual([]);
    expect(agentsOnFloor(agents, rooms, 'pessoal').map((a) => a.id)).toEqual(['b']);
    expect(floorOfAgent(agents[0], rooms)).toBe('empresa');
  });

  it('bolinha do elevador: quantos precisam de você em cada andar', () => {
    const agents = [
      agent('a', { roomId: 'r1', status: 'done', attentionAt: 1 }),
      agent('b', { roomId: 'r1', status: 'waiting', attentionAt: 2 }),
      agent('c', { roomId: 'r2', status: 'working' }),
    ];
    expect(Object.fromEntries(attentionByFloor(agents, rooms))).toEqual({ empresa: 2 });
  });

  it('o foco automático só olha o andar em que você está', () => {
    const agents = [agent('atual', { roomId: 'r1' }), agent('outro', { roomId: 'r2', status: 'done', attentionAt: 1 })];
    // Quem terminou está em outro andar: no andar da empresa, o foco fica onde está.
    expect(focus(agentsOnFloor(agents, rooms, 'empresa'), 'atual')).toBeUndefined();
    expect(focus(agentsOnFloor(agents, rooms, 'pessoal'), undefined)).toBe('outro');
  });

  it('elevador: térreo embaixo, andares pela ordem, e para nas pontas', () => {
    expect(elevatorStops(floors)).toEqual([TERREO, 'empresa', 'pessoal']);
    expect(nextStop(floors, TERREO, 1)).toBe('empresa');
    expect(nextStop(floors, 'pessoal', 1)).toBe('pessoal');
    expect(nextStop(floors, 'empresa', -1)).toBe(TERREO);
    expect(nextStop(floors, 'apagado', 1)).toBe('empresa');
  });
});

describe('barra lateral e contadores', () => {
  const floors: Floor[] = [
    { id: 'empresa', name: 'Empresa', color: '#7aa2f7', order: 1, createdAt: 0 },
    { id: 'freela', name: 'Freelance', color: '#9ece6a', order: 2, createdAt: 0 },
  ];
  const rooms: Room[] = [
    { id: 'r1', name: 'gateway', path: '/g', createdAt: 0, floorId: 'empresa' },
    { id: 'r2', name: 'filas', path: '/f', createdAt: 0, floorId: 'empresa' },
    { id: 'r3', name: 'site-cliente', path: '/s', createdAt: 0, floorId: 'freela' },
  ];
  const agents = [
    agent('Vitória', { roomId: 'r1', status: 'working', subagents: 2, activity: 'Editando proxy.ts' }),
    agent('Bruno', { roomId: 'r2', status: 'done', attentionAt: 1, activity: 'Terminou!' }),
    agent('Carla', { roomId: 'r3', status: 'exited' }),
    agent('Terminal 1', { roomId: 'r1', kind: 'shell', status: 'idle' }),
  ];

  it('contadores do topo', () => {
    expect(officeCounters(rooms, agents)).toEqual({ salas: 3, agentes: 3, trabalhando: 1, ajudantes: 2, terminais: 1, precisam: 1 });
  });

  it('sem busca: todos os andares, salas em ordem alfabética, terminais comuns de fora', () => {
    const tree = directoryTree(floors, rooms, agents);
    expect(tree.map((f) => f.floor.id)).toEqual(['empresa', 'freela']);
    expect(tree[0].rooms.map((r) => r.room.name)).toEqual(['filas', 'gateway']);
    expect(tree[0].rooms[1].agents.map((a) => a.name)).toEqual(['Vitória']);
  });

  it('busca por agente, sem acento: mostra só o caminho até ele', () => {
    const tree = directoryTree(floors, rooms, agents, 'vitoria');
    expect(tree.map((f) => f.floor.id)).toEqual(['empresa']);
    expect(tree[0].rooms.map((r) => r.room.name)).toEqual(['gateway']);
  });

  it('busca pelo que o agente está fazendo', () => {
    expect(directoryTree(floors, rooms, agents, 'proxy')[0].rooms[0].agents[0].name).toBe('Vitória');
  });

  it('achar o andar ou a sala mostra tudo o que tem dentro', () => {
    expect(directoryTree(floors, rooms, agents, 'freela')[0].rooms[0].agents.map((a) => a.name)).toEqual(['Carla']);
    expect(directoryTree(floors, rooms, agents, 'filas')[0].rooms[0].agents.map((a) => a.name)).toEqual(['Bruno']);
  });

  it('busca sem resultado: árvore vazia; andar sem salas aparece sem busca', () => {
    expect(directoryTree(floors, rooms, agents, 'nada-a-ver')).toEqual([]);
    const vazio: Floor = { id: 'novo', name: 'Novo', color: '#fff', order: 3, createdAt: 0 };
    expect(directoryTree([...floors, vazio], rooms, agents).at(-1)).toEqual({ floor: vazio, rooms: [] });
    expect(normalize('Ação')).toBe('acao');
  });
});

describe('sala de guerra', () => {
  const floor: Floor = { id: 'f', name: 'Empresa', color: '#7aa2f7', order: 1, createdAt: 0 };
  const rooms: Room[] = [
    { id: 'r1', name: 'gateway', path: '/g', createdAt: 0, floorId: 'f' },
    { id: 'r2', name: 'filas', path: '/q', createdAt: 0, floorId: 'f' },
    { id: 'r3', name: 'site', path: '/s', createdAt: 0, floorId: 'outro' },
  ];
  const incident: Incident = { id: 'i', floorId: 'f', slot: 0, title: '503', description: '', createdAt: 0, participants: ['b', 'a'], messages: [], file: '/x.md' };
  const msg = (patch: Partial<IncidentMessage>): IncidentMessage => ({ id: 1, ts: 0, kind: 'agente', to: [], text: '', ...patch });

  it('um andar tem uma sala de guerra até você abrir outra', () => {
    expect(warRoomsOf(floor)).toBe(1);
    expect(warRoomsOf({ ...floor, warRooms: 3 })).toBe(3);
    expect(incidentAt([incident], 'f', 0)).toBe(incident);
    expect(incidentAt([incident], 'f', 1)).toBeUndefined();
  });

  it('as abas são os participantes, na ordem em que entraram, sem quem já saiu', () => {
    const agents = [agent('a'), agent('b')];
    expect(incidentAgents(incident, agents).map((a) => a.id)).toEqual(['b', 'a']);
    expect(incidentAgents(incident, [agent('a')]).map((a) => a.id)).toEqual(['a']);
    expect(incidentAgents(undefined, agents)).toEqual([]);
  });

  it('só agentes do Claude do andar, fora de outro incidente, podem ser chamados', () => {
    const agents = [
      agent('livre', { roomId: 'r1' }),
      agent('ocupado', { roomId: 'r2', incidentId: 'x' }),
      agent('terminal', { roomId: 'r1', kind: 'shell' }),
      agent('outro-andar', { roomId: 'r3' }),
    ];
    expect(incidentCandidates(agents, rooms, 'f').map((a) => a.id)).toEqual(['livre']);
  });

  it('no chat, cada resposta mostra quem falou e de qual projeto', () => {
    const agents = [agent('a', { name: 'Ana', roomId: 'r1' })];
    expect(chatAuthor(msg({ kind: 'voce' }), agents, rooms)).toBe('Você');
    expect(chatAuthor(msg({ kind: 'agente', agentId: 'a' }), agents, rooms)).toBe('Ana · gateway');
    expect(chatAuthor(msg({ kind: 'repasse', agentId: 'a' }), agents, rooms)).toBe('Repasse de Ana · gateway');
    expect(chatAuthor(msg({ kind: 'agente', agentId: 'sumiu' }), agents, rooms)).toBe('Agente que saiu');
  });

  it('só dá para repassar a resposta de um agente quando há mais alguém na sala', () => {
    expect(canShare(msg({ agentId: 'a' }), incident)).toBe(true);
    expect(canShare(msg({ agentId: 'a' }), { ...incident, participants: ['a'] })).toBe(false);
    expect(canShare(msg({ kind: 'voce' }), incident)).toBe(false);
    expect(canShare(msg({ kind: 'repasse', agentId: 'a' }), incident)).toBe(false);
  });

  it('só a sala de guerra de cima, vazia, pode ser tirada; a primeira fica sempre', () => {
    const three = { ...floor, warRooms: 3 };
    expect(canRemoveWarRoom(three, 2, [])).toBe(true);
    expect(canRemoveWarRoom(three, 1, [])).toBe(false);
    expect(canRemoveWarRoom(three, 2, [{ ...incident, slot: 2 }])).toBe(false);
    expect(canRemoveWarRoom(floor, 0, [])).toBe(false);
  });
});

describe('indicador da memória (ai-memory)', () => {
  const st = (patch: Partial<MemoryStatus> = {}): MemoryStatus => ({
    running: false,
    hooks: false,
    mcp: false,
    url: 'http://127.0.0.1:49374',
    dataDir: '/home/ana/.local/share/ai-memory',
    version: '3.2.8',
    autoInstall: true,
    docker: true,
    ...patch,
  });

  it('nada instalado: desligada, oferece instalar e diz o que falta', () => {
    const v = memoryView(st());
    expect(v).toMatchObject({ label: 'Memória: desligada', tone: 'off', canInstall: true, canUninstall: false, showSteps: false });
    expect(v.problems).toHaveLength(3);
  });

  it('tudo no lugar: ligada, sem instalar de novo', () => {
    expect(memoryView(st({ running: true, hooks: true, mcp: true }))).toMatchObject({ label: 'Memória: ligada', tone: 'on', canInstall: false, canUninstall: true, problems: [] });
  });

  it('servidor fora do ar com o Claude ligado: incompleta, e instalar de novo sobe o servidor', () => {
    const v = memoryView(st({ hooks: true, mcp: true }));
    expect(v).toMatchObject({ label: 'Memória: incompleta', tone: 'warn', canInstall: true, canUninstall: true });
    expect(v.problems).toEqual(['O servidor do ai-memory não está respondendo.']);
  });

  it('instalando: nenhum botão até terminar', () => {
    const v = memoryView(st({ job: { kind: 'instalar', step: 'x', done: false, log: [] } }));
    expect(v).toMatchObject({ label: 'Memória: instalando…', tone: 'busy', canInstall: false, canUninstall: false });
  });

  it('Windows: sem botão de instalar, mostra o passo a passo', () => {
    expect(memoryView(st({ autoInstall: false }))).toMatchObject({ canInstall: false, canUninstall: false, showSteps: true });
    expect(memoryView(st({ autoInstall: false, running: true, hooks: true, mcp: true })).showSteps).toBe(false);
  });
});

describe('abas da sala de guerra e terminais', () => {
  const a = (id: string, patch: Partial<Agent> = {}): Agent =>
    ({ id, roomId: 'r', name: id, cwd: '/', sessionId: '', status: 'idle', activity: '', subagents: 0, createdAt: 0, ...patch }) as Agent;
  const incident = { id: 'i1', participants: ['p2', 'p1'] } as Incident;

  it('a sala de guerra mostra os participantes e depois os terminais dela', () => {
    const agents = [a('t2', { kind: 'shell', incidentId: 'i1', createdAt: 2 }), a('p1', { incidentId: 'i1' }), a('t1', { kind: 'shell', incidentId: 'i1', createdAt: 1 }), a('p2', { incidentId: 'i1' }), a('outro', { kind: 'shell' })];
    expect(warTabs(incident, agents).map((x) => x.id)).toEqual(['p2', 'p1', 't1', 't2']);
    expect(warTabs(undefined, agents)).toEqual([]);
  });

  it('o terminal da sala de guerra não aparece nas abas da sala do projeto onde abriu', () => {
    const agents = [a('p1', { incidentId: 'i1' }), a('t1', { kind: 'shell', incidentId: 'i1' }), a('t0', { kind: 'shell' })];
    // O agente chamado continua nas abas da sala dele; o terminal da guerra, não.
    expect(roomTabs(agents, 'r').map((x) => x.id)).toEqual(['p1', 't0']);
  });
});

describe('busca no explorador', () => {
  it('agrupa as ocorrências por arquivo, na ordem em que vieram', () => {
    const m = (path: string, line: number) => ({ path, line });
    expect(logic.groupMatches([m('a.ts', 1), m('a.ts', 4), m('b/c.ts', 2)])).toEqual([
      { path: 'a.ts', matches: [m('a.ts', 1), m('a.ts', 4)] },
      { path: 'b/c.ts', matches: [m('b/c.ts', 2)] },
    ]);
  });

  it('destaca todas as ocorrências da linha, com ou sem diferenciar maiúsculas', () => {
    expect(logic.matchParts('Total = total + 1', 'total', false)).toEqual([
      { text: 'Total', hit: true },
      { text: ' = ', hit: false },
      { text: 'total', hit: true },
      { text: ' + 1', hit: false },
    ]);
    expect(logic.matchParts('Total = total', 'total', true)).toEqual([
      { text: 'Total = ', hit: false },
      { text: 'total', hit: true },
    ]);
    expect(logic.matchParts('nada', 'x', false)).toEqual([{ text: 'nada', hit: false }]);
    expect(logic.matchParts('', '', false)).toEqual([{ text: '', hit: false }]);
  });

  it('resume quantos resultados e arquivos', () => {
    expect(logic.searchSummary({ matches: [], files: 0, truncated: false })).toBe('Nada encontrado.');
    expect(logic.searchSummary({ matches: [1], files: 1, truncated: false })).toBe('1 resultado em 1 arquivo.');
    expect(logic.searchSummary({ matches: [1, 2, 3], files: 2, truncated: false })).toBe('3 resultados em 2 arquivos.');
    expect(logic.searchSummary({ matches: [1, 2], files: 2, truncated: true })).toMatch(/^Os primeiros 2 resultados, em 2 arquivos\. Refine/);
  });
});

describe('explorador de arquivos', () => {
  it('monta e desmonta caminhos com "/"', () => {
    expect(childPath('', 'a.ts')).toBe('a.ts');
    expect(childPath('src/util', 'a.ts')).toBe('src/util/a.ts');
    expect(parentPath('src/util/a.ts')).toBe('src/util');
    expect(parentPath('a.ts')).toBe('');
  });

  it('recusa nomes que viram caminho ou que o Windows não aceita', () => {
    expect(fileNameError('app.ts')).toBeUndefined();
    expect(fileNameError('  ')).toMatch(/Digite/);
    expect(fileNameError('a/b')).toMatch(/"\/"/);
    expect(fileNameError('..')).toBeDefined();
    expect(fileNameError('.GIT')).toMatch(/\.git/);
    expect(fileNameError('a:b')).toMatch(/Windows/);
  });

  it('o arquivo aberto acompanha a renomeação dele ou de uma pasta acima', () => {
    expect(renamedPath('src/a.ts', 'src/a.ts', 'src/b.ts')).toBe('src/b.ts');
    expect(renamedPath('src/util/a.ts', 'src', 'lib')).toBe('lib/util/a.ts');
    expect(renamedPath('srcx/a.ts', 'src', 'lib')).toBeUndefined();
    expect(removedWith('src/a.ts', 'src')).toBe(true);
    expect(removedWith('srcx/a.ts', 'src')).toBe(false);
  });

  it('marca os arquivos alterados e as pastas que os contêm', () => {
    const marks = treeMarks([
      { path: 'src/util/a.ts', status: 'M' },
      { path: 'novo.txt', status: '??' },
      { path: 'src/b.ts', status: 'A' },
    ]);
    expect(Object.fromEntries(marks)).toEqual({ 'src/util/a.ts': 'M', 'src/util': '•', src: '•', 'novo.txt': '?', 'src/b.ts': 'A' });
  });
});

describe('desfazer no editor', () => {
  const st = (patch: Partial<Parameters<typeof editorButtons>[0]> = {}) =>
    editorButtons({ readOnly: false, dirty: false, head: 'equal', showingChanges: false, ...patch });

  it('compara o editor com o último commit', () => {
    expect(headState('a', 'a')).toBe('equal');
    expect(headState('a', 'b')).toBe('differs');
    expect(headState('a', undefined)).toBe('new');
    expect(headState('a', null)).toBe('unknown');
  });

  it('regressão: o fim de linha não conta (\\r\\n do git do Windows contra \\n do arquivo)', () => {
    expect(headState('a\nb\n', 'a\r\nb\r\n')).toBe('equal');
    expect(headState('a\r\nb\r\n', 'a\nb\n')).toBe('equal');
    expect(headState('a\nc\n', 'a\r\nb\r\n')).toBe('differs');
  });

  it('desfazer edição só com algo por salvar; desfazer alterações só com diferença do commit', () => {
    expect(st()).toEqual({ save: true, undoEdit: false, changes: false, restore: false });
    expect(st({ dirty: true })).toMatchObject({ undoEdit: true, restore: false });
    expect(st({ head: 'differs' })).toMatchObject({ changes: true, restore: true });
    // Arquivo novo ou pasta sem git: não há commit para onde voltar.
    expect(st({ head: 'new', dirty: true })).toMatchObject({ undoEdit: true, changes: false, restore: false });
    expect(st({ head: 'unknown' })).toMatchObject({ changes: false, restore: false });
    // Desfez tudo na tela de alterações: o botão fica, para voltar ao editor.
    expect(st({ head: 'equal', showingChanges: true })).toMatchObject({ changes: true, restore: false });
  });

  it('arquivo de outra branch é só leitura: nenhum botão', () => {
    expect(st({ readOnly: true, dirty: true, head: 'differs' })).toEqual({ save: false, undoEdit: false, changes: false, restore: false });
  });
});

describe('seções do painel de git', () => {
  it('arquivos começam abertos e os últimos commits fechados; depois vale o que você escolheu', () => {
    expect(gitSectionOpen({}, 'working')).toBe(true);
    expect(gitSectionOpen({}, 'commits')).toBe(false);
    expect(gitSectionOpen({ working: false, commits: true }, 'working')).toBe(false);
    expect(gitSectionOpen({ working: false, commits: true }, 'commits')).toBe(true);
  });
});

describe('projetos da sala', () => {
  const sala = (projects: { id: string; path: string }[], path = '/saff') =>
    ({ id: 'r1', name: 'SAFF', path, createdAt: 1, projects: projects.map((p) => ({ ...p, name: p.id, summary: '' })) }) as Room;

  it('o projeto escolhido vale enquanto for da sala; senão, o primeiro', () => {
    const r = sala([{ id: 'a', path: '/saff/a' }, { id: 'b', path: '/saff/b' }]);
    expect(logic.roomProject(r, 'b')?.id).toBe('b');
    expect(logic.roomProject(r, 'sumiu')?.id).toBe('a');
    expect(logic.agentProject(r, { projectId: undefined } as Agent)?.id).toBe('a');
  });

  it('git e explorador da sala vão para o projeto; sala de um projeto só na própria pasta continua na rota da sala', () => {
    expect(logic.roomFolder(sala([{ id: 'a', path: '/saff/a' }, { id: 'b', path: '/saff/b' }]), 'b').base).toBe('/api/projects/b');
    expect(logic.roomFolder(sala([{ id: 'a', path: '/app' }], '/app')).base).toBe('/api/rooms/r1');
    expect(logic.roomFolder(sala([{ id: 'a', path: '/saff/a' }])).base).toBe('/api/projects/a');
  });
});

describe('pathInRoot', () => {
  it('pasta escolhida dentro da raiz vira relativa; a própria raiz vira "."; fora dela fica inteira', () => {
    expect(logic.pathInRoot('/home/v/saff', '/home/v/saff/ms-motor')).toBe('ms-motor');
    expect(logic.pathInRoot('/home/v/saff/', '/home/v/saff/a/b')).toBe('a/b');
    expect(logic.pathInRoot('/home/v/saff', '/home/v/saff')).toBe('.');
    expect(logic.pathInRoot('/home/v/saff', '/home/v/saff-2/x')).toBe('/home/v/saff-2/x');
    expect(logic.pathInRoot('C:\\ampm\\saff', 'C:\\ampm\\saff\\ms-motor')).toBe('ms-motor');
  });
});

describe('quem está fazendo o quê', () => {
  const now = 1_000_000;
  const ag = (patch: Partial<Agent>): Agent =>
    ({ id: 'x', roomId: 'r1', name: 'Ana', cwd: '/', sessionId: '', status: 'idle', activity: 'Pronto para trabalhar', subagents: 0, createdAt: 1, ...patch }) as Agent;
  const sala = (n: number) =>
    ({ id: 'r1', name: 'SAFF', path: '/saff', createdAt: 1, projects: [{ id: 'a', name: 'arquivos', path: '/saff/a', summary: '' }, { id: 's', name: 'sales', path: '/saff/s', summary: '' }].slice(0, n) }) as Room;

  it('quem precisa de você vem primeiro, e mostra o pedido, a ferramenta e há quanto tempo', () => {
    const agents = [
      ag({ id: 'i', name: 'Iara', createdAt: 1 }),
      ag({ id: 'w', name: 'Wil', status: 'working', activity: 'Editando x.ts', createdAt: 2 }),
      ag({ id: 'p', name: 'Pedro', status: 'waiting', activity: 'Quer rodar npm test', createdAt: 3 }),
      ag({ id: 't', name: 'Terminal 1', kind: 'shell', status: 'working' }),
    ];
    const activity = [
      { id: 1, ts: now - 5 * 60_000, agentId: 'w', roomId: 'r1', text: 'Pedido: arruma o layout do arquivo', kind: 'prompt' as const },
      { id: 2, ts: now - 10_000, agentId: 'w', roomId: 'r1', text: 'Editando x.ts', kind: 'tool' as const },
    ];
    const [g] = logic.squadBoard(sala(1), agents, activity, now);
    expect(g.project).toBeUndefined();
    expect(g.rows.map((r) => r.agent.name)).toEqual(['Pedro', 'Wil', 'Iara']);
    expect(g.rows[1]).toMatchObject({ status: 'Trabalhando', task: 'arruma o layout do arquivo', doing: 'Editando x.ts', since: 'agora' });
    expect(g.rows[0]).toMatchObject({ status: 'Pedindo permissão', doing: 'Quer rodar npm test' });
    // "Pronto para trabalhar" só repete o estado.
    expect(g.rows[2].doing).toBe('');
  });

  it('numa sala com vários projetos, agrupa por projeto e pula os sem ninguém', () => {
    const groups = logic.squadBoard(sala(2), [ag({ id: '1', projectId: 's' }), ag({ id: '2', projectId: 's', name: 'Bia' })], [], now);
    expect(groups.map((g) => [g.project?.name, g.rows.length])).toEqual([['sales', 2]]);
  });

  it('há quanto tempo', () => {
    expect([logic.ago(now - 10_000, now), logic.ago(now - 3 * 60_000, now), logic.ago(now - 2 * 3600_000, now), logic.ago(undefined, now)]).toEqual(['agora', 'há 3 min', 'há 2 h', '']);
  });
});

describe('modelos do projeto', () => {
  it('avisa quem está aberto com outros modelos; quem está fora já pega a escolha nova', () => {
    const room = { id: 'r1', name: 'S', path: '/s', createdAt: 1, projects: [{ id: 'p', name: 'p', path: '/s', summary: '', models: { mode: 'unico' as const, model: 'sonnet' } }] } as Room;
    const ag = (id: string, patch: Partial<Agent>) => ({ id, roomId: 'r1', name: id, cwd: '/', sessionId: '', status: 'idle', activity: '', subagents: 0, createdAt: 1, projectId: 'p', ...patch }) as Agent;
    const stale = logic.staleModelAgents(room, room.projects![0], [
      ag('velho', { models: 'opus' }),
      ag('novo', { models: 'sonnet' }),
      ag('fora', { models: 'opus', status: 'exited' }),
      ag('antigo', {}),
      ag('term', { kind: 'shell' }),
    ]);
    expect(stale.map((a) => a.id)).toEqual(['velho', 'antigo']);
  });
});

describe('consumo', () => {
  const row = (key: string, total: number, roomId?: string) => ({ place: { key, label: key, roomId }, tokens: { input: 0, output: total, cacheWrite: 0, cacheRead: 0 }, cost: total / 100, bySource: {} });

  it('período: hoje desde a meia-noite; 7 dias contando hoje, com os dias vazios no gráfico', () => {
    const now = new Date(2026, 10, 9, 15, 30).getTime();
    expect(logic.periodRange('hoje', now).from).toBe(new Date(2026, 10, 9).getTime());
    expect(logic.periodRange('7d', now).from).toBe(new Date(2026, 10, 3).getTime());
    expect(logic.periodDays('7d', now)).toEqual(['2026-11-03', '2026-11-04', '2026-11-05', '2026-11-06', '2026-11-07', '2026-11-08', '2026-11-09']);
  });

  it('topo do eixo redondo e cor fixa por fonte (da quinta em diante, cinza)', () => {
    expect([0, 3, 12, 260, 999_000].map(logic.niceMax)).toEqual([0, 5, 20, 500, 1_000_000]);
    const fontes = ['claude', 'codex', 'gemini', 'grok', 'outra'];
    expect(fontes.map((f) => logic.sourceColor(fontes, f))).toEqual([...logic.SOURCE_COLORS, '#737aa2']);
  });

  it('as salas sempre aparecem; das pastas de fora, só as maiores, e o resto vira uma linha', () => {
    const rows = [row('fora1', 900), row('sala', 10, 'r1'), row('fora2', 500), row('fora3', 300), row('fora4', 100)];
    const top = logic.topPlaces(rows, 3);
    expect(top.map((r) => r.place.key)).toEqual(['fora1', 'fora2', 'sala', 'outras']);
    expect(top[3]).toMatchObject({ place: { label: 'Outras 2 pastas fora do escritório' }, tokens: { output: 400 }, cost: 4 });
  });

  it('consumo do projeto na janela aberta', () => {
    const summary = { window: { start: 0, end: 99, total: 400, places: [{ ...row('p', 100, 'r1'), place: { key: 'p', label: 'p', roomId: 'r1', projectId: 'p1' } }], previous: 0 } } as any;
    expect(logic.projectWindowUsage(summary, 'p1')).toEqual({ tokens: 100, share: 0.25, end: 99 });
    expect(logic.projectWindowUsage(summary, 'outro')).toEqual({ tokens: 0, share: 0, end: 99 });
    expect(logic.projectWindowUsage({} as any, 'p1')).toBeUndefined();
  });
});

describe('plano no painel', () => {
  it('porcentagem inteira, hora de reiniciar, aviso a partir de 80% e número velho depois de 30 min', () => {
    const now = new Date(2026, 10, 11, 12, 0).getTime();
    const plan = { fiveHour: { usedPct: 82.6, resetsAt: new Date(2026, 10, 11, 15, 30).getTime() }, sevenDay: { usedPct: 40, resetsAt: new Date(2026, 10, 13, 9, 0).getTime() }, updatedAt: now - 60_000 };
    const v = logic.planView(plan, now)!;
    expect(v.fiveHour).toEqual({ pct: 83, resets: '15:30', high: true });
    expect(v.sevenDay!.resets).toMatch(/09:00$/);
    expect(v.sevenDay!.resets).not.toBe('09:00');
    expect(v.stale).toBe(false);
    expect(logic.planView({ ...plan, updatedAt: now - 31 * 60_000 }, now)!.stale).toBe(true);
    expect(logic.planView(undefined, now)).toBeUndefined();
  });
});

describe('contexto grande: aviso na volta do agente', () => {
  const now = Date.parse('2026-11-11T15:00:00Z');
  const lastAt = now - 3 * 3600_000;
  const info = { policy: 'avisar' as const, choice: 'perguntar' as const, tokens: 841_000, lastAt, costs: { retomar: 6.728, nova: 0.24 } };
  const ag = (status: Agent['status'], kind: Agent['kind'] = 'claude') => ({ id: 'a1', kind, roomId: 'r', name: 'Ana', cwd: '/x', sessionId: 's', status, activity: '', subagents: 0, createdAt: 0 }) as Agent;

  it('saiu: o custo das duas opções, sessão nova primeiro e retomar inteira continua possível', () => {
    const n = contextNotice(ag('exited'), info, now)!;
    expect(n.text).toContain('Ana saiu do escritório');
    expect(n.text).toContain('841,0 mil tokens e o cache expirou há 3 h');
    expect(n.text).toContain('~US$ 6,73 na próxima mensagem');
    expect(n.text).toContain('~US$ 0,24');
    expect(n.actions.map((x) => x.action)).toEqual(['nova', 'retomar']);
  });

  it('parado e aberto: sugere a sessão nova até você dispensar para esta mesma resposta', () => {
    expect(contextNotice(ag('done'), info, now)?.actions.map((x) => x.action)).toEqual(['nova', 'dispensar']);
    expect(contextNotice(ag('done'), info, now, lastAt)).toBeUndefined();
    expect(contextNotice(ag('done'), info, now, lastAt - 1)).toBeDefined();
    expect(contextNotice(ag('working'), info, now)).toBeUndefined();
  });

  it('nada a avisar: cache quente, sem informação ou terminal comum', () => {
    expect(contextNotice(ag('exited'), { ...info, choice: 'retomar' }, now)).toBeUndefined();
    expect(contextNotice(ag('exited'), undefined, now)).toBeUndefined();
    expect(contextNotice(ag('exited', 'shell'), info, now)).toBeUndefined();
  });

  it('há quanto tempo', () => {
    expect([agoText(30_000), agoText(40 * 60_000), agoText(3 * 3600_000), agoText(72 * 3600_000)]).toEqual(['1 min', '40 min', '3 h', '3 dias']);
  });
});

describe('multi-telas', () => {
  const s = (agentId: string, room: string, usedAt: number, pinned = false): logic.GridSlot => ({ agentId, room, usedAt, pinned });

  it('abre até 4 telas, uma por sala', () => {
    let slots: logic.GridSlot[] = [];
    for (const [i, p] of ['a', 'b', 'c', 'd'].entries()) slots = logic.gridOpen(slots, `ag-${p}`, p, i).slots;
    expect(slots.map((x) => x.agentId)).toEqual(['ag-a', 'ag-b', 'ag-c', 'ag-d']);
  });

  it('agente já aberto só marca o uso; outro agente da mesma sala troca o da tela, no mesmo lugar', () => {
    const slots = [s('a1', 'a', 1), s('b1', 'b', 2)];
    expect(logic.gridOpen(slots, 'b1', 'b', 9).slots).toEqual([s('a1', 'a', 1), s('b1', 'b', 9)]);
    expect(logic.gridOpen(slots, 'a2', 'a', 9)).toEqual({ slots: [s('a2', 'a', 9), s('b1', 'b', 2)], replaced: 'a1' });
  });

  it('agentes e terminais da mesma sala, de projetos diferentes, ocupam uma tela só', () => {
    // Pedido: trocar entre os 3 agentes e 2 terminais de uma sala não abre telas novas.
    let slots: logic.GridSlot[] = [s('outra', 'b', 1)];
    for (const [i, id] of ['ag1', 'ag2', 'ag3', 'sh1', 'sh2'].entries()) slots = logic.gridOpen(slots, id, 'a', 10 + i).slots;
    expect(slots).toEqual([s('outra', 'b', 1), s('sh2', 'a', 14)]);
  });

  it('com as 4 ocupadas, o projeto novo entra no lugar da tela sem pin usada há mais tempo', () => {
    const slots = [s('a', 'a', 1, true), s('b', 'b', 5), s('c', 'c', 3), s('d', 'd', 4)];
    const out = logic.gridOpen(slots, 'e', 'e', 10);
    expect(out.replaced).toBe('c');
    expect(out.slots.map((x) => x.agentId)).toEqual(['a', 'b', 'e', 'd']);
  });

  it('tela com pin não é trocada nem pela mesma sala; todas com pin: nada muda', () => {
    const pinned = [s('a1', 'a', 1, true)];
    expect(logic.gridOpen(pinned, 'a2', 'a', 2).slots.map((x) => x.agentId)).toEqual(['a1', 'a2']);
    const full = ['a', 'b', 'c', 'd'].map((p, i) => s(p, p, i, true));
    expect(logic.gridOpen(full, 'e', 'e', 9)).toEqual({ slots: full, full: true });
  });

  it('pin, fechar, quem saiu do escritório e o que vem do navegador', () => {
    const slots = [s('a', 'a', 1), s('b', 'b', 2)];
    expect(logic.gridTogglePin(slots, 'a')[0].pinned).toBe(true);
    expect(logic.gridClose(slots, 'a')).toEqual([s('b', 'b', 2)]);
    expect(logic.gridPrune(slots, [{ id: 'b' }])).toEqual([s('b', 'b', 2)]);
    expect(logic.gridPrune(slots, [{ id: 'a' }, { id: 'b' }])).toBe(slots);
    expect(logic.gridParse('[{"agentId":"a","room":"r","pinned":1,"usedAt":"3"},{"x":1}]')).toEqual([s('a', 'r', 3, true)]);
    // A grade guardada antes (`sala:projeto`) volta pela sala.
    expect(logic.gridParse('[{"agentId":"a","project":"r:p1","usedAt":2}]')).toEqual([s('a', 'r', 2)]);
    expect(logic.gridParse('lixo')).toEqual([]);
  });
});

describe('consumo: sessão de cada IA', () => {
  const now = Date.parse('2026-11-30T15:00:00');
  const H = 3600_000;
  const tokens = { input: 1000, output: 200, cacheWrite: 0, cacheRead: 3000 };

  it('limites oficiais com o plano, estimativa quando o CLI não informa', () => {
    const cards = logic.providerCards(
      [
        { source: 'claude', window: { start: now - H, end: now + 4 * H, official: false, tokens, cost: 1.5, responses: 3, byModel: { 'claude-opus-5-6': 3000, 'claude-sonnet-5-6': 1200 } } },
        {
          source: 'codex',
          plan: { fiveHour: { usedPct: 85, resetsAt: now + 2 * H }, sevenDay: { usedPct: 4, resetsAt: now + 72 * H }, planType: 'plus', updatedAt: now },
          window: { start: now - 3 * H, end: now + 2 * H, official: true, tokens, cost: 0, responses: 1 },
        },
        { source: 'antigravity', lastAt: now - 6 * H },
      ],
      now,
    );
    expect(cards.map((c) => c.label)).toEqual(['Claude Code', 'Codex', 'Antigravity (Gemini)']);
    expect(cards[0]).toMatchObject({ limits: [], tokens: '4,2 mil tokens · 3 respostas', models: 'claude-opus-5-6: 3,0 mil · claude-sonnet-5-6: 1,2 mil' });
    expect(cards[0].session).toContain('(estimada)');
    expect(cards[0].note).toContain('Estimativa');
    expect(cards[1].limits.map((l) => [l.name, l.pct, l.high])).toEqual([['Sessão (5 h)', 85, true], ['Semana', 4, false]]);
    expect(cards[1].note).toBe('Número oficial do Codex (plano plus).');
    expect(cards[1].tokens).toContain('1 resposta');
    expect(cards[2]).toMatchObject({ session: 'Sem sessão aberta', limits: [] });
    expect(cards[2].tokens).toBeUndefined();
    expect(cards[2].note).toContain('quando um agente Antigravity aberto pelo escritório');
  });

  it('Antigravity com a cota oficial: Gemini, os modelos de terceiros e o plano', () => {
    const [card] = logic.providerCards(
      [
        {
          source: 'antigravity',
          plan: {
            fiveHour: { usedPct: 1, resetsAt: now + 4 * H },
            sevenDay: { usedPct: 12.2, resetsAt: now + 100 * H },
            extra: [{ name: 'Outros modelos (5 h)', usedPct: 90, resetsAt: now + H }],
            planType: 'Google AI Pro',
            updatedAt: now,
          },
          window: { start: now - H, end: now + 4 * H, official: true, tokens, cost: 0.1, responses: 2 },
        },
      ],
      now,
    );
    expect(card.limits.map((l) => [l.name, l.pct, l.high])).toEqual([['Sessão (5 h)', 1, false], ['Semana', 12, false], ['Outros modelos (5 h)', 90, true]]);
    expect(card.note).toBe('Número oficial do Antigravity (plano Google AI Pro).');
    expect(card.session).not.toContain('(estimada)');
  });
});

describe('explorador: leitura de markdown', () => {
  it('só markdown abre na leitura', () => {
    expect(['README.md', 'docs/x.MARKDOWN', 'a.mdx', 'a.txt', 'md'].map(logic.isMarkdown)).toEqual([true, true, true, false, false]);
  });

  it('âncora dos títulos como no GitHub', () => {
    expect(logic.headingSlug('Memória dos agentes (ai-memory)')).toBe('memória-dos-agentes-ai-memory');
    expect(logic.headingSlug(' Sala de guerra! ')).toBe('sala-de-guerra');
  });

  it('links: site em outra aba, título do arquivo, arquivo do projeto; nada fora dele nem esquemas estranhos', () => {
    expect(logic.mdLinkTarget('docs/guia.md', 'https://x.dev/a')).toEqual({ kind: 'external', url: 'https://x.dev/a' });
    expect(logic.mdLinkTarget('docs/guia.md', '#sala-de-guerra')).toEqual({ kind: 'anchor', id: 'sala-de-guerra' });
    expect(logic.mdLinkTarget('docs/guia.md', '../README.md#testes')).toEqual({ kind: 'file', path: 'README.md', anchor: 'testes' });
    expect(logic.mdLinkTarget('docs/guia.md', './img/a%20b.md')).toEqual({ kind: 'file', path: 'docs/img/a b.md' });
    expect(logic.mdLinkTarget('docs/guia.md', '/server/app.ts')).toEqual({ kind: 'file', path: 'server/app.ts' });
    expect(logic.mdLinkTarget('README.md', '../../etc/passwd')).toBeUndefined();
    expect(logic.mdLinkTarget('README.md', 'javascript:alert(1)')).toBeUndefined();
    expect(logic.mdLinkTarget('README.md', 'file:///etc/passwd')).toBeUndefined();
    expect(logic.mdLinkTarget('README.md', '//evil.com/x')).toBeUndefined();
  });
});
