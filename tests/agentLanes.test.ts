import { it, expect } from 'vitest';
import { AgentLanes, isProviderLimit } from '../electron/orchestrator/agentLanes';

it('fails a circular nested chief dependency without stalling either queue',async()=>{
  const q=new AgentLanes();
  let releaseA!:()=>void,releaseB!:()=>void;
  const a=q.run('codex','missionA',false,()=>new Promise<void>(r=>{releaseA=r}),true);
  const b=q.run('claude','missionB',false,()=>new Promise<void>(r=>{releaseB=r}),true);
  const nested=q.run('claude','missionA',true,async()=>42);
  await expect(q.run('codex','missionB',true,async()=>0)).rejects.toThrow(/cycle/);
  releaseB();releaseA();await Promise.all([a,b]);await expect(nested).resolves.toBe(42);
  expect(q.length('claude')).toBe(0);
});
it('recognizes provider exhaustion, not authentication errors or transient transport failures',()=>{
  for(const diagnostic of [{code:'insufficient_quota'},{message:'credit balance is too low'},{message:'You have hit your usage limit.'}])
    expect(isProviderLimit(diagnostic)).toBe(true);
  for(const error of ['insufficient_quota',{message:'invalid API key'},{code:'authentication_failed',message:'usage limit reached'},undefined])
    expect(isProviderLimit(error)).toBe(false);
});
