export type AiChoice<A extends string = string> = {agent:A;model:string;effort:string};
const effortValue=(value:string)=>value==='cli'?'':value;
export const sameChoice=(a:AiChoice,b:AiChoice)=>a.agent===b.agent&&a.model===b.model&&effortValue(a.effort)===effortValue(b.effort);
export function reasoningName(value:string,lang:'ko'|'en') {
 const words:Record<string,string>=lang==='ko'?{'':'기본',cli:'기본',low:'낮음',medium:'중간',high:'높음',xhigh:'매우 높음',max:'최대'}:
  {'':'Default',cli:'Default',low:'Low',medium:'Medium',high:'High',xhigh:'Very high',max:'Max'};
 return words[value]??value;
}
