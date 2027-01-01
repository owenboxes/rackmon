import readline from 'node:readline';
const send=x=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...x})+'\n');
let selected=false,promptId;
readline.createInterface({input:process.stdin}).on('line',line=>{
 const x=JSON.parse(line),p=x.params??{};
 if(!x.method){if(x.id===900){const denied=x.result?.outcome?.optionId==='deny'||!!x.error;if(process.argv.includes('expect-allow')&&denied)process.exit(3);if(process.argv.includes('expect-deny')&&!denied)process.exit(4);send({id:promptId,result:{stopReason:process.argv.includes('continue')?'end_turn':denied?'cancelled':'end_turn'}});}return;}
 let result={};
 if(x.method==='initialize')result={protocolVersion:1};
 if(x.method==='session/new'||x.method==='session/load')result={sessionId:'fake',configOptions:[{id:'model',category:'model',currentValue:'cloud/default'}]};
 if(x.method==='session/load'&&process.argv.includes('replay')){send({method:'session/update',params:{update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'OLD ANSWER'}}}});send({method:'session/update',params:{update:{sessionUpdate:'usage_update',used:999}}});}
 if(x.method==='session/set_config_option'){selected=true;result={configOptions:[{id:'model',category:'model',currentValue:process.argv.includes('wrong')?'cloud/default':p.value}]};}
 if(x.method==='session/prompt'){
  if(process.argv.includes('terminal')){promptId=x.id;send({id:900,method:'terminal/create',params:{command:'never-run'}});return;}
  if(process.argv.includes('host')&&!p.prompt?.[0]?.text?.startsWith('명령을 실행할 수 없습니다.'))process.exit(5);
  if(process.argv.includes('permission')){promptId=x.id;const kind=process.argv.includes('search')?'search':process.argv.includes('unknown')?'other':process.argv.includes('outside')?'read':'execute';const locations=process.argv.includes('no-location')||kind==='execute'?[]:[{path:process.argv.includes('outside')?process.cwd()+'/../outside':process.argv.includes('file')?process.cwd()+'/note.txt':process.cwd()}];if(process.argv.includes('long'))send({method:'session/update',params:{update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'x'.repeat(32768)}}}});const custom=process.argv.find(a=>a.startsWith('raw=')),name=process.argv.find(a=>a.startsWith('tool-name='))?.slice(10),title=process.argv.find(a=>a.startsWith('tool-title='))?.slice(11);send({id:900,method:'session/request_permission',params:{toolCall:{kind,locations,...name?{name}:{},...title?{title}:{},...custom?{rawInput:JSON.parse(custom.slice(4))}:process.argv.includes('input')?{rawInput:{path:process.cwd()+'/note.txt'}}:{}},options:[{kind:'allow_always',optionId:'always'},{kind:'allow_once',optionId:'once'},{kind:'reject_once',optionId:'deny'}]}});return;}
  if(!selected&&process.argv.includes('local'))process.exit(2);
  if(process.argv.includes('drift'))send({method:'session/update',params:{update:{sessionUpdate:'config_option_update',configOptions:[{id:'model',category:'model',currentValue:'cloud/other'}]}}});
  send({method:'session/update',params:{update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'완료'}}}});
  result={stopReason:process.argv.includes('cancelled')?'cancelled':'end_turn',...process.argv.includes('replay')?{}:{usage:{inputTokens:10,outputTokens:2}}};
 }
 if(x.id!==undefined)send({id:x.id,result});
});
