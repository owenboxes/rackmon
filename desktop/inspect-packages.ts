// Shared by inspect.ts (Windows) and inspect-mac.ts.
import {isBuiltin} from 'node:module';
import {parseAst} from 'rolldown/parseAst';
// Package names (not relative paths or Node's own modules, unless asked for) that a bundled file imports, requires or loads later.
export function packages(code:string,builtins=false){
 const found:string[]=[];
 const visit=(node:unknown)=>{
  if(!node||typeof node!=='object')return;
  const n=node as {type?:string;source?:{value?:unknown};callee?:{name?:string};arguments?:{value?:unknown}[]};
  const spec=/^(?:Import|Export)/.test(n.type??'')?n.source?.value:n.type==='CallExpression'&&n.callee?.name==='require'?n.arguments?.[0]?.value:undefined;
  if(typeof spec==='string'&&(builtins||!spec.startsWith('.')&&!isBuiltin(spec)))found.push(spec.split('/').slice(0,spec.startsWith('@')?2:1).join('/'));
  for(const child of Object.values(node))visit(child);
 };
 visit(parseAst(code));return found;
}
