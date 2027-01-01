# RackMon

**Rack Monster** — a rack for your AI agents

RackMon(랙몬)은 Rack Monster의 줄임말로, Claude Code, Codex, Antigravity와 내 PC의 오픈 모델을 **한 조직처럼 일하게 하는 Windows·Mac 앱**입니다. 목표를 한 번 적으면 최상위 코디네이터가 과제로 나누고, 팀들이 동시에 일하고, 검사를 통과한 결과만 프로젝트에 합칩니다.

*RackMon is an app for Windows and Mac that runs Claude Code, Codex, Antigravity and open models on your own computer as one organisation: a top coordinator splits a goal into tasks, teams work in parallel, and only checked results are merged. The app is available in Korean and English.*

![Work 첫 화면: 확인할 일과 최근 작업](docs/images/work-home.png)

![프로젝트 화면: 맡긴 일과 확인이 필요한 일](docs/images/project.png)

| 팀 구성 | 작업 화면 |
|---|---|
| ![팀 구성 화면](docs/images/team-builder.png) | ![작업 화면](docs/images/work-graph.png) |

화면은 시험용 예시 데이터입니다.

## 할 수 있는 일

| 화면 | 내용 |
|---|---|
| Chat | AI 하나와 간단히 대화합니다. 파일을 고치거나 명령을 실행하지 않습니다. 내 PC의 모델과 나눈 대화는 PC 밖으로 나가지 않습니다 |
| Work | 프로젝트마다 목표를 맡깁니다. 여러 작업을 동시에 실행하고, 겹치는 작업은 기다리게 합니다 |
| 팀 구성 | 한 화면에서 일이 지나가는 흐름을 정합니다. 팀, 에이전트, 코디네이터, 아래 팀, 검토를 더하고, 칸을 누르면 모델과 추론 단계까지 바꿉니다. 흐름은 가로와 세로로 볼 수 있습니다 |
| 난이도로 나누기 | 쉬운 일은 에이전트 한 명이 바로, 어려운 일은 코디네이터가 나눠 맡깁니다. 작은 예제 한 벌에서 토큰을 42% 덜 썼습니다(쉬운 일 64%, 어려운 일 2%) |
| 검토 | 팀의 결과를 만든 쪽과 다른 AI나 모델이 보고, 모자라면 정한 횟수만큼 돌려보냅니다 |
| 작업 화면 | 같은 흐름에서 누가 무엇을 하는지, 어느 길로 왜 갔는지 보고, 원하는 에이전트에게 바로 지시합니다 |
| 오픈 모델 | 내 PC에 맞는 모델을 추천받아 Ollama로 받고, 팀 작업자나 Chat에서 씁니다 |
| 필요한 프로그램 | Docker Sandboxes와 Ollama가 있는지 확인하고, 없으면 버튼 하나로 설치하고 켭니다. Docker 로그인은 브라우저에서 직접 합니다 |
| 남은 사용량 | AI와 계정마다 5시간·주간 한도가 얼마나 남았는지 보여 줍니다 |
| 업데이트 | 새 버전이 나오면 알리고, 누르면 앱 안에서 받아 설치합니다. 에이전트 CLI는 동의하면 작업이 끝난 뒤 자동으로 업데이트합니다 |

## 설계에서 신경 쓴 점

- **결과를 만든 AI는 스스로 승인할 수 없습니다.** 승인은 결과의 해시에 묶여, 내용이 바뀌면 다시 받아야 합니다.
- **한도는 앱이 직접 적용합니다.** AI에게 지켜 달라고 부탁하는 방식이 아닙니다.
- **사용자의 파일을 덮어쓰지 않습니다.** 과제마다 작업 폴더를 나누고, 저장하지 않은 파일과 겹치면 결과를 보관합니다.
- **모르는 것을 성공으로 표시하지 않습니다.** 검사하지 않은 결과는 "검사 안 함"으로, 모르는 비용은 "모름"으로 보여 줍니다.
- **실패와 성공에서 교훈을 만들어** 관련 있는 다음 과제에 전달합니다.

팀은 두 가지 방식으로 실행합니다.

| 항목 | 컨테이너 팀 (Docker Sandboxes) | 컨테이너 없는 팀 (이 PC에서 바로) |
|---|---|---|
| 담당 밖 파일 | 막음 | 막지 못함. 합치기 전에 찾아 물어봄 |
| 시간 한도 | 적용 | 적용 |
| 토큰·비용 한도 | 적용 | 다음 차례를 막음. 한 차례 안에서는 넘을 수 있음 |
| 합치기 전 승인 | 있음 | 팀마다 선택 |
| PC의 다른 파일 | 샌드박스로 분리 | **보호하지 않음** |

## ⚠️ 먼저 읽어 주세요

- **컨테이너 없는 팀은 AI CLI를 권한 확인을 건너뛰는 옵션으로 실행합니다**(`--dangerously-skip-permissions`, `--dangerously-bypass-approvals-and-sandbox`). AI가 사용자 계정 권한으로 파일과 명령을 다룹니다. 중요한 파일이 있는 PC에서는 컨테이너 팀을 쓰세요.
- OpenCode와 Copilot, 로컬 모델은 컨테이너 없는 팀의 작업자로만 쓸 수 있고 비용 한도가 적용되지 않습니다. 작은 모델은 답과 코드가 자주 틀립니다.
- Chat에서 파일 쓰기는 막지만, Codex는 PC의 파일을 읽을 수 있습니다.
- Windows에서 개발했습니다. Mac 앱은 GitHub의 Mac 서버에서 빌드, 실행, 시험을 확인했지만, 실제 Mac에서 AI CLI와 컨테이너 팀을 돌려 본 적은 아직 없습니다(미검증).
- 설치 파일에는 서명이 없어 처음 실행할 때 경고가 나올 수 있습니다. Mac에서는 시스템 설정 → 개인정보 보호 및 보안에서 "그래도 열기"를 누릅니다. Mac은 새 버전을 알려 주기만 하고, 설치는 직접 합니다. 업데이트 파일은 해시로만 확인합니다.
- CLI 자동 업데이트에 동의하면 npm과 Docker Hub 등에서 새 버전을 확인하고, 각 CLI의 업데이트 명령을 실행합니다. 오픈 모델 화면을 열면 Hugging Face에서 좋아요 수를 읽습니다.
- 앱은 하루에 한 번 GitHub에서 새 버전이 있는지 확인합니다. 설정에서 끌 수 있고, 사용자나 PC를 구별하는 값은 보내지 않습니다.
- 알려진 약점은 [`docs/BUGS.md`](docs/BUGS.md)에 모두 적어 두었습니다.

## 시작하기

필요한 것: Windows 11 또는 macOS 14 이상, git, 로그인한 AI CLI(Claude Code, Codex, Antigravity 가운데 하나 이상). 오픈 모델을 쓰려면 Ollama가, 팀에서 쓰려면 OpenCode도 필요합니다. 컨테이너 팀을 쓰려면 Docker Sandboxes(`sbx`)와 빈 메모리 약 10GB(두 팀이면 약 14GB)가 더 필요합니다. 소스에서 실행하려면 Node.js 22.12 이상이 필요합니다.

```bash
npm ci
npm run build        # 화면 만들기
npm start            # http://127.0.0.1:4310
```

설치 파일은 [Releases](https://github.com/owenboxes/rackmon/releases)에서 받거나 직접 만들 수 있습니다. Windows에서는 관리자 권한 없이 설치되고, Node.js를 따로 설치하지 않아도 앱이 실행됩니다. 다만 Node.js가 없으면 AI의 5시간·주간 사용량은 표시되지 않습니다.

```bash
cd desktop
npm ci
npm run package      # Windows: Setup.exe, Mac: dmg (그 시스템에서 실행)
```

시험:

```bash
npm run typecheck
npm test
node scripts/ui-acceptance.mjs    # 실제 모델 시험. --yes가 없으면 예상 비용만 보여 줌
```

PC가 바쁘면 시간에 민감한 시험이 가끔 실패할 수 있습니다.

## 구조

| 폴더 | 내용 |
|---|---|
| `frontend/` | React 화면. 한국어와 영어, 휴대폰 폭까지 지원 |
| `backend/` | 로컬 서버, 코디네이터(`coordinator.ts`), 팀 실행(`agent-runner.ts`, `host-runner.ts`), 합치기(`landing.ts`), 승인, 감사, 교훈 |
| `shared/` | 화면과 서버가 함께 쓰는 API 형식, 조직 설정 검사, 사용량 계산 |
| `desktop/` | Electron 창, 알림 영역 실행, 설치 파일 |
| `docs/` | 결정, 명세, 실제 시험 결과, 알려진 약점 |

그림: [`docs/design/app-map.md`](docs/design/app-map.md) · 화면 명세: [`docs/specs/app-ui.md`](docs/specs/app-ui.md) · 결정과 이유: [`docs/DECISIONS.md`](docs/DECISIONS.md)

## 확인한 것과 확인하지 못한 것

가능하다고 짐작한 것과 실제로 시험한 것을 나눠 적습니다. 판정은 가능, 조건부, 불가, 미검증 네 가지만 쓰고, 조건부는 통과로 세지 않습니다. 전체 기록은 [`docs/FEASIBILITY.md`](docs/FEASIBILITY.md)에 있습니다.

## 개발에 쓴 상호 견제 하네스

이 앱은 여러 AI에게 과제를 나눠 맡겨 만들었습니다. 그때 쓴 도구가 `supervisor-poc/`입니다.

역할을 나눠 한 에이전트가 만들고, 검증하고, 승인하는 일을 혼자 하지 못하게 합니다.

| 역할 | 하는 일 | 하지 않는 일 |
|---|---|---|
| Claude Code (지휘) | 설계, 과제 분배, diff 리뷰, 승인 요청, 커밋 | 제품 코드 구현 |
| Codex (구현) | 허용된 파일만 수정 | git 쓰기, 자기 결과의 화면 검증 |
| AGY (검증) | 실제 동작 검증, QA 스크립트 | diff 리뷰, 담당 밖 수정 |
| 사용자 | 위험한 변경의 최종 결정 | |

```
과제 명세 → Codex 구현 → 스크립트 검사 → AGY 1차 검증 → Claude 리뷰 → 승인 → 커밋
                ↑____________ 결함·반려 시 재작업 (최대 2회) ____________|
```

`supervisor-poc/`가 강제하는 장치:

- **담당 범위(`owns`)**: 과제마다 수정 가능한 파일을 정하고 실행 전후를 비교합니다.
- **잠금과 병렬 제한**: Codex·AGY 줄을 나누고, 범위가 겹치는 과제는 함께 실행하지 않습니다.
- **자동 승인 조건**: 검사·AGY 검증 통과, 리뷰 Critical 0 / Important 0, 검증 뒤 파일 해시 불변일 때만 허용합니다.
- **자동 승인 금지**: 보안 핵심 파일, 운영 Supervisor 파일, 위험도 high 또는 미표시, 직접 작업, QA를 건너뛴 과제.
- **서명된 사용자 승인**: HMAC 서명 기록을 확인해야 수동 승인이 인정됩니다.
- **재작업 상한**: 2회를 넘으면 멈추고 사용자에게 묻습니다.
- **자기 수정 분리**: 에이전트는 `supervisor-poc/next/` 사본만 고치고, 운영본 교체는 사용자가 승인합니다.
- **역할 감사**: `audit.mjs`가 git 쓰기, 담당 밖 변경, 기록 누락 등을 기계로 점검합니다.

규칙 문서: [`OPERATING_RULES.md`](OPERATING_RULES.md), [`AGENTS.md`](AGENTS.md), [`CLAUDE.md`](CLAUDE.md)

```bash
node supervisor-poc/dispatch.mjs list
npm run test:supervisor
```

## 라이선스

[MIT](LICENSE) © owen
