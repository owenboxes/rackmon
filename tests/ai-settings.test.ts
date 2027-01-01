import {test} from 'node:test';
import assert from 'node:assert/strict';
import {reasoningName, sameChoice} from '../frontend/ui/ai-settings-logic.js';
test('AI settings compares all saved fields and localizes reasoning',()=>{
 const choice={agent:'claude',model:'opus',effort:'high'};
 assert.ok(sameChoice(choice,{...choice}));
 assert.ok(!sameChoice(choice,{...choice,effort:'low'}));
 assert.ok(sameChoice({...choice,effort:'cli'},{...choice,effort:''}));
 assert.equal(reasoningName('medium','ko'),'중간');
 assert.equal(reasoningName('xhigh','en'),'Very high');
});
