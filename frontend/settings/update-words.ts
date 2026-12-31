import {dict} from '../i18n/dict.js';
export const updateWords=dict({
 title:'앱 업데이트',current:(v:string)=>`현재 버전 ${v}`,check:'업데이트 확인',automatic:'시작할 때와 하루에 한 번 업데이트 확인',
 available:(v:string)=>`새 버전 ${v}`,download:'업데이트 받기',restart:'다시 시작하고 업데이트',
 downloading:'업데이트를 받고 있어요.',checking:'업데이트를 확인하고 있어요.',installing:'작업을 마치고 업데이트를 준비하고 있어요.',
 notice:(v:string)=>`새 업데이트 ${v}`,requestFailed:'업데이트 요청을 처리하지 못했어요. 다시 시도해 주세요.',
 'no-update':'새 업데이트가 없어요.', 'check-failed':'업데이트를 확인하지 못했어요. 인터넷 연결과 출시 여부를 확인하고 다시 시도해 주세요.',
 'download-failed':'업데이트 파일을 받거나 확인하지 못했어요. 다시 받아 주세요.',
 'file-invalid':'업데이트 파일이 없거나 손상되어 삭제했어요. 실행 중인 작업은 계속돼요. 업데이트를 다시 받아 주세요.',
 'install-failed':'업데이트를 설치하지 못했어요. 앱을 다시 열고 시도해 주세요.', 'installed-only':'설치된 앱에서 업데이트를 확인할 수 있어요.',
},{
 title:'App updates',current:v=>`Current version ${v}`,check:'Check for updates',automatic:'Check at startup and once a day',
 available:v=>`New version ${v}`,download:'Download update',restart:'Restart and update',
 downloading:'Downloading the update.',checking:'Checking for updates.',installing:'Finishing work and preparing the update.',
 notice:v=>`Update available ${v}`,requestFailed:'The update request failed. Please try again.',
 'no-update':'No new update is available.', 'check-failed':'Could not check for updates. Check your connection and whether a release is available, then try again.',
 'download-failed':'Could not download or verify the update. Please download it again.',
 'file-invalid':'The update file was missing or damaged and has been removed. Your running works continue. Please download the update again.',
 'install-failed':'Could not install the update. Reopen the app and try again.', 'installed-only':'Updates are available in the installed app.',
});
