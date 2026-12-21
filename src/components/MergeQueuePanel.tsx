import React,{useState} from 'react';
import type {CommandCenterApi,MergeQueueView} from '../types';
import {useModalEscape} from '../hooks/useModalEscape';
export function MergeQueuePanel({model,action,close}:{model:MergeQueueView;action:CommandCenterApi['mergeQueueAction'];close:()=>void}){
  useModalEscape(close);
  const [number,setNumber]=useState('');
  const [note,setNote]=useState('');
  const [busy,setBusy]=useState(false);
  const doAction:CommandCenterApi['mergeQueueAction']=async(...args)=>{
    setBusy(true);setNote('');
    try{
      const result=await action(...args);
      if(!result.ok)setNote(result.error??'Не удалось выполнить действие.');
      if(result.ok&&args[0]==='enqueue')setNumber('');
      return result;
    }catch{setNote('Нет связи с ACC.');return {ok:false};}
    finally{setBusy(false);}
  };
  const codes:Record<string,string>={
    merge_conflict:'Конфликт с main. Ветка не обновлена.',head_changed:'HEAD PR изменился.',main_changed:'main изменился.',
    ci_failed:'CI не прошла.',ci_timeout:'CI не завершилась вовремя.',ci_unavailable:'Нет полных данных CI для точного HEAD.',
    changes_requested:'Ревьюер запросил исправления.',review_inconclusive:'Ревью не подтвердило точный HEAD без замечаний.',
    review_error:'Ревьюер недоступен или diff нельзя передать целиком.',merge_gate_off:'Слияние не разрешено.',
    merge_policy_unavailable:'Не подтверждены настройки слияния, запрет автоудаления веток или правила main.',
    merge_unverified:'Проверьте результат на GitHub перед удалением записи.',
    merge_error:'GitHub не слил PR.',pr_ineligible:'Нужен открытый PR из этого репозитория в main.',
    interrupted:'Прервано. Возобновляйте вручную.',remote_paused:'Удалённые действия на паузе.',
  };
  return <section aria-label="Очередь слияния" className="fixed inset-0 z-[80] grid place-items-center bg-black/40">
    <div role="dialog" aria-modal="true" aria-label="Очередь слияния" className="w-[min(690px,96vw)] rounded-xl border bg-white p-5 dark:bg-[#262523] max-h-[85vh] overflow-auto text-sm">
      <header className="flex justify-between gap-3"><h2 className="font-semibold">Очередь слияния</h2><button onClick={close}>Закрыть</button></header>
      <p>Слияние в main: {model.allowMergeToMain?'разрешено':'выключено'}. {model.running?'В работе':'Остановлена'}</p>
      <p className="text-xs">ernurreen-rgb/agent-command-center. Только desktop запускает обработку. Новые PR, добавленные во время работы, ждут следующего запуска.</p>
      <form className="flex gap-3 py-3" onSubmit={e=>{e.preventDefault();void doAction('enqueue',Number(number));}}>
        <input aria-label="Номер PR" className="border rounded px-2 bg-transparent" type="number" min="1" max="2147483647" step="1" required value={number} onChange={e=>setNumber(e.target.value)}/>
        <button disabled={busy}>Добавить PR</button>
        <button type="button" disabled={busy||model.running} onClick={()=>void doAction('start')}>Запустить или возобновить</button>
        {model.running&&<button type="button" onClick={()=>void doAction('stop')}>Остановить</button>}
      </form>
      {note&&<p role="status">{codes[note]??note}</p>}
      {model.items.length===0&&<p>Нет PR в очереди.</p>}
      <ol className="space-y-2">{model.items.map(i=><li key={i.prNumber} className="border rounded p-3">
        <strong>#{i.prNumber}</strong> · {i.stage} · HEAD {i.expectedHead?.slice(0,12)??'—'} · CI {i.ci??'—'}
        <div>Ревью: {i.review?i.review.verdict+' · '+i.review.head.slice(0,12):'—'}</div>
        {i.stopReason&&<div>{codes[i.stopReason]??i.stopReason}</div>}
        {!!i.checks?.length&&<div>CI: {i.checks.join(', ')}</div>}
        <div className="flex gap-4 pt-1">
          {i.stage==='awaiting_merge_approval'&&i.expectedHead&&<button disabled={busy||model.running} onClick={()=>void doAction('approve',i.prNumber,i.expectedHead)}>Одобрить только этот HEAD</button>}
          <button disabled={busy||i.stage==='merging'} onClick={()=>void doAction('remove',i.prNumber)}>Убрать из очереди</button>
        </div>
      </li>)}</ol>
    </div>
  </section>;
}
