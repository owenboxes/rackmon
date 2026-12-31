import {test} from 'node:test';
import assert from 'node:assert/strict';
import {startTeamView, writePref} from '../frontend/core/prefs.js';
import {level, waitingFor} from '../frontend/run/rack.js';
import type {GoalView, TaskView} from '../shared/app-api.js';

test('one device preference defaults to rack and survives unavailable storage', () => {
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const data = new Map<string, string>();
  try {
    Object.defineProperty(globalThis, 'localStorage', {configurable: true, value: {
      getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => data.set(key, value)}});
    assert.equal(startTeamView(), 'rack');
    writePref('team-view', 'graph');
    assert.equal(startTeamView(), 'graph');
    writePref('team-view', 'other');
    assert.equal(startTeamView(), 'rack');
    Object.defineProperty(globalThis, 'localStorage', {configurable: true, get() {throw new Error('denied');}});
    assert.equal(startTeamView(), 'rack');
  } finally {if (saved) Object.defineProperty(globalThis, 'localStorage', saved); else Reflect.deleteProperty(globalThis, 'localStorage');}
});

test('level bars require known usage and a positive finite limit', () => {
  assert.equal(level(3, 2), 1);
  assert.equal(level(1, 2), .5);
  for (const limit of [null, undefined, 0, -1, Infinity, NaN]) assert.equal(level(1, limit), null);
  for (const usage of [null, undefined, -1, Infinity, NaN]) assert.equal(level(usage, 2), null);
});

test('waiting dependencies name the team and task, never hide unresolved references', () => {
  const tasks = [{id: 'a', team: 'team:web', title: '화면', status: 'running'},
    {id: 'b', team: 'team:web', title: '검사', status: 'applied'}] as TaskView[];
  const goal = {tasks} as GoalView;
  assert.deepEqual(waitingFor({...tasks[0]!, after: ['b', 'missing', 'a']}, goal, new Map([['team:web', '화면 팀']])),
    ['missing', '화면 팀 · 화면']);
});
