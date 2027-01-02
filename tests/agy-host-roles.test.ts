import {test} from 'node:test';
import assert from 'node:assert/strict';
import {allowed,validateOrg,type Org} from '../shared/org.mjs';
import {applyDraft,check,presetDraft,readDraft,setAgent,setCoordinator,isAdvisor} from '../frontend/team/logic.js';
import {checkPlan} from '../backend/plan.js';
const org=():Org=>({version:1,tenants:[{id:'tenant:main',name:'Main',topCoordinator:{id:'role:top',kind:'top',agent:'claude'},teams:[{
 id:'team:host',name:'Host',container:false,owns:['src'],coordinator:{id:'role:lead',kind:'team-coordinator',agent:'antigravity',fallback:['codex']},
 members:[{id:'role:worker',kind:'worker',agent:'antigravity'},{id:'role:reader',kind:'advisor',agent:'antigravity'}],
}]}]});
test('Antigravity role validation depends on container and preserves top/account restrictions',()=>{
 assert.ok(allowed('worker','antigravity',{container:false}).ok);
 assert.ok(allowed('team-coordinator','antigravity',{container:false}).ok);
 assert.ok(validateOrg(org()).ok);
 const container=org();container.tenants[0]!.teams[0]!.container=true;
 assert.ok(!validateOrg(container).ok);
 for(const kind of ['worker','team-coordinator'])assert.ok(!allowed(kind,'antigravity',{container:true}).ok);
 assert.ok(allowed('advisor','antigravity',{container:true}).ok,'legacy container advisers stay valid and inert');
 assert.ok(!allowed('top','codex').ok);assert.ok(!allowed('team-coordinator','opencode',{container:false}).ok);
 const handoff=org();handoff.tenants[0]!.teams[0]!.coordinator!.fallback=['claude','antigravity'];
 assert.ok(!validateOrg(handoff).ok,'same-AI fallback remains forbidden');
});
test('saved advisers stay advisers, new host AGY workers can coordinate, container toggle keeps members',()=>{
 const saved=org(),draft=readDraft(saved);assert.equal(isAdvisor(draft.teams[0]!.members.find(m=>m.id==='role:reader')!),true);
 assert.equal(applyDraft(saved,draft).tenants[0]!.teams[0]!.members.find(m=>m.id==='role:reader')!.kind,'advisor');
 const fresh=presetDraft('solo','en')[0]!;fresh.container=false;
 const changed=setAgent(fresh,fresh.members[0]!.key,'antigravity');
 assert.equal(isAdvisor(changed.members[0]!),false);assert.ok(setCoordinator(changed,changed.members[0]!.key,true).members[0]!.coord);
 const before=changed.members.length;changed.container=true;
 const value={...draft,teams:[changed]};assert.equal(changed.members.length,before);assert.ok(check(value).some(i=>i.code==='containerAgent'));
});
test('host plan assigns AGY workers but never advisers, and container rejects AGY even if org is bypassed',()=>{
 const input={summary:'Plan',tasks:[{id:'task:one',team:'team:host',title:'Edit',risk:'low',difficulty:'low',owns:['src/value.mjs'],after:[],agents:[{role:'role:lead',prompt:'coordinate'},{role:'role:worker',prompt:'edit'}]}]};
 assert.ok(checkPlan(org(),'tenant:main',input).ok);
 input.tasks[0]!.agents[1]!.role='role:reader';assert.ok(!checkPlan(org(),'tenant:main',input).ok);
 input.tasks[0]!.agents[1]!.role='role:worker';const container=org();container.tenants[0]!.teams[0]!.container=true;
 assert.ok(!checkPlan(container,'tenant:main',input).ok);
});
