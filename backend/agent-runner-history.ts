import type {Sandbox} from './sandbox.js';
import {normalizeUsage, row, totalTokens} from '../shared/run-usage.mjs';
import {validateModelId} from '../shared/model-settings.mjs';
import {identifier, snapshot, type Measurement} from './agent-runner-cli.js';

// Filter in the guest as its ordinary user. Never copy a transcript to the host.
const scan = String.raw`
import json,pathlib,sys,os,stat
home=pathlib.Path.home()
for kind,folder in [('claude','.claude/projects'),('codex','.codex/sessions')]:
    for path in (home/folder).rglob('*.jsonl'):
        if path.is_symlink() or not stat.S_ISREG(path.stat().st_mode): continue
        sid=model=None
        with path.open('rb') as f:
            for line in f:
                try:
                    d=json.loads(line)
                    p=d.get('payload') or {}
                    if kind=='claude' and d.get('type')=='assistant':
                        m=d['message']
                        u=m['usage']
                        if m.get('model')=='<synthetic>': continue
                        fields=['input_tokens','output_tokens','cache_creation_input_tokens','cache_read_input_tokens']
                        usage={k:u.get(k) for k in fields}
                        usage['cache_creation']={k:v for k,v in (u.get('cache_creation') or {}).items() if k in ['ephemeral_5m_input_tokens','ephemeral_1h_input_tokens']}
                        source='sidechain' if d.get('isSidechain') is True or 'subagents' in path.parts else 'normal'
                        at=d.get('timestamp')
                        print(json.dumps([kind,d['sessionId'],m['model'],m['id'],usage,{'source':source,'at':at if isinstance(at,str) else None}]))
                    elif kind=='codex':
                        if d.get('type')=='session_meta': sid=p['id']
                        if d.get('type')=='turn_context': model=p['model']
                        if p.get('type')=='token_count' and sid and model and p.get('info'):
                            u=p['info']['total_token_usage']
                            print(json.dumps([kind,sid,model,None,{k:u.get(k) for k in ['input_tokens','cached_input_tokens','output_tokens']}]))
                except Exception: print('null')
`;

export type Historical = Measurement & {session: string;source?:'normal'|'sidechain';at?:number};
export type History = Historical[] & {partial?: boolean};
export async function readHistory(box: Pick<Sandbox, 'exec'>, name: string): Promise<History> {
  const child = box.exec(name, ['python3', '-I', '-']);
  const text = await new Promise<string>((resolve, reject) => {
    let result = '';
    const timer = setTimeout(() => {child.kill('SIGKILL'); reject();}, 15000);
    child.once('error', reject).once('close', code => {
      clearTimeout(timer);
      if (code === 0) resolve(result);
      else reject();
    });
    child.stdin.on('error', reject);
    child.stderr.on('error', reject).resume();
    child.stdout.setEncoding('utf8').on('error', reject).on('data', chunk => {
      if (result.length > 8*1024*1024) {child.kill('SIGKILL'); reject();}
      else result += chunk;
    });
    child.stdin.end(scan);
  });
  const history: History = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const [cli, session, model, id, data,meta] = JSON.parse(line);
      if (!identifier(session) || !validateModelId(cli, model).ok || /^sk-/i.test(model)) throw Error();
      if (cli === 'claude' && identifier(id)) {
        const usage = normalizeUsage('claude', [{id, model, usage: data}]);
        if (totalTokens(usage) === null) throw Error();
        const details=row(meta),at=typeof details.at==='string'?Date.parse(details.at):NaN;
        history.push({session, model, id, usage,...(details.source==='normal'||details.source==='sidechain'?{source:details.source}:{}),...(Number.isFinite(at)?{at}:{})});
      } else if (cli === 'codex') {
        const total = snapshot(row(data));
        history.push({session, model, id: 'c-'+total.input_tokens+'-'+total.output_tokens, total});
      } else throw Error();
    } catch {history.partial = true;}
  }
  return history;
}
