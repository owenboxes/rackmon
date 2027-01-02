import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MAX_GOAL_LENGTH, MAX_REASON_LENGTH, parseWorkHint, WORK_HINT_PREFIX } from '../shared/work-hint.js';

test('normal work hint at the end of a reply is extracted and stripped cleanly', () => {
  const raw = '이렇게 고치면 됩니다:\n\n```ts\nconst x = 1;\n```\n\n[[WORK_HINT:{"reason":"파일을 직접 수정해야 합니다","goal":"src/app.ts의 버그를 수정하고 테스트를 실행해 주세요."}]]';
  const parsed = parseWorkHint(raw);
  assert.deepEqual(parsed, {
    text: '이렇게 고치면 됩니다:\n\n```ts\nconst x = 1;\n```',
    hint: {
      reason: '파일을 직접 수정해야 합니다',
      goal: 'src/app.ts의 버그를 수정하고 테스트를 실행해 주세요.',
    },
  });
});

test('trailing whitespace and spaces around JSON are accepted', () => {
  const raw = '설명입니다.\n  [[WORK_HINT:  {"reason":"명령 실행 필요","goal":"npm test를 실행해 실패 원인을 고쳐 주세요."}  ]]  \n\n';
  const parsed = parseWorkHint(raw);
  assert.deepEqual(parsed, {
    text: '설명입니다.',
    hint: { reason: '명령 실행 필요', goal: 'npm test를 실행해 실패 원인을 고쳐 주세요.' },
  });
});

test('broken markers at the end produce no card and are hidden from displayed text', () => {
  for (const broken of [
    '설명입니다.\n[[WORK_HINT:{"reason":"끊김"',
    '설명입니다.\n[[WORK_HINT:not-json]]',
    '설명입니다.\n[[WORK_HINT:{"reason":"이유만 있음"}]]',
    '설명입니다.\n[[WORK_HINT:{"reason":"","goal":"비어 있음"}]]',
    '설명입니다.\n[[WORK_HINT:{"reason":"   ","goal":"목표"}]]',
    '설명입니다.\n[[WORK_HINT:{"reason":123,"goal":"목표"}]]',
    '설명입니다.\n[[WORK_HINT:["array"]]]',
  ]) {
    const parsed = parseWorkHint(broken);
    assert.equal(parsed.hint, null, broken);
    assert.equal(parsed.text, '설명입니다.', broken);
  }
});

test('marker-like text inside a code block with other content is kept untouched', () => {
  const closed = '예시 코드:\n```text\nconst example = 1;\n[[WORK_HINT:{"reason":"예시","goal":"코드 안"}]]\n```';
  assert.deepEqual(parseWorkHint(closed), { text: closed, hint: null });

  const unclosed = '예시 코드:\n```text\nconst example = 1;\n[[WORK_HINT:{"reason":"예시","goal":"닫히지 않은 코드 안"}]]';
  assert.deepEqual(parseWorkHint(unclosed), { text: unclosed, hint: null });
  assert.deepEqual(parseWorkHint(unclosed, { streaming: true }), { text: unclosed, hint: null });
});

test('inline marker at end of sentence, wrapped markers, and marker-only code block at end are extracted cleanly', () => {
  const json = '{"reason":"파일 수정 필요","goal":"src/app.ts를 고쳐 주세요."}';
  const expected = { reason: '파일 수정 필요', goal: 'src/app.ts를 고쳐 주세요.' };

  // Appended on the same line after the last sentence.
  assert.deepEqual(
    parseWorkHint(`이렇게 고치면 됩니다. [[WORK_HINT:${json}]]`),
    { text: '이렇게 고치면 됩니다.', hint: expected },
  );

  // Wrapped in backticks, bold, bullet list, or marker-only fenced code block.
  for (const wrapped of [
    `설명입니다.\n\`[[WORK_HINT:${json}]]\``,
    `설명입니다.\n**[[WORK_HINT:${json}]]**`,
    `설명입니다.\n- [[WORK_HINT:${json}]]`,
    `설명입니다.\n- **\`[[WORK_HINT:${json}]]\`**`,
    `설명입니다.\n\`\`\`\n[[WORK_HINT:${json}]]\n\`\`\``,
    `설명입니다.\n\`\`\`json\n[[WORK_HINT:${json}]]\n\`\`\``,
  ]) {
    assert.deepEqual(parseWorkHint(wrapped), { text: '설명입니다.', hint: expected }, wrapped);
  }
});

test('single valid marker followed by closing remarks hides only the marker line and still builds the card', () => {
  const json = '{"reason":"명령 실행 필요","goal":"npm test를 실행해 주세요."}';
  const raw = `테스트 실행 방법입니다.\n\n[[WORK_HINT:${json}]]\n\n추가로 궁금한 점이 있으면 말씀해 주세요.`;
  assert.deepEqual(parseWorkHint(raw), {
    text: '테스트 실행 방법입니다.\n\n추가로 궁금한 점이 있으면 말씀해 주세요.',
    hint: { reason: '명령 실행 필요', goal: 'npm test를 실행해 주세요.' },
  });

  // Multiple markers outside code blocks: no card, and all marker fragments are hidden.
  const two = `첫째.\n[[WORK_HINT:${json}]]\n둘째.\n[[WORK_HINT:${json}]]`;
  const parsedTwo = parseWorkHint(two);
  assert.equal(parsedTwo.hint, null);
  assert.ok(!parsedTwo.text.includes('WORK_HINT'));
  assert.equal(parsedTwo.text, '첫째.\n둘째.');
});

test('broken marker fragments and meta-disclaimers outside code blocks are hidden without creating a card', () => {
  // Broken marker in the middle of the reply (outside code block).
  const midBroken = '설명입니다.\n[[WORK_HINT:{"reason":"깨짐"\n다음 문장입니다.';
  assert.deepEqual(parseWorkHint(midBroken), { text: '설명입니다.\n다음 문장입니다.', hint: null });

  // Inline broken marker appended to a sentence keeps the sentence and hides the marker fragment.
  assert.deepEqual(parseWorkHint('설명입니다. [[WORK_HINT:{"reason":"끊김"'), { text: '설명입니다.', hint: null });

  // Meta-disclaimers saying the hint was not attached (like small local models emit on N3/N4).
  for (const disclaimer of [
    '예시 코드입니다.\n\n참고: 짧은 코드 예시이므로 [[WORK_HINT:...]]를 붙이지 않았습니다.',
    '오류 설명입니다.\n*(이 요청은 글로 끝나는 요청이므로 `[[WORK_HINT:...]]`는 생략합니다.)*',
    '오류 설명입니다.\n이 요청에는 WORK_HINT 표시를 붙이지 않습니다.',
    '번역 결과입니다.\n[[WORK_HINT:{"reason":"Work가 필요 없는 단순 번역 요청","goal":"번역문을 끝으로 대화 종료"}]]',
    '예시 함수입니다.\n[[WORK_HINT:{"reason":"짧은 예시 요청이므로 Work 불필요","goal":"JSON 표시 생략"}]]',
  ]) {
    const parsed = parseWorkHint(disclaimer);
    assert.equal(parsed.hint, null, disclaimer);
    assert.ok(!parsed.text.includes('WORK_HINT'), `leaked WORK_HINT in: ${parsed.text}`);
    assert.ok(!parsed.text.includes('붙이지') && !parsed.text.includes('생략'), `leaked disclaimer in: ${parsed.text}`);
  }
});

test('streaming hides prefixes across inline, wrapped, and marker-only code block shapes while keeping normal brackets after finish', () => {
  const json = '{"reason":"파일 수정","goal":"고쳐 주세요."}';
  for (const full of [
    `문장 끝. [[WORK_HINT:${json}]]`,
    `문장 끝.\n\`[[WORK_HINT:${json}]]\``,
    `문장 끝.\n**[[WORK_HINT:${json}]]**`,
    `문장 끝.\n- [[WORK_HINT:${json}]]`,
    `문장 끝.\n\`\`\`\n[[WORK_HINT:${json}]]\n\`\`\``,
  ]) {
    for (let len = 0; len <= full.length; len++) {
      const parsed = parseWorkHint(full.slice(0, len), { streaming: true });
      assert.equal(parsed.hint, null, `${full} @ ${len}`);
      assert.ok(!parsed.text.includes('WORK_HINT'), `WORK_HINT leaked at ${len}: ${parsed.text}`);
      assert.ok(!parsed.text.includes('['), `prefix flashed at ${len}: ${JSON.stringify(parsed.text)}`);
    }
  }
  // Normal wiki links and lone "[" stay visible once finished.
  assert.deepEqual(parseWorkHint('보통의 [[링크]]와 ['), { text: '보통의 [[링크]]와 [', hint: null });
  assert.deepEqual(parseWorkHint('보통의 [[링크]]', { streaming: true }), { text: '보통의 [[링크]]', hint: null });
});

test('every prefix while streaming hides half-arrived markers and never produces a card', () => {
  const body = '파일을 고치려면 이렇게 바꾸세요.';
  const marker = '[[WORK_HINT:{"reason":"파일 수정 필요","goal":"README.md를 수정해 주세요."}]]';
  const full = `${body}\n\n${marker}\n`;
  for (let len = 0; len <= full.length; len++) {
    const chunk = full.slice(0, len);
    const parsed = parseWorkHint(chunk, { streaming: true });
    assert.equal(parsed.hint, null, `streaming at len=${len} must not emit hint`);
    assert.ok(!parsed.text.includes('WORK_HINT'), `streaming at len=${len} leaked WORK_HINT: ${parsed.text}`);
    if (len >= body.length) {
      assert.ok(!parsed.text.includes('['), `streaming at len=${len} leaked partial prefix: ${JSON.stringify(parsed.text)}`);
    }
  }
  // Normal text ending with "[" is only hidden while streaming, and shown once finished.
  assert.equal(parseWorkHint('배열 시작\n[', { streaming: true }).text, '배열 시작');
  assert.equal(parseWorkHint('배열 시작\n[', { streaming: false }).text, '배열 시작\n[');
  assert.equal(parseWorkHint('배열 시작\n[1, 2]', { streaming: true }).text, '배열 시작\n[1, 2]');
});

test('overly long reason or goal produces no card and hides the marker line', () => {
  const longReason = `${WORK_HINT_PREFIX}${JSON.stringify({ reason: '가'.repeat(MAX_REASON_LENGTH + 1), goal: '목표' })}]]`;
  assert.deepEqual(parseWorkHint(`본문\n${longReason}`), { text: '본문', hint: null });

  const longGoal = `${WORK_HINT_PREFIX}${JSON.stringify({ reason: '이유', goal: '나'.repeat(MAX_GOAL_LENGTH + 1) })}]]`;
  assert.deepEqual(parseWorkHint(`본문\n${longGoal}`), { text: '본문', hint: null });

  const hugeBroken = `${WORK_HINT_PREFIX}${'x'.repeat(2000)}`;
  assert.deepEqual(parseWorkHint(`본문\n${hugeBroken}`), { text: '본문', hint: null });
});

test('HTML and URLs in reason or goal are preserved as plain text without interpretation', () => {
  const raw = '안내입니다.\n[[WORK_HINT:{"reason":"<b>파일 수정</b> https://evil.example","goal":"<img src=x onerror=alert(1)> 고치기"}]]';
  const parsed = parseWorkHint(raw);
  assert.deepEqual(parsed, {
    text: '안내입니다.',
    hint: {
      reason: '<b>파일 수정</b> https://evil.example',
      goal: '<img src=x onerror=alert(1)> 고치기',
    },
  });
});
