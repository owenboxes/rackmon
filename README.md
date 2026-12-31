# Agent World (backend & harness)

Claude Code, Codex, Antigravity(AGY) 세 CLI 에이전트를 한 환경에서 운영하기 위한 **로컬 백엔드**와, 에이전트가 서로를 견제하도록 만든 **작업 하네스**입니다.

> 프런트엔드는 MVP 기준에 미치지 못해 이 저장소에 포함하지 않았습니다.

## ⚠️ 먼저 읽어 주세요

- 백엔드는 에이전트 CLI를 **권한 확인을 건너뛰는 옵션**으로 실행합니다(`--dangerously-skip-permissions`, `--dangerously-bypass-approvals-and-sandbox`, `backend/runtime.ts`). 에이전트는 사용자 계정 권한으로 파일과 명령을 다룰 수 있습니다. 격리된 환경에서, 잃어도 되는 작업 폴더로 시험하세요.
- 하네스의 검사는 보안 샌드박스가 아닙니다. 위반을 막거나 드러내는 절차이며, 악의적인 실행을 차단한다고 보장하지 않습니다.
- Windows에서 개발하고 시험했습니다. 다른 운영체제는 확인하지 않았습니다.
- **수동 승인·선택 화면이 없습니다.** 사용자 승인은 데스크톱 클라이언트가 서명 기록을 만드는 구조인데 그 클라이언트는 포함하지 않았습니다. 수동 승인이 필요한 흐름을 끝까지 쓰려면 직접 클라이언트를 구현해야 합니다.

## 백엔드 기능

| 영역 | 내용 | 주요 파일 |
|---|---|---|
| 로컬 서버 | `127.0.0.1` HTTP·SSE·WebSocket API, 요청 토큰 확인 | `backend/server.ts`, `workplace-api.ts` |
| CLI 실행 | 세 CLI 탐지, PTY 실행·종료, 책상·프로젝트 단위 관리 | `backend/runtime.ts`, `creation.ts` |
| 대화 | 헤더·개인 에이전트 대화, 세션 자동 교체, 대화 목록·지난 기록 | `header-chat.ts`, `desk-turn.ts`, `conversation-*.ts`, `session-history.ts` |
| Supervisor 연동 | 과제 상태·진행·대시보드, 승인·선택 기록 | `supervisor-*.ts`, `user-approval.ts`, `user-choice.ts` |
| 사용량 | 한도·토큰 집계, 작업 효율 비교 | `usage-*.ts`, `token-*.ts`, `task-performance.ts` |
| 상태 수집 | 실행 단위 훅·상태줄 | `hooks/` |

## 상호 견제 하네스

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

## 계층형 멀티 에이전트 (0.3.0)

목표를 한 번 적으면 최상위 코디네이터가 과제로 나누고, 팀들이 각자의 Docker Sandbox에서 동시에 일합니다. 새 샌드박스의 검사와 승인을 통과한 결과만 프로젝트에 반영합니다. **지금은 API만 있고 화면은 없습니다.**

| 기능 | 내용 |
|---|---|
| 목표 처리 | 계획, 계획 검사, 팀 배정, 결과 합치기, 재시작 뒤 이어가기 (`backend/coordinator.ts`, `goal-api.ts`) |
| 팀 실행 | 팀마다 샌드박스 하나, 하위 에이전트, 토큰·비용·시간 한도, 같은 세션으로 재개 (`backend/agent-runner.ts`) |
| 승인 | 결과를 만든 AI는 승인할 수 없고, 승인은 결과의 해시에 묶임 (`backend/approval-flow.ts`) |
| 실행 중 감사 | 반복, 담당 밖 변경, 금지된 명령을 찾아 멈춤 (`backend/auditor.ts`) |
| 계정 전환 | 사용자 본인의 Claude 계정 사이에서 같은 세션으로 전환. 기본값은 꺼짐 (`backend/account-switch.ts`) |
| 팀 설정 | 테넌트·팀·역할·한도·승인 단계를 JSON으로 정하고 잘못된 설정을 이유와 함께 거부 (`shared/org.mjs`, 예시 `config/org.example.json`) |
| 실행 기록과 ROI | 성공률, 성공 1건당 비용, 손익분기 시간을 계산. 모르는 값은 "모름"으로 표시 (`shared/run-usage.mjs`) |
| 교훈 | 근거가 있는 실패와 성공에서 교훈을 만들어 관련 과제에 전달 (`backend/lesson-flow.ts`) |

그림: [`docs/design/app-map.md`](docs/design/app-map.md) · API: [`docs/specs/mvp.md`](docs/specs/mvp.md) 3절 · 알려진 약점: [`docs/BUGS.md`](docs/BUGS.md)

목표 기능을 쓰려면 Windows, Docker Sandboxes(`sbx`), 등록된 계정, `data/org/org.json`이 필요합니다. 팀 두 개를 동시에 돌리려면 빈 메모리가 약 13.4GB 있어야 합니다. 앱은 git 커밋을 하지 않으므로 목표가 끝나면 직접 확인하고 커밋해야 다음 목표를 시작할 수 있습니다.

`node scripts/mvp-acceptance.mjs`는 실제 모델로 합격 시험 9개를 돌리는 도구입니다. `--yes`를 붙이지 않으면 예상 비용만 보여줍니다.

```bash
node scripts/org.mjs check config/org.example.json
node scripts/lessons.mjs index
node scripts/records-check.mjs
```

시험으로 확인한 것과 되지 않은 것은 [`docs/FEASIBILITY.md`](docs/FEASIBILITY.md)에, 결정과 이유는 [`docs/DECISIONS.md`](docs/DECISIONS.md)에 있습니다.

## 시작하기

Node.js 22.12 이상과, 사용할 CLI(Claude Code·Codex·AGY)의 설치·로그인이 필요합니다. 압축된 Codex 기록을 읽으려면 22.15 이상이 필요합니다.

```bash
npm ci
npm start            # http://127.0.0.1:4310 (API만 제공, 화면 없음)
npm run typecheck
npm test
npm run test:supervisor
```

Supervisor 명령:

```bash
node supervisor-poc/dispatch.mjs list
node supervisor-poc/dispatch.mjs check <spec.json>
node supervisor-poc/dispatch.mjs new <spec.json>
```

병렬 실행 시험 일부는 타이밍에 따라 간헐적으로 실패할 수 있습니다.

## 라이선스

[MIT](LICENSE) © owen
