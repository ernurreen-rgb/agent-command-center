import type { AgentId, AgentRoleConfig, CliStatus, LiveAgentState, MergeQueueView, Mission } from './types';
import { publicApprovalDescription, publicMissionTitle, shortPublic } from './missionNotice';

type PanelInput = {
  board?:import('./prBoard').Board;
  mergeQueue?:MergeQueueView;
  missions: Mission[];
  live: Record<AgentId, LiveAgentState>;
  cli: Record<AgentId, CliStatus>;
  config: Record<AgentId, AgentRoleConfig>;
  remotePaused: boolean;
  clean: (s: string) => string;
};

export function buildPanelData(
  { missions, live, cli, config, remotePaused, clean, board, mergeQueue }: PanelInput,
  now = new Date()
) {
  const txt = (v: unknown, max = 200) => shortPublic(v, max, clean);
  const visible = missions.filter((m) => !m.archived).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const agents: AgentId[] = ['claude', 'codex', 'antigravity', 'dots', 'duet'];
  return {
    ...(board?{board}:{}),
    mergeQueue:mergeQueue??{running:false,activePr:null,allowMergeToMain:false,items:[]},
    generatedAt: txt(now.toISOString()),
    remotePaused: !!remotePaused,
    missions: visible.map((m) => {
      const r = m.reports.at(-1);
      return {
        id: txt(m.id),
        title: publicMissionTitle(m, clean),
        status: txt(m.status),
        chiefAgent: txt(m.chiefAgent),
        missionMode: txt(m.missionMode || 'chief'),
        pipelineStage: m.pipeline && txt(m.pipeline.stage),
        updatedAt: txt(m.updatedAt),
        pendingApprovalsCount: m.approvals.filter((a) => a.status === 'pending').length,
        lastReport: r && {
          title: txt(r.title, 160),
          status: txt(r.status),
          createdAt: txt(r.createdAt),
        },
      };
    }),
    agents: agents.map((id) => {
      const a = live[id],
        m = visible.find((m) => m.id === a.missionId);
      return {
        id: txt(id),
        name: txt(cli[id].name),
        installed: !!cli[id].installed,
        enabled: !!config[id].enabled,
        state: txt(a.state),
        currentTask: a.missionId && !m ? '' : txt(a.currentTask, 160),
        missionId: m ? txt(m.id) : undefined,
        startedAt: a.startedAt && txt(a.startedAt),
      };
    }),
    pendingApprovals: visible.flatMap((m) =>
      m.approvals
        .filter((a) => a.status === 'pending')
        .map((a) => ({
          id: txt(a.id),
          missionId: txt(m.id),
          missionTitle: publicMissionTitle(m, clean),
          author: txt(a.author),
          title: txt(a.title),
          createdAt: txt(a.createdAt),
          options: a.options.map((o) => txt(o, 120)),
          description: publicApprovalDescription(m, a, clean),
        }))
    ),
  };
}
export type PanelData = ReturnType<typeof buildPanelData>;
type Card = { title: string; badge: string; lines: string[]; pills?: string[]; prHref?:string };
const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const labels: Record<string, string> = {
  idle: 'Свободен',
  working: 'В работе',
  running: 'В работе',
  waiting_approval: 'Ждёт решения',
  completed: 'Завершена',
  failed: 'Не выполнена',
  blocked: 'Заблокирована',
  aborted: 'Остановлена',
  error: 'Ошибка',
  ready: 'Подготовка',
  worker: 'Исполнение',
  reviewer: 'Ревью',
  duet_acceptance: 'Приёмка',
};
const display = (s: string) => labels[s] || s;
const styles = `
:root{color-scheme:light dark;--bg:#f3f5f8;--card:#fff;--text:#1b293b;--soft:#55667b;--edge:#c9d4e1;--accent:#116751}
@media(prefers-color-scheme:dark){:root{--bg:#111821;--card:#1a2532;--text:#eef3f9;--soft:#b4c3d3;--edge:#364758;--accent:#88e4c7}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:16px/1.5 system-ui,sans-serif}
main{max-width:48rem;margin:auto;padding:1rem max(1rem,env(safe-area-inset-right)) 3rem max(1rem,env(safe-area-inset-left))}
header,section{margin-bottom:1.6rem}h1{font-size:1.6rem;margin:.4rem 0}h2{font-size:1.13rem}h3{font-size:1rem;margin:0;overflow-wrap:anywhere}
.kicker,.muted,small{color:var(--soft)}.kicker{letter-spacing:.08em;font-size:.8rem}.grid{display:grid;gap:.55rem}.counters{display:grid;grid-template-columns:repeat(3,1fr);gap:.5rem}
article,.counter,form{background:var(--card);border:1px solid var(--edge);border-radius:.7rem;padding:.8rem;min-width:0;overflow-wrap:anywhere}
.counter strong{font-size:1.5rem;display:block;color:var(--accent)}.counter{font-size:.82rem}article p{margin:.3rem 0}
.badge,.pill{display:inline-block;border:1px solid var(--edge);padding:.06rem .48rem;border-radius:1rem;font-size:.8rem;margin:.2rem .3rem .2rem 0}
.badge{color:var(--accent)}.badge:before{content:"● ";font-size:.68rem}input,button{font:inherit;padding:.6rem;border-radius:.3rem;max-width:100%}label{display:block;margin-bottom:.6rem}
`;
const frame = (body: string) =>
  '<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><title>Статус ACC</title><style>' +
  styles +
  '</style></head><body><main>' +
  body +
  '</main></body></html>';
export function loginPage(limited: boolean, proof: string) {
  return frame(
    '<h1>Вход в ACC</h1><p>' +
      (limited
        ? 'Слишком много попыток. Повторите позже.'
        : 'Введите действующий ключ Duet или токен доступа ACC.') +
      '</p><form method="post" action="/status/auth" autocomplete="off"><input type="hidden" name="proof" value="' +
      esc(proof) +
      '"><label>Ключ доступа <input type="password" name="token" autocomplete="off" required></label><button type="submit">Войти</button></form>'
  );
}
function cards(items: Card[]) {
  return items.length
    ? items
        .map(
          (c) =>
            '<article><h3>' +
            (c.prHref?'<a rel="noreferrer" href="'+esc(c.prHref)+'">'+esc(c.title)+'</a>':esc(c.title)) +
            '</h3><span class="badge">' +
            esc(display(c.badge)) +
            '</span>' +
            c.lines
              .filter(Boolean)
              .map((l) => '<p>' + esc(l) + '</p>')
              .join('') +
            (c.pills || []).map((p) => '<span class="pill">' + esc(p) + '</span>').join('') +
            '</article>'
        )
        .join('')
    : '<p class="muted">Пока нет.</p>';
}
function section(id: string, title: string, items: Card[]) {
  return (
    '<section><h2>' + title + '</h2><div class="grid" id="' + id + '">' + cards(items) + '</div></section>'
  );
}
const boardLabels:Record<string,string>={SUCCESS:'CI прошла',FAILURE:'CI не прошла',ERROR:'Ошибка CI',PENDING:'CI идёт',EXPECTED:'CI ожидается',UNKNOWN:'Нет данных CI',
  approved:'Одобрено',changes_requested:'Нужны исправления',inconclusive:'Недостаточно данных'};
const boardCard=(r:import('./prBoard').BoardRow):Card=>({title:r.repo+' #'+r.number,badge:boardLabels[r.ci]||'Нет данных CI',prHref:'https://github.com/'+r.repo+'/pull/'+r.number,
  lines:['HEAD: '+r.head,'Ревью ACC: '+(r.verdict?boardLabels[r.verdict]:'нет для этого HEAD'),'Открытые замечания: '+(r.openFindings??'нет данных')]});
const client = `
const labels=${JSON.stringify(labels)}, boardLabels=${JSON.stringify(boardLabels)};
const $=id=>document.getElementById(id);
const el=(tag,text,cls)=>{const node=document.createElement(tag);node.textContent=text;if(cls)node.className=cls;return node};
function render(id,rows){
 const list=document.createDocumentFragment();
 rows.forEach(([title,badge,lines,pills=[],prHref])=>{const a=document.createElement('article'),h=el('h3',title);
  if(prHref){const link=el('a',title);link.href=prHref;link.rel='noreferrer';h.replaceChildren(link)}a.append(h,el('span',labels[badge] || badge,'badge'));
  lines.filter(Boolean).forEach(v=>a.append(el('p',v)));pills.forEach(v=>a.append(el('span',v,'pill')));list.append(a)});
 if(!rows.length)list.append(el('p','Пока нет.','muted'));$(id).replaceChildren(list);
}
function update(s){
 const q=s.mergeQueue;
 $('merge-gate').textContent=q.allowMergeToMain?'Слияние в main разрешено':'Слияние в main выключено';
 render('merge-queue',q.items.map(i=>['PR #'+i.prNumber,i.stage,['HEAD: '+(i.expectedHead||'—'),'CI: '+(i.ci||'—'),
  'Ревью: '+(i.review?i.review.verdict+' · '+i.review.head:'—'),i.stopReason||'']]));
 const board=s.board;$('board-wrap').hidden=!board;
 render('board',board?board.rows.map(r=>[r.repo+' #'+r.number,boardLabels[r.ci]||'Нет данных CI',['HEAD: '+r.head,'Ревью ACC: '+(r.verdict?boardLabels[r.verdict]:'нет для этого HEAD'),'Открытые замечания: '+(r.openFindings??'нет данных')],[],'https://github.com/'+r.repo+'/pull/'+r.number]):[]);
 $('board-state').textContent=board?.unavailable.length?'Недоступно: '+board.unavailable.join(', '):'';
 $('board-viewer').textContent=board?.viewer?'Метка этой сессии: '+board.viewer:'';
 $('missionsCount').textContent=s.missions.length;$('busyCount').textContent=s.agents.filter(a=>a.state==='working').length;$('approvalCount').textContent=s.pendingApprovals.length;
 render('pending',s.pendingApprovals.map(a=>[a.title,a.author,[a.missionTitle,a.description],a.options]));
 render('agents',s.agents.map(a=>[a.name,a.state,[a.currentTask,(!a.enabled?'Отключён':!a.installed?'Недоступен':'')]]));
 render('missions',s.missions.map(m=>[m.title,m.status,['Главный: '+m.chiefAgent+(m.pipelineStage?' · '+(labels[m.pipelineStage] || m.pipelineStage):''),'Обновлено: '+m.updatedAt,m.lastReport?'Отчёт: '+m.lastReport.title:'']]));
 $('updated').textContent='Обновлено: '+s.generatedAt;$('pause').textContent=s.remotePaused?'Удалённые задания на паузе':'Удалённые задания разрешены';
}
async function poll(){
 try{const r=await fetch('/api/status',{credentials:'same-origin',cache:'no-store',signal:AbortSignal.timeout(10000)});
  if(r.status===401){document.body.replaceChildren();location.replace('/status');return}
  if(!r.ok)throw Error();update(await r.json());
 }catch{$('board-wrap').hidden=true;render('board',[]);$('board-state').textContent='';$('board-viewer').textContent='';$('updated').textContent='Нет связи. Показаны последние данные.'}
 setTimeout(poll,5000);
}
setTimeout(poll,5000);
`;
export function statusPage(s: PanelData, nonce: string) {
  const counts = [
    ['missionsCount', s.missions.length, 'Миссии'],
    ['busyCount', s.agents.filter((a) => a.state === 'working').length, 'Занятые агенты'],
    ['approvalCount', s.pendingApprovals.length, 'Ждут решения'],
  ];
  return frame(
    '<header><small class="kicker">AGENT COMMAND CENTER</small><h1>Статус работы</h1><p id="pause">' +
      (s.remotePaused ? 'Удалённые задания на паузе' : 'Удалённые задания разрешены') +
      '</p><small id="updated" aria-live="polite">Обновлено: ' +
      esc(s.generatedAt) +
      '</small></header>' +
      '<div class="counters">' +
      counts
        .map(
          ([id, n, label]) =>
            '<div class="counter"><strong id="' + id + '">' + n + '</strong>' + label + '</div>'
        )
        .join('') +
      '</div>' +
      '<p class="muted">Только просмотр. Решения принимаются в ACC на компьютере или через Claude Duet.</p>' +
      section(
        'pending',
        'Ждут решения',
        s.pendingApprovals.map((a) => ({
          title: a.title,
          badge: a.author,
          lines: [a.missionTitle, a.description],
          pills: a.options,
        }))
      ) +
      section(
        'agents',
        'Агенты',
        s.agents.map((a) => ({
          title: a.name,
          badge: a.state,
          lines: [a.currentTask, !a.enabled ? 'Отключён' : !a.installed ? 'Недоступен' : ''],
        }))
      ) +
      section(
        'missions',
        'Миссии',
        s.missions.map((m) => ({
          title: m.title,
          badge: m.status,
          lines: [
            'Главный: ' +
              m.chiefAgent +
              (m.pipelineStage ? ' · ' + (labels[m.pipelineStage] || m.pipelineStage) : ''),
            'Обновлено: ' + m.updatedAt,
            m.lastReport ? 'Отчёт: ' + m.lastReport.title : '',
          ],
        }))
      ) +
      '<p id="merge-gate">'+(s.mergeQueue.allowMergeToMain?'Слияние в main разрешено':'Слияние в main выключено')+'</p>'+
      section('merge-queue','Очередь слияния',s.mergeQueue.items.map(i=>({title:'PR #'+i.prNumber,badge:i.stage,
        lines:['HEAD: '+(i.expectedHead??'—'),'CI: '+(i.ci??'—'),'Ревью: '+(i.review?i.review.verdict+' · '+i.review.head:'—'),i.stopReason??'']})))+
      '<div id="board-wrap"'+(s.board?'':' hidden')+'>'+section('board','Открытые PR',(s.board?.rows||[]).map(boardCard))+
      '<p id="board-state">'+esc(s.board?.unavailable.length?'Недоступно: '+s.board.unavailable.join(', '):'')+
      '</p><small id="board-viewer">'+esc(s.board?.viewer?'Метка этой сессии: '+s.board.viewer:'')+'</small></div>'+
      '<script nonce="' +
      esc(nonce) +
      '">' +
      client +
      '</script>'
  );
}
