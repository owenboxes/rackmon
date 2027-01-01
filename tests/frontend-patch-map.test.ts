// What the flow map draws for a work that is running: the ways it took and who is at work. The team screen gives
// neither; the work screen is to.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {AppContext, type App} from '../frontend/core/context.js';
import {FlowMap} from '../frontend/patch/flow-map.js';
import {easyWiring} from '../frontend/patch/logic.js';

const teams = [
  {key: 'team:web', name: 'web', agents: [{key: 'role:web-lead', name: 'web-lead', coord: true}, {key: 'role:web-1', name: 'web-1', coord: false}]},
  {key: 'team:docs', name: 'docs', agents: [{key: 'role:docs-1', name: 'docs-1', coord: false}]},
];
const draw = (more: Partial<Parameters<typeof FlowMap>[0]> = {}) => renderToStaticMarkup(createElement(AppContext.Provider, {value: {lang: 'ko'} as App},
  createElement(FlowMap, {wiring: easyWiring('team:web', 'ko'), teams, vertical: false, touch: false, ...more})));
/** The classes of every element that has this one. */
const withClass = (html: string, name: string) => [...html.matchAll(/class="([^"]*)"/g)].map(m => m[1]!).filter(x => x.split(' ').includes(name));
const count = (html: string, name: string) => withClass(html, name).length;

test('without a running work nothing is drawn as taken or busy, and a map that only shows has no buttons', () => {
  const html = draw();
  assert.equal(count(html, 'passed') + count(html, 'working'), 0);
  assert.doesNotMatch(html, /<button/);
});

test('the ways that were taken are drawn over', () => {
  const taken = count(draw({passed: [{module: 'classify:difficulty', branch: 'easy'}]}), 'passed');
  assert.ok(taken > 0 && taken < count(draw(), 'fl-line'), `${taken}`);
});

test('a working team and a working agent are marked, also where the team works directly', () => {
  const html = draw({working: {teams: new Set(['team:web']), agents: new Set(['role:web-1'])}});
  const marked = withClass(html, 'working');
  assert.deepEqual(marked.map(x => x.split(' ').find(c => ['card', 'direct', 'fl-agent'].includes(c))).sort(), ['card', 'direct', 'fl-agent']);
});
