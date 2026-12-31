// One rule for the letter of an AI, wherever it is drawn.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {aiLetter} from '../frontend/core/ai.js';

test('Claude is C, Codex X, Antigravity A, and another AI its first letter', () => {
  // The usage rows say 'claude-code', the run and team pages 'claude'.
  assert.equal(aiLetter('claude-code', 'Claude'), 'C');
  assert.equal(aiLetter('claude', 'Claude'), 'C');
  assert.equal(aiLetter('codex', 'Codex'), 'X');
  assert.equal(aiLetter('antigravity', 'Antigravity'), 'A');
  assert.equal(aiLetter('gemini', ' gemini CLI'), 'G');
  assert.equal(aiLetter('local', '한글 AI'), '한');
  assert.equal(aiLetter('mistral'), 'M');
  assert.equal(aiLetter('constructor', 'Builder'), 'B');
});
