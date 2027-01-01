import type {AgentStatus, ErrorCode, GoalStatus, TaskStatus} from '../../shared/app-api.js';
import {dict} from './dict.js';

export const common = dict({
  chat: 'Chat', work: 'Work', models: '모델', settings: '설정', newChat: '+ 새 대화', newProject: '+ 새 프로젝트', recent: '최근 대화',
  pinned: '고정됨', projects: '프로젝트', save: '저장', cancel: '취소', close: '닫기', edit: '편집', view: '보기', remove: '삭제',
  rename: '이름 바꾸기', pin: '고정', unpin: '고정 해제', more: '더 보기', retry: '다시 시도', loading: '불러오는 중…',
  menu: (name: string) => `${name} 메뉴`, offline: '서버에 연결할 수 없습니다.', failed: '요청을 처리하지 못했습니다.',
  reconnecting: '연결이 끊겼습니다. 다시 연결하는 중입니다.', name: '이름', folder: '폴더', create: '만들기',
  folderHint: '폴더의 전체 경로를 적어 주세요.',
  chooseFolder: '폴더 선택', pickFailed: '폴더 선택 창을 열지 못했습니다. 경로를 직접 적어 주세요.',
  worktreeNote: '에이전트가 따로 일하는 작업 폴더(git worktree)는 앱이 만들므로 직접 준비하지 않아도 됩니다.', noProjects: '아직 프로젝트가 없습니다.', noChats: '아직 대화가 없습니다.',
  atLeast: (amount: string) => `${amount} 이상`, soon: '이 화면은 준비 중입니다.',
}, {
  chat: 'Chat', work: 'Work', models: 'Models', settings: 'Settings', newChat: '+ New chat', newProject: '+ New project', recent: 'Recent chats',
  pinned: 'Pinned', projects: 'Projects', save: 'Save', cancel: 'Cancel', close: 'Close', edit: 'Edit', view: 'View', remove: 'Delete',
  rename: 'Rename', pin: 'Pin', unpin: 'Unpin', more: 'Show more', retry: 'Try again', loading: 'Loading…',
  menu: name => `Menu for ${name}`, offline: 'Cannot reach the server.', failed: 'The request could not be completed.',
  reconnecting: 'Connection lost. Reconnecting.', name: 'Name', folder: 'Folder', create: 'Create',
  folderHint: 'Enter the full path of the folder.',
  chooseFolder: 'Choose folder', pickFailed: 'The folder dialog could not be opened. Type the path instead.',
  worktreeNote: 'The app makes the separate work folders (git worktrees) agents work in, so you do not set them up.', noProjects: 'No projects yet.', noChats: 'No chats yet.',
  atLeast: amount => `at least ${amount}`, soon: 'This screen is not ready yet.',
});

const ko: Record<ErrorCode, string> = {
  FORBIDDEN: '요청을 확인할 수 없습니다. 화면을 새로 고쳐 주세요.', INVALID: '입력한 내용을 확인해 주세요.', NOT_FOUND: '찾을 수 없습니다.',
  METHOD: '지원하지 않는 요청입니다.', CONTENT_TYPE: '지원하지 않는 요청 형식입니다.', TOO_LARGE: '보내는 내용이 너무 큽니다.',
  BUSY: '다른 작업이 진행 중입니다. 잠시 뒤 다시 시도하세요.', INTERNAL: '서버에서 요청을 처리하지 못했습니다.',
  TARGET_CHANGED: '대화 대상이 바뀌었습니다. 다시 시도하세요.', SESSION_RUNNING: '이 대화가 다른 곳에서 실행 중입니다.',
  NAME_CHANGED: '대화 이름이 이미 바뀌었습니다. 다시 확인하세요.', CONVERSATION_CHANGED: '대화 상태가 바뀌었습니다. 다시 확인하세요.',
  CONVERSATION_BUSY: '이 대화를 사용하고 있습니다. 중지한 뒤 다시 시도하세요.', CURRENT_SESSION: '지금 쓰는 대화에는 할 수 없습니다.',
  NOT_LINKABLE: '이 대화는 연결할 수 없습니다.', HEADER_EXISTS: '이미 연결된 대화가 있습니다.', READ_ONLY: '지금은 읽기만 할 수 있습니다.',
  NOT_OPEN: '열려 있지 않습니다.', EXTERNAL_CHANGE: '앱 밖에서 내용이 바뀌었습니다. 다시 여세요.', FILE_LIMIT: '저장 크기 한도를 넘었습니다.',
  WRITE_FAILED: '저장하지 못했습니다.', DUPLICATE: '이미 등록되어 있습니다.', LIMIT: '개수 한도에 도달했습니다.',
  ORG_INVALID: '팀 설정 내용을 확인하세요.', ORG_CONFLICT: '팀 설정이 그 사이에 바뀌었습니다. 다시 읽고 시도하세요.',
  ORG_MISSING: '팀을 먼저 구성하세요.', NOT_GIT: '변경 기록을 먼저 시작하세요.', GIT_READY: '이미 변경 기록이 있습니다.',
  NOT_HELD: '보관 중인 결과가 없습니다.', UNSAVED_FILES: '저장하지 않은 파일이 남아 있습니다.', NOT_RUNNING: '실행 중이 아닙니다.',
  NOT_RESUMABLE: '이어갈 수 없습니다.', DECISION_PENDING: '승인 결정을 먼저 해 주세요.', NO_APPROVAL: '승인을 기다리는 과제가 아닙니다.',
  HASH_MISMATCH: '보여 준 결과와 다릅니다. 다시 확인하세요.',
  IN_USE: '지금 팀이 쓰고 있는 모델입니다.', NO_SERVER: '모델 서버에 연결할 수 없습니다.', NO_SPACE: '남은 디스크 공간이 모자랍니다.',
};
export const errorWords = dict(ko, {
  FORBIDDEN: 'The request was refused. Reload the page.', INVALID: 'Check what you entered.', NOT_FOUND: 'Not found.',
  METHOD: 'This request is not supported.', CONTENT_TYPE: 'This request format is not supported.', TOO_LARGE: 'What you sent is too large.',
  BUSY: 'Something else is in progress. Try again shortly.', INTERNAL: 'The server could not complete the request.',
  TARGET_CHANGED: 'The chat target changed. Try again.', SESSION_RUNNING: 'This chat is running somewhere else.',
  NAME_CHANGED: 'The chat was already renamed. Check again.', CONVERSATION_CHANGED: 'The chat changed. Check again.',
  CONVERSATION_BUSY: 'This chat is in use. Stop it and try again.', CURRENT_SESSION: 'Not possible for the current chat.',
  NOT_LINKABLE: 'This chat cannot be linked.', HEADER_EXISTS: 'A chat is already linked.', READ_ONLY: 'Read only for now.',
  NOT_OPEN: 'It is not open.', EXTERNAL_CHANGE: 'It changed outside the app. Open it again.', FILE_LIMIT: 'The storage size limit is exceeded.',
  WRITE_FAILED: 'Could not save.', DUPLICATE: 'Already added.', LIMIT: 'The count limit is reached.',
  ORG_INVALID: 'Check the team settings.', ORG_CONFLICT: 'The team settings changed meanwhile. Reload and try again.',
  ORG_MISSING: 'Set up a team first.', NOT_GIT: 'Start change history first.', GIT_READY: 'Change history already exists.',
  NOT_HELD: 'There is no held result.', UNSAVED_FILES: 'Some files are still unsaved.', NOT_RUNNING: 'It is not running.',
  NOT_RESUMABLE: 'It cannot be resumed.', DECISION_PENDING: 'Decide the approval first.', NO_APPROVAL: 'This task is not waiting for approval.',
  HASH_MISMATCH: 'The result differs from the one shown. Check again.',
  IN_USE: 'A team is using this model.', NO_SERVER: 'Cannot reach the model server.', NO_SPACE: 'Not enough free disk space.',
});

const goals: Record<GoalStatus, string> = {planning: '계획 중', queued: '대기', running: '진행 중', waiting: '기다리는 중',
  'needs-user': '확인 필요', landing: '합치는 중', stopped: '멈춤', failed: '실패', unchecked: '끝남, 검사 안 함', done: '완료'};
export const goalWords = dict(goals, {planning: 'Planning', queued: 'Queued', running: 'Working', waiting: 'Waiting',
  'needs-user': 'Needs you', landing: 'Merging', stopped: 'Stopped', failed: 'Failed', unchecked: 'Finished, not checked', done: 'Done'});

const tasks: Record<TaskStatus, string> = {pending: '대기', queued: '대기', running: '진행 중', waiting: '기다리는 중', paused: '잠시 멈춤',
  'needs-user': '확인 필요', checked: '검사 통과', landing: '합치는 중', stopped: '멈춤', failed: '실패', blocked: '막힘',
  unchecked: '끝남, 검사 안 함', applied: '반영됨'};
export const taskWords = dict(tasks, {pending: 'Waiting to start', queued: 'Queued', running: 'Working', waiting: 'Waiting',
  paused: 'Paused', 'needs-user': 'Needs you', checked: 'Check passed', landing: 'Merging', stopped: 'Stopped', failed: 'Failed',
  blocked: 'Blocked', unchecked: 'Finished, not checked', applied: 'Applied'});

const agents: Record<AgentStatus, string> = {idle: '대기', working: '일하는 중', waiting: '기다리는 중', done: '끝남', stopped: '멈춤', failed: '실패'};
export const agentWords = dict(agents, {idle: 'Idle', working: 'Working', waiting: 'Waiting', done: 'Finished', stopped: 'Stopped', failed: 'Failed'});
