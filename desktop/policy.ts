export const PICK_CHANNEL='agent-world:pick-folder';
export const THEME_CHANNEL='agent-world:set-theme';
export function navigation(value:string,origin:string):'local'|'external'|'deny'{
 try{const url=new URL(value);if(url.username||url.password)return 'deny';if(url.origin===origin&&url.protocol==='http:')return 'local';return url.protocol==='https:'?'external':'deny';}catch{return 'deny';}
}
export function readyMessage(line:string):string|null{
 try{const row=JSON.parse(line);if(row.type!=='ready'||typeof row.url!=='string')return null;const u=new URL(row.url);return u.protocol==='http:'&&u.hostname==='127.0.0.1'&&u.port&&u.href===u.origin+'/'?u.origin:null;}catch{return null;}
}
