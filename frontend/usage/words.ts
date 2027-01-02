import {dict} from '../i18n/dict.js';

export const words = dict({
  title: '남은 사용량', thisPc: '이 컴퓨터', account: (n: number) => `계정 ${n}`,
  fivehour: '5시간', weekly: '주간', signedOut: '연결 안 됨', inUse: '사용 중',
  other: '다른 모델', unknownUsage: '사용량 모름',
  accounts: (n: number) => `계정 ${n}개`, using: (account: string) => `${account} 사용 중`,
  refills: (time: string) => `${time}에 다시 채워짐`, showAll: (n: number) => `모두 보기 (${n}개 더)`,
  percent: (window: string, percent: number) => `${window} ${percent}% 남음`,
  unknownWindow: (window: string) => `${window} 모름`,
  blockedUntil: (time: string) => `한도로 멈춤, ${time}까지`, blocked: '한도로 멈춤, 풀리는 시각 모름',
  reset: (window: string, time: string) => `${window} 한도 ${time}에 다시 채워짐`,
  never: '사용량 모름 (아직 읽은 적 없음)', expired: '지난 값의 기간이 끝나 새로 읽기 전까지 모름',
  readAgo: (ago: string) => `${ago} 읽음`, failed: '지금은 새로 읽지 못했습니다.', close: '닫기',
}, {
  title: 'Usage left', thisPc: 'This computer', account: (n: number) => `Account ${n}`,
  fivehour: '5-hour', weekly: 'Weekly', signedOut: 'Signed out', inUse: 'In use',
  other: 'Other models', unknownUsage: 'Usage unknown',
  accounts: (n: number) => n === 1 ? '1 account' : `${n} accounts`, using: (account: string) => `${account} in use`,
  refills: (time: string) => `Refills ${time}`, showAll: (n: number) => `Show all (${n} more)`,
  percent: (window: string, percent: number) => `${window} ${percent}% left`,
  unknownWindow: (window: string) => `${window} unknown`,
  blockedUntil: (time: string) => `Blocked by a limit until ${time}`, blocked: 'Blocked by a limit, reset time unknown',
  reset: (window: string, time: string) => `${window} limit resets at ${time}`,
  never: 'Usage unknown (not read yet)', expired: 'The last reading ran out; unknown until read again',
  readAgo: (ago: string) => `Read ${ago}`, failed: 'Could not read it again just now.', close: 'Close',
});
