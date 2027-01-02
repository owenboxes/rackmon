// The one list of "/" commands and what a text box holds: a command, a command that cannot run now, or plain text.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {COMMANDS, commandIn, commandsFor, isEntry, matchCommands, type Command} from '../frontend/ui/commands.js';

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
