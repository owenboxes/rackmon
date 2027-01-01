// A small stand-in for Ollama, LM Studio and the Hugging Face model API on a random local port.
import {createServer, type ServerResponse} from 'node:http';
import {once} from 'node:events';

type Fake = {name: string; size: number; digest: string; capabilities?: string[]; context?: number; numCtx?: number;
  remote_model?: string; remote_host?: string};

export async function fakeOllama(models: Fake[] = []) {
  const state = {
    models, loaded: [] as {name: string; size: number; size_vram: number; context_length: number}[],
    calls: [] as {path: string; body: any}[],
    /** An open /api/pull. The test sends its progress lines and ends it. */
    pulls: [] as {name: string; res: ServerResponse; closed: boolean; send: (line: object) => void; finish: (model?: Partial<Fake>) => void}[],
    lm: null as null | object[], likes: 7,
    failChat: false, answers: true,
    /** An open streaming /api/chat. The test sends its lines and ends it. */
    chats: [] as {body: any; res: ServerResponse; closed: boolean; send: (line: object) => void; say: (content: string) => void;
      end: (reason?: string, counts?: [number, number]) => void}[],
    /** A refusal of a streaming chat before it starts. */
    refuseChat: null as null | ((body: any) => string | null),
  };
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined, path = req.url!;
    state.calls.push({path, body});
    const json = (value: unknown, status = 200) => {res.writeHead(status, {'Content-Type': 'application/json'}); res.end(JSON.stringify(value));};
    const find = (name: string) => state.models.find(m => m.name === name);
    if (path === '/api/version') return json({version: '0.40.26'});
    if (path === '/api/tags') return json({models: state.models.map(({name, size, digest, remote_model, remote_host}) => ({name, size, digest, remote_model, remote_host}))});
    if (path === '/api/ps') return json({models: state.loaded});
    if (path === '/api/show') {
      const model = find(body.model);
      if (!model) return json({error: 'not found'}, 404);
      return json({capabilities: model.capabilities ?? ['completion', 'tools'], model_info: {'x.context_length': model.context ?? 131072},
        parameters: model.numCtx ? `num_ctx    ${model.numCtx}` : '', remote_model: model.remote_model, remote_host: model.remote_host});
    }
    if (path === '/api/create') {
      const from = find(body.from)!;
      state.models = [...state.models.filter(m => m.name !== body.model), {...from, name: body.model, numCtx: body.parameters.num_ctx}];
      return json({status: 'success'});
    }
    if (path === '/api/generate') {
      const model = find(body.model);
      if (!model) return json({error: 'not found'}, 404);
      state.loaded = state.loaded.filter(m => m.name !== body.model);
      if (body.keep_alive !== 0) state.loaded.push({name: body.model, size: model.size * 2, size_vram: model.size, context_length: model.numCtx ?? 4096});
      return json({done: true});
    }
    if (path === '/api/chat') {
      if (state.failChat) return json({error: 'boom'}, 500);
      if (body.stream !== false) {
        const refused = state.refuseChat?.(body);
        if (refused) return json({error: refused}, 400);
        res.writeHead(200, {'Content-Type': 'application/x-ndjson'});
        res.flushHeaders();
        const send = (line: object) => {res.write(JSON.stringify(line) + '\n');};
        const chat = {body, res, closed: false, send, say: (content: string) => send({message: {role: 'assistant', content}, done: false}),
          end: (reason = 'stop', [input, output]: [number, number] = [20, 5]) => {
            send({message: {role: 'assistant', content: ''}, done: true, done_reason: reason, prompt_eval_count: input, eval_count: output});
            res.end();
          }};
        res.on('close', () => {chat.closed = true;});
        state.chats.push(chat);
        return;
      }
      const asked = body.messages[0].content as string;
      const calls = !body.tools ? undefined
        : asked.startsWith('src/app.ts') ? [{function: {name: 'read_file', arguments: {path: 'src/app.ts'}}}]
        : asked.startsWith('note.txt') ? [{function: {name: 'write_file', arguments: {path: 'note.txt', content: 'beta\n'}}}]
        : asked.startsWith('login') ? [{function: {name: 'run_test', arguments: {name: 'logout'}}}]
        : undefined;
      return json({message: {content: calls ? '' : '2', tool_calls: calls}, eval_count: 100, eval_duration: 2e9});
    }
    if (path === '/api/delete') {
      if (!find(body.model)) return json({error: 'not found'}, 404);
      state.models = state.models.filter(m => m.name !== body.model);
      return json({});
    }
    if (path === '/api/pull') {
      res.writeHead(200, {'Content-Type': 'application/x-ndjson'});
      res.flushHeaders();
      const pull = {name: body.model as string, res, closed: false,
        send: (line: object) => {res.write(JSON.stringify(line) + '\n');},
        finish: (model: Partial<Fake> = {}) => {
          state.models.push({name: body.model, size: 1000, digest: 'd-' + body.model, ...model});
          res.end(JSON.stringify({status: 'success'}) + '\n');
        }};
      res.on('close', () => {pull.closed = true;});
      state.pulls.push(pull);
      return;
    }
    if (path === '/api/v1/models') return state.lm ? json({models: state.lm}) : json({}, 404);
    if (path.startsWith('/hf/api/models/')) return json({likes: state.likes});
    json({error: 'not found'}, 404);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${(server.address() as {port: number}).port}`;
  return {state, url, close: async () => {server.closeAllConnections(); server.close(); await once(server, 'close');}};
}
