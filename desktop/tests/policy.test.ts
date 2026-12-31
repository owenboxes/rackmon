import {test} from 'node:test';
import {strict as assert} from 'node:assert';
import {readFile} from 'node:fs/promises';
import {navigation,readyMessage} from '../policy.js';
test('only the exact local origin is navigable; external https is opened separately',()=>{
 const origin='http://127.0.0.1:4310';
 assert.equal(navigation(origin+'/chat',origin),'local');
 for(const url of ['http://localhost:4310','http://127.0.0.1:4311','file:///x','javascript:alert(1)','https://user:pass@example.com','invalid'])assert.equal(navigation(url,origin),'deny');
 assert.equal(navigation('https://example.com/',origin),'external');
});
test('readiness accepts only a loopback origin and never a session token',()=>{
 assert.equal(readyMessage('{"type":"ready","url":"http://127.0.0.1:12345"}'),'http://127.0.0.1:12345');
 for(const value of ['{}','bad','{"type":"ready","url":"https://example.com"}','{"type":"ready","url":"http://127.0.0.1:12345/?token=x"}'])assert.equal(readyMessage(value),null);
});
test('the window process shows no Notification: its first use writes a Start Menu shortcut, a test copy too',async()=>{
 assert.doesNotMatch(await readFile('main.ts','utf8'),/\bNotification\b/);
});
