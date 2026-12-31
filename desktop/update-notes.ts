// GitHubProvider.computeReleaseNotes in electron-updater 6.8.11 returns Atom content (HTML).
// This creates text only; entities are decoded after stripping markup, never parsed again.
export function plainNotes(html:string):string{
 const entities:Record<string,string>={amp:'&',lt:'<',gt:'>',quot:'"',apos:"'",nbsp:' ',ndash:'–',mdash:'—',hellip:'…',bull:'•',copy:'©',reg:'®',trade:'™'};
 return html.replace(/<!--[\s\S]*?-->/g,'').replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi,'')
  .replace(/<(?:[^>"']|"[^"]*"|'[^']*')*>/g,tag=>{
   if(/^<li\b/i.test(tag))return '\n• ';if(/^<\/?(?:p|h[1-6]|ul|ol|blockquote|pre)\b/i.test(tag))return '\n\n';
   return /^<br\b|^<\/(?:li|div|tr)\b/i.test(tag)?'\n':'';
  }).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi,(all:string,key:string)=>{
   if(key[0]!=='#')return entities[key.toLowerCase()]??all;
   const n=key[1]?.toLowerCase()==='x'?parseInt(key.slice(2),16):Number(key.slice(1));return n>0&&n<=0x10ffff&&!(n>=0xd800&&n<=0xdfff)?String.fromCodePoint(n):'�';
  }).replace(/\r\n?/g,'\n').replace(/[ \t\f\v]+/g,' ').replace(/ *\n */g,'\n').replace(/\n{3,}/g,'\n\n').replace(/\n\n(?=• )/g,'\n').replace(/([^\n])\n(?=• )/,'$1\n\n').trim();
}
