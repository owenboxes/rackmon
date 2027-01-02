// The one list of "/" commands and what a text box holds: a command, a command that cannot run now, or plain text.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {COMMANDS, cliCommandsToList, commandIn, commandParts, commandsFor, hasSlashCommandName, isEntry, matchCommands, type Command} from '../frontend/ui/commands.js';

const chat = commandsFor('chat', ['new', 'model', 'work']), answering = commandsFor('chat', ['new', 'model', 'stop', 'work']);
const ids = (list: readonly Command[]) => list.map(command => command.id);

test('every screen has the common commands, and only what it can run now beside them', () => {
  assert.deepEqual(ids(chat), ['usage', 'models', 'settings', 'help', 'new', 'model', 'work']);
  assert.deepEqual(ids(answering), ['usage', 'models', 'settings', 'help', 'new', 'model', 'stop', 'work']);
  assert.deepEqual(ids(commandsFor('work', ['team'])), ['usage', 'models', 'settings', 'help', 'team']);
  assert.deepEqual(ids(commandsFor('work', ['team', 'stop', 'new'])), ['usage', 'models', 'settings', 'help', 'team', 'stop'],
    'a Chat command is not a Work command');
  assert.deepEqual(COMMANDS.map(c => `${c.name.ko} ${c.name.en}`), ['사용량 usage', '모델받기 models', '설정 settings', '도움말 help',
    '새대화 new', '모델 model', '멈춤 stop', '작업 work', '팀 team', '멈춤 stop']);
  assert.ok(COMMANDS.every(c => c.about.ko && c.about.en && ['common', 'screen'].includes(c.group)), 'the CLI group is empty for now');
});

test('the menu opens only when "/" is first, and narrows by Korean and English names and by the description', () => {
  assert.deepEqual(ids(matchCommands('/', chat, 'ko')), ids(chat));
  assert.deepEqual(ids(matchCommands('/모', chat, 'ko')), ['model', 'models']);
  assert.deepEqual(ids(matchCommands('/모델', chat, 'ko')), ['model', 'models'], 'the exact name comes first');
  assert.deepEqual(ids(matchCommands('/mo', chat, 'ko')), ['model', 'models'], 'the English name works in Korean');
  assert.deepEqual(ids(matchCommands('/MODEL', chat, 'en')), ['model', 'models']);
  assert.deepEqual(ids(matchCommands('/새대', chat, 'en')), ['new'], 'the Korean name works in English');
  assert.deepEqual(ids(matchCommands('/한도', chat, 'ko')), ['usage'], 'found by what it does');
  assert.deepEqual(ids(matchCommands('/answer', answering, 'en')), ['stop']);
  assert.deepEqual(matchCommands('/멈춤', chat, 'ko'), [], 'nothing is being answered, so stop is not there');
  for (const text of ['', 'hello', ' /help', '무엇/설정', '//', '/없는이름']) assert.deepEqual(matchCommands(text, chat, 'ko'), [], text);
});

test('paths, and text with a space after an unknown name, stay text', () => {
  for (const text of ['/home/me', '/home/me/notes.txt 를 봐줘', '/usr', '/etc/hosts', '/없는 명령', '/xyz abc', '/help me with this',
    '/new idea: a cache', '/모델 받기', '/stop the server please']) {
    assert.deepEqual(matchCommands(text, answering, 'ko'), [], text);
    assert.deepEqual(matchCommands(text, answering, 'en'), [], text);
    assert.equal(commandIn(text, answering), null, text);
    assert.equal(isEntry(text, answering, 'ko'), false, text);
  }
});

test('a whole command is one in either language; /work takes the text after it', () => {
  const run = (text: string, list = chat) => {const found = commandIn(text, list); return found && found !== 'unavailable'
    ? [found.command.id, found.rest] : found;};
  assert.deepEqual(run('/help'), ['help', '']);
  assert.deepEqual(run('/도움말  \n'), ['help', '']);
  assert.deepEqual(run('/New'), ['new', '']);
  assert.deepEqual(run('/work 로그인 버그를 고쳐\n두 번째 줄'), ['work', '로그인 버그를 고쳐\n두 번째 줄']);
  assert.deepEqual(run('/작업\n내용'), ['work', '내용']);
  assert.deepEqual(run('/작업'), ['work', '']);
  assert.deepEqual(ids(matchCommands('/작업 로그인 고쳐', chat, 'ko')), ['work'], 'the menu stays while its text is typed');
  assert.equal(run('/모'), null, 'half a name is not a command');
});

test('a command that cannot run now is neither run nor sent', () => {
  for (const text of ['/stop', '/멈춤', '/team', '/팀']) assert.equal(commandIn(text, chat), 'unavailable', text);
  for (const text of ['/new', '/새대화', '/model', '/작업 고쳐 줘']) assert.equal(commandIn(text, commandsFor('work', ['team'])), 'unavailable', text);
  assert.equal(isEntry('/stop', chat, 'ko'), true);
});

test('B-087: Korean initial consonants keep matching commands visible while typing', () => {
  assert.deepEqual(ids(matchCommands('/ㅅ', chat, 'ko')), ['settings', 'usage', 'new']);
  assert.deepEqual(ids(matchCommands('/ㅅㅈ', chat, 'ko')), ['settings']);
  assert.deepEqual(ids(matchCommands('/ㅁㄷ', chat, 'ko')), ['model', 'models']);
  assert.deepEqual(ids(matchCommands('/모델ㅂ', chat, 'ko')), ['models'], 'syllables plus trailing consonant');
  assert.deepEqual(ids(matchCommands('/상', chat, 'ko')), ['usage'], 'trailing jongseong split while typing 사용량');
  assert.deepEqual(ids(matchCommands('/ㅌ', commandsFor('work', ['team']), 'ko')), ['team']);
  assert.deepEqual(ids(matchCommands('/ㅅ', chat, 'en')), ['settings', 'usage', 'new'], 'works in English UI too');
  assert.equal(commandIn('/ㅅ', chat), null, 'chosung alone is not a complete command');
  assert.equal(isEntry('/ㅅ', chat, 'ko'), true);
});

test('CLI commands keep exact names, friendly builtin descriptions, custom hints, and lose collisions to RackMon', () => {
  const cli = cliCommandsToList([
    {name: 'context', about: 'CLI raw context text', hint: '', kind: 'builtin'},
    {name: 'compact', about: 'CLI raw compact text', hint: '[focus]', kind: 'builtin'},
    {name: 'code-review', about: 'CLI raw review text', hint: '[low|high]', kind: 'builtin'},
    {name: 'MySkill', about: 'Custom skill description', hint: '<target>', kind: 'custom'},
    {name: 'help', about: 'Collides with RackMon', hint: '', kind: 'builtin'},
    {name: 'TEAM', about: 'Case-insensitive collision', hint: '', kind: 'custom'},
    {name: '도움말', about: 'Korean collision', hint: '', kind: 'custom'},
    {name: 'model', about: 'Chat RackMon collision', hint: '', kind: 'builtin'},
    {name: 'MySkill', about: 'Duplicate ignored', hint: '', kind: 'custom'},
    {name: 'bad/name', about: 'Path-like name ignored', hint: '', kind: 'custom'},
  ]);
  assert.deepEqual(cli.map(c => c.cliName), ['context', 'compact', 'code-review', 'MySkill']);
  assert.equal(cli[0]!.about.ko, 'AI가 지금 기억하는 양 보기');
  assert.equal(cli[1]!.about.ko, '대화를 요약해 기억 공간 늘리기');
  assert.equal(cli[2]!.about.ko, '바뀐 코드 검토하기. 사용량이 큽니다');
  assert.ok(cli[0]!.about.en && cli[1]!.about.en && cli[2]!.about.en);
  assert.equal(cli[0]!.hint, undefined);
  assert.equal(cli[1]!.hint, '[focus]');
  assert.equal(cli[2]!.hint, '[low|high]');
  assert.equal(cli[3]!.about.ko, 'Custom skill description');
  assert.equal(cli[3]!.about.en, 'Custom skill description');
  assert.equal(cli[3]!.hint, '<target>');

  const workList = [...commandsFor('work', ['team', 'stop']), ...cli];
  assert.deepEqual(matchCommands('/mysk', workList, 'ko').map(c => c.cliName), ['MySkill']);
  const found = commandIn('/code-review low', workList);
  assert.ok(found && found !== 'unavailable');
  assert.equal(found.command.cliName, 'code-review');
  assert.equal(found.rest, 'low');
});

test('slash command names (with or without args) are distinguished from paths, plain text, and multiline CLI args', () => {
  for (const cmdLike of ['/login', '/theme', '/unknown', '/없는명령', '/plugin:cmd', '/login ', '/reveiw low', '/foo bar baz'])
    assert.equal(hasSlashCommandName(cmdLike), true, cmdLike);
  for (const plain of ['/home/user', '/home/user/notes.txt 를 봐줘', '/etc/hosts', '//comment', '/', ' /login', '일반 지시입니다'])
    assert.equal(hasSlashCommandName(plain), false, plain);
  assert.equal(commandParts('/compact one line')?.multiline, false);
  assert.equal(commandParts('/compact ')?.multiline, false);
  assert.equal(commandParts('/compact line1\nline2')?.multiline, true);
  assert.equal(commandParts('/compact\nline2')?.multiline, true);
});
