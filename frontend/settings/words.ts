import {dict} from '../i18n/dict.js';

export const words = dict({
  title: '설정', intro: '앱 전체에 쓰는 것만 있습니다. 팀, 한도, 승인은 각 프로젝트에서 바꿉니다.',
  language: '언어', appearance: '화면 색', system: '시스템 설정 따르기', dark: '어둡게', light: '밝게',
  accounts: '연결된 계정', limits: '사용 한도', refresh: '새로 읽기',
  authenticated: '로그인됨', loggedOut: '로그인 안 됨', unknown: '확인할 수 없음', unavailable: '설치되지 않음', checking: '확인 중…',
  signIn: '로그인', signingIn: '브라우저에서 로그인을 마쳐 주세요…', signOut: '로그아웃', check: '다시 확인',
  signOutTitle: (name: string) => `${name}에서 로그아웃할까요?`, signOutBody: '이 PC의 다른 도구에서도 로그아웃됩니다.',
  signOutGuide: '터미널에서 Antigravity CLI를 실행해 직접 로그아웃해 주세요.',
  busy: '이 AI의 다른 작업이 진행 중입니다. 끝난 뒤 다시 시도하세요.', notSignedIn: '로그인이 확인되지 않았습니다.',
  terminal: (name: string) => `${name} 로그인`, input: '입력', enter: 'Enter', up: '위로', down: '아래로',
  ended: '로그인 창이 끝났습니다.',
  fivehour: '5시간', weekly: '주간', used: (percent: number) => `${percent}% 사용`, resets: '초기화', stale: '오래된 값',
  noReading: '기록 없음', agyGemini: 'Antigravity (Gemini)', agyOther: 'Antigravity (그 밖의 모델)',
}, {
  title: 'Settings', intro: 'App-wide options only. Teams, limits and approval live in each project.',
  language: 'Language', appearance: 'Appearance', system: 'Follow system', dark: 'Dark', light: 'Light',
  accounts: 'Accounts', limits: 'Usage limits', refresh: 'Refresh',
  authenticated: 'Signed in', loggedOut: 'Not signed in', unknown: 'Cannot tell', unavailable: 'Not installed', checking: 'Checking…',
  signIn: 'Sign in', signingIn: 'Finish signing in in your browser…', signOut: 'Sign out', check: 'Check again',
  signOutTitle: name => `Sign out of ${name}?`, signOutBody: 'Other tools on this PC are signed out too.',
  signOutGuide: 'Run the Antigravity CLI in a terminal and sign out there.',
  busy: 'This AI is doing something else. Try again after it finishes.', notSignedIn: 'Sign-in was not confirmed.',
  terminal: name => `Sign in to ${name}`, input: 'Input', enter: 'Enter', up: 'Up', down: 'Down',
  ended: 'The sign-in window has ended.',
  fivehour: '5 hours', weekly: 'Weekly', used: percent => `${percent}% used`, resets: 'resets', stale: 'old reading',
  noReading: 'no reading', agyGemini: 'Antigravity (Gemini)', agyOther: 'Antigravity (other models)',
});
