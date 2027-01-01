// What the flow map draws for a work that is running: the ways it took and who is at work. The team screen gives
// neither; the work screen is to.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {AppContext, type App} from '../frontend/core/context.js';
import {FlowMap} from '../frontend/patch/flow-map.js';
import {addReview, easyWiring, emptyWiring, setUpper} from '../frontend/patch/logic.js';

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

const three = [...teams, {key: 'team:api', name: 'api', agents: [{key: 'role:api-1', name: 'api-1', coord: false}]}];
const KEYS = three.map(t => t.key);
const family = addReview(setUpper(emptyWiring(), KEYS, 'team:docs', 'team:web'), KEYS, ['team:api'],
  {name: '검토', agent: 'antigravity'}).wiring;

test('a review says how often it sends back, once, and a team below says whose it is', () => {
  const html = draw({wiring: family, teams: three});
  assert.equal(html.split('돌려보냄 2회').length, 2);
  assert.match(html, /web 아래/);
  assert.ok(count(html, 'back') > 0);
  assert.equal(count(html, 'passed') + count(html, 'working'), 0);
});

test('the way to a team below, a way back that was taken and a working review are marked', () => {
  const none = draw({wiring: family, teams: three, passed: []});
  const below = draw({wiring: family, teams: three, passed: [], reached: new Set(['team:docs'])});
  assert.ok(count(below, 'passed') > count(none, 'passed'), 'the way to the team below lights up once work reached it');
  const back = draw({wiring: family, teams: three, passed: [{module: 'review:1', branch: 'back'}]});
  assert.ok(withClass(back, 'back').some(x => x.split(' ').includes('passed')));
  assert.ok(!withClass(none, 'back').some(x => x.split(' ').includes('passed')));
  const busy = draw({wiring: family, teams: three, working: {reviews: new Set(['review:1'])}});
  assert.deepEqual(withClass(busy, 'working').map(x => x.split(' ').includes('review')), [true]);
});
