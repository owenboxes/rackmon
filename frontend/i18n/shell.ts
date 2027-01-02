// The frame, the search and the Work home.
import {dict} from './dict.js';

export const shellWords = dict({
  closeList: '목록 접기', openList: '목록 펼치기', back: '뒤로', forward: '앞으로', team: '팀 구성', work: '작업', where: '현재 위치',
  find: '찾기', findHint: '프로젝트, 작업, 대화 이름', found: '검색 결과', nothing: '찾는 것이 없습니다.', project: '프로젝트', chat: '대화',
  carried: '옮긴 내용은 프로젝트를 열면 새 작업 칸에 들어갑니다.',
  asking: '어떤 폴더에서 일할까요?', askingHint: '폴더를 고르면 프로젝트가 만들어져요.', folderTitle: '프로젝트 폴더', folderPath: '폴더 경로',
  projectName: '프로젝트 이름', newProject: '새 프로젝트', already: (name: string) => `이 폴더는 이미 '${name}' 프로젝트예요.`,
  open: (name: string) => `'${name}' 열기`, checkFolder: '폴더가 실제로 있는지 확인해 주세요.',
  waiting: '확인할 일', recentWorks: '최근 작업', recentProjects: '최근 프로젝트',
  unread: (name: string) => `'${name}'의 작업을 읽지 못했습니다.`, ais: 'AI 연결 상태',
  connected: '연결됨', signedOut: '로그인 필요', checking: '확인 중', unknown: '확인하지 못함', missing: '설치되지 않음',
}, {
  closeList: 'Hide list', openList: 'Show list', back: 'Back', forward: 'Forward', team: 'Team', work: 'Work item', where: 'Location',
  find: 'Search', findHint: 'Project, work or chat name', found: 'Results', nothing: 'Nothing found.', project: 'Project', chat: 'Chat',
  carried: 'This text goes into the new work box of the project you open.',
  asking: 'Which folder shall we work in?', askingHint: 'Choose a folder and the project is made from it.', folderTitle: 'Project folder', folderPath: 'Folder path',
  projectName: 'Project name', newProject: 'New project', already: name => `This folder is already the project “${name}”.`,
  open: name => `Open “${name}”`, checkFolder: 'Check that the folder exists.',
  waiting: 'Waiting for you', recentWorks: 'Recent works', recentProjects: 'Recent projects',
  unread: name => `Could not read the works of “${name}”.`, ais: 'AI connections',
  connected: 'connected', signedOut: 'sign-in needed', checking: 'checking', unknown: 'not confirmed', missing: 'not installed',
});
