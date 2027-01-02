# 다른 컴퓨터에서 이어서 개발하기

새 컴퓨터(지금은 맥북)에서 개발을 이어받는 사람과 AI가 읽는 문서다. 이전 대화는 넘어오지 않으므로, 대화에만 있던 규칙과 요청을 여기에 모았다. 진행 상황이 바뀌면 3장과 4장을 고친다.

## 1. 준비 (사용자)

| 순서 | 할 일 |
|---|---|
| 1 | git과 Node.js 26을 설치한다. 화면 시험에는 Microsoft Edge도 필요하다 |
| 2 | Claude Code를 설치하고 로그인한다. Codex와 Antigravity도 쓸 것이면 같이 한다 |
| 3 | RackMon 최신 버전을 설치한다 (`https://github.com/owenboxes/rackmon/releases/latest`) |
| 4 | 터미널에서 아래를 실행한다 |

```bash
git clone https://github.com/owenboxes/rackmon.git
cd rackmon
npm ci && chmod +x node_modules/node-pty/prebuilds/darwin-*/spawn-helper
npm --prefix desktop ci
npm run typecheck
claude
```

5. Claude Code에 이렇게 말한다: **"docs/HANDOFF.md를 읽고 이어서 진행해줘"**

GitHub에 올리려면 `gh auth login`으로 로그인해 둔다. 컨테이너 팀까지 시험하려면 Docker Sandboxes(`sbx`)가 필요하며 RackMon의 설정 화면에서 설치할 수 있다.

## 2. 이어받는 AI가 지킬 것

`CLAUDE.md`, `AGENTS.md`, `OPERATING_RULES.md`가 먼저다. 아래는 사용자가 대화에서 정한 방식이다.

**말하기**
- 한국어로 쉽게 쓴다. 표를 쓰고, 결론을 먼저 쓴다. 작업자별 자세한 보고는 하지 않는다.
- 해 보지 않은 것은 미검증이라고 쓴다. 조건부를 통과로 말하지 않는다.
- 화면을 바꿨으면 공개하기 전에 실제 화면을 먼저 보여 준다.

**묻기**
- 기술적인 것은 직접 정하고 기록한다. 방향을 정하는 일만 묻는다(D-034).
- `main`에 올리기, 공개(릴리스), 설치된 앱 바꾸기, 되돌릴 수 없는 삭제, 권한과 한도 변경은 매번 묻는다. 한 번 받은 공개 승인을 다음 버전에 쓰지 않는다.
- `mac-test` 브랜치에 올려 자동 시험을 돌리는 것은 허락받았다. 올리기 전에 계정, 토큰, 개인 경로가 없는지 검사한다.

**만들기**
- 가능한지 먼저 실제로 시험하고 만든다. 근거는 `docs/FEASIBILITY.md`에 남긴다.
- 지휘하는 AI는 명세, 리뷰, 커밋, 문서를 맡고 제품 코드는 작업자에게 맡긴다. 리뷰는 과제마다 한 번이다. 비밀 유출, 파일 손실, 한도나 승인 우회, 실패를 성공으로 표시하는 문제만 바로 고치고 나머지는 `docs/BUGS.md`에 적는다(D-031, D-032).
- Codex는 기본 `gpt-6.1-sol`, 보안이 걸리거나 어려운 과제만 `gpt-6.3-astra`. Codex 작업자는 한 번에 하나(D-030). 실제 Claude로 확인할 때는 가장 작은 모델을 적게 쓴다.
- 첫 화면은 단순하게, 자세한 것은 눌렀을 때 보인다(D-037). 글은 한국어와 영어를 함께 넣는다(D-038). 모든 기능은 Windows와 Mac에서 되어야 한다.
- AI 로고는 저장소와 설치 파일에 넣지 않는다(D-059, D-082). API 키를 받거나 쓰지 않고, 각 CLI의 로그인을 쓴다.
- 설치된 RackMon과 그 자료를 시험에 쓰지 않는다. 시험은 임시 폴더와 버려지는 앱 이름으로 한다.

**랙몬으로 랙몬 개발하기** (사용자 요청으로 시작)
- 저장소를 따로 복사해(예: `rackmon-dev`) 원격을 지우고, 작업 브랜치를 만든 뒤 랙몬에 맡긴다. 모든 결과는 지휘하는 AI가 보고 승인해야 합쳐진다.

```bash
git clone --no-hardlinks . ../rackmon-dev && git -C ../rackmon-dev remote remove origin && git -C ../rackmon-dev switch -c rackmon/work
(cd ../rackmon-dev && npm ci)
node scripts/rackmon.mjs setup "$(cd ../rackmon-dev && pwd)"   # 프로젝트와 팀 만들기 (랙몬이 켜져 있어야 함)
node scripts/rackmon.mjs start 목표.txt tests/관련.test.ts      # 목표 맡기기
node scripts/rackmon.mjs see <목표> 600                        # 승인할 것이 생기거나 끝날 때까지 보기
node scripts/rackmon.mjs changes <목표> <과제>                  # 변경 보기. 첫 줄이 승인할 때 쓰는 값
node scripts/rackmon.mjs approve <목표> <과제> <값>
git fetch ../rackmon-dev rackmon/work && git merge --no-ff FETCH_HEAD   # 끝난 결과를 개발 저장소로
```

- `start`에 관련 시험 파일을 반드시 적는다. 적지 않으면 형식 검사만 하고 통과한다. 0.5.3에서 시험만 만들고 본 코드를 빠뜨린 결과가 그렇게 통과했고 리뷰에서 찾았다. 변경 보기에서 본 코드가 있는지도 확인한다.
- 랙몬이 쓰는 Codex 계정은 랙몬을 켤 때 정해진다. 로그인을 바꿨으면 랙몬을 다시 켠다. Orca 터미널에서 켜면 Orca의 계정을 물려받으므로 앱 아이콘으로 켠다.
- 팀 구성은 `scripts/rackmon-team.json`에 있다. 팀이 맡지 않은 파일을 고쳐야 하면 랙몬의 팀 화면에서 담당 폴더를 더한다.

## 3. 지금 상태

- 공개한 최신 버전은 **0.5.2**다.
- **0.5.3은 만들기와 자동 시험이 끝났고 공개 승인을 기다린다.**

| 0.5.3에 넣을 것 (모두 사용자 요청) | 상태 |
|---|---|
| Mac도 앱 안에서 받아 설치. 누르면 GitHub로 가지 않음 (D-081, E-41) | 끝남. 자동 시험 통과 |
| 자동 업데이트를 켜면 파일까지 받고, 다 받으면 "지금 업데이트 / 나중에" 박스 | 끝남. 자동 시험 통과 |
| Chat이 작업 폴더를 `agent-world/chat`으로 답하는 문제 | 끝남. 실제 Claude(Haiku)로도 확인. 영어로 물어도 한국어로 답할 수 있음 |
| Chat의 모델 상자를 왼쪽 아래에 고정 | 끝남. 자동 시험 통과 |
| 입력칸이 쓰는 만큼 위로 늘어나 모두 보이게 | 끝남. 자동 시험 통과 |
| Mac에서 사용량에 로고 표시 (D-082) | 끝남. 자동 시험 통과 |
| 오픈 모델 화면에서 Mac의 칩, GPU, 공유 메모리 확인 | 끝남. 자동 시험 통과 |
| 컨테이너 첫 준비 안내를 영어로도 (B-092) | 끝남. 자동 시험 통과 |

### 실제 Mac에서 확인할 것
자동 시험으로는 알 수 없어 미검증으로 남은 것이다. 확인하면 `docs/FEASIBILITY.md`에 적는다.
1. Claude, Codex, Antigravity 로그인과 사용량 표시
2. Chat에서 질문과 답
3. 컨테이너 없는 팀에 작은 일 맡기기, 도중에 정지하기
4. 작업 중인 Claude에게 `/context` 보내기 (`npx tsx scripts/live-commands.mts`로도 확인)
5. 컨테이너 팀 (`npx tsx scripts/live-commands.mts --container`)
6. 0.5.3 다음 버전이 나오면 앱 안 업데이트. 실제 Mac은 앱이 응용 프로그램 폴더를 바꾸는 것을 막을 수 있다(E-41)

## 4. 다음 할 일

아래는 모두 **시작하지 않았다.** 명세만 있다. 위에서부터 진행한다.

| 순서 | 할 일 | 명세 | 시작하기 전에 사용자에게 |
|---|---|---|---|
| 1 | AI 한 차례의 시간 한도를 늘리고 화면에서 바꾸기(B-094) | `docs/specs/next-fixes.md` 1장 | 기본값 45분과 3시간이 괜찮은지 |
| 2 | 기능 사전 | `docs/specs/glossary.md` | 만들지 여부 |
| 3 | **0.6.0** 역할 지시문 → 팀끼리 연결 → 추천 시험 → 팀 추천 | `docs/specs/team-design.md` | 그 문서의 Q1~Q3 |
| 4 | 다른 문제 고치기 | `docs/specs/next-fixes.md` 2장 | 없음 |
| 5 | **0.7.0** 외부 접속 | `docs/specs/remote-access.md` | 터널 프로그램의 설치와 연결은 따로 승인 |
| 6 | 나중에 | `docs/specs/later.md` | 그 문서의 "기다리는 중" |

시작할 때 1~3의 질문을 한 번에 묻는다. 답을 기다리는 동안 4를 진행할 수 있다.

## 5. 시험과 공개

- 전체 시험은 네 묶음으로 나눠 함께 돌리면 5분쯤 걸린다: `tests/coordinator.test.ts` / `*frontend*`를 뺀 나머지 / `tests/*frontend*.test.ts` / `npm run test:supervisor`.
- `mac-test` 브랜치에 올리면 GitHub가 Mac 앱(`macos`), Windows 설치 파일(`windows`), 프로그램 설치(`setup`)를 만들고 시험한다. Mac 서버가 모자라 시작도 못 하고 취소될 때가 있다. 그때는 실패한 것만 다시 돌린다.
- **Mac에서 할 수 없는 것:** 이전 Windows 버전 위에 설치하고 업데이트하는 시험(`desktop/tests/f28-install.ts`). Windows PC에서 해야 하며, 하지 못했으면 공개 글에 미검증으로 적는다.
- 공개 순서: 버전 올리기(`package.json`, `desktop/package.json`, 두 `package-lock.json`, `backend/acp-agent.ts`) → 전체 시험 → `mac-test`로 설치 파일 만들기 → 개인정보 검사 → 사용자 승인 → 초안 릴리스에 파일 올리기 → 올린 파일의 sha256 비교 → `main`과 태그 올리기 → 공개. 파일은 8개다: Windows 3개(`.exe`, `.blockmap`, `latest.yml`), Mac 4개(dmg와 zip, arm64와 x64), 두 Mac의 내용을 합친 `latest-mac.yml`.
- 모든 작업이 끝나면 `node scripts/worklog.mjs add`로 기록하고 `node scripts/records-check.mjs`로 확인한다.
