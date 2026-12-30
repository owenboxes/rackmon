# 현재 상태 (여기부터 읽기)

마지막 갱신: 2026-12-31

Agent World를 **계층형 멀티 에이전트 시스템**으로 완성해 포트폴리오에 싣는 작업이다. **1단계(0.2.0)를 마쳤고, 2단계를 진행 중이다.**

## 문서 안내

| 문서 | 내용 |
|---|---|
| `docs/STATUS.md` | 현재 상태와 다음 할 일 |
| `docs/DECISIONS.md` | 사용자가 정한 것, 아직 제안인 것, 바뀐 결정 |
| `docs/WORKLOG.md` | 작업별 기록. 최신이 맨 위 |
| `docs/CONTEXT_PROTOCOL.md` | 정보가 부족할 때 무엇을 찾아볼지 정하는 규칙 |
| `docs/specs/` | 개발 단계별 명세 |
| `docs/VERSIONING.md` | 버전 번호, 브랜치, 커밋 규칙. 변경 내역은 `CHANGELOG.md` |
| `docs/FEASIBILITY.md` | 실제로 시험한 결과와 판정, 발견된 코드 문제 |
| `artifacts/feasibility/` | 시험 코드와 원본 기록. git에 올라가지 않음 |

## 1단계 상태
명세는 `docs/specs/stage-1.md`, 태그는 `v0.2.0`이다. 과제 1-1~1-5의 구현과 리뷰가 끝났다. 설정은 검사만 하며, 한도와 승인을 실제로 적용하지는 않는다.

| 만든 것 | 쓰는 방법 |
|---|---|
| 조직 설정 검사와 저장 | `node scripts/org.mjs check\|apply\|show` |
| 실행 기록과 ROI 계산 | `backend/run-records.ts`. 화면은 5단계 |
| 교훈 저장소 | `node scripts/lessons.mjs` |
| 결정·근거·교훈의 연결 검사 | `node scripts/records-check.mjs` |

## 시험 상태
선행 시험 G-1~G-6을 마쳤다. 결과는 2단계 명세 1.1절과 `FEASIBILITY.md` E-18~E-22에 있다. 샌드박스 안의 Codex 계정 전환은 미검증이다.

## 다음 할 일
1. `feat/stage-2` 브랜치에서 2-1~2-7b를 커밋했다. 실제 Claude 팀과 Codex 팀의 동시 완료도 확인했다(E-24). `sessions`가 링크인 Codex 폴더에서는 모델 변경 뒤 세션을 이어 열지 못한다(E-23). 이 경우는 지원하지 않는다(D-031). 2-8(a~c)도 커밋했다.
2. `docs/specs/mvp.md`의 순서로 진행한다(승인 대기). M1(2-9a)과 M2가 진행 중이고 M3는 만들었다. 2-9b와 2-10은 MVP 뒤로 미룬다.
3. 앱 화면은 백엔드 기능을 먼저 만든 뒤 시작한다(사용자 결정, 순서는 D-012 유지). 팀 실행기와 조직 설정은 아직 명령으로만 쓸 수 있으므로, 화면 전에 `backend/server.ts`의 API로 연결하는 과제가 필요하다.
4. 3·4단계의 명세는 `docs/specs/mvp.md`로 합쳤다. 사용자 승인이 필요하다.

## 갱신 규칙
- 작업이 끝나면 `node scripts/worklog.mjs add`로 기록한다. 이 문서는 단계나 다음 할 일이 바뀔 때만 해당 줄을 고친다.
- 판정은 `가능 / 조건부 / 불가 / 미검증`만 쓴다. **조건부는 통과가 아니다.**
- 이 저장소는 공개되어 있다. 계정, 토큰, 개인 경로를 문서에 쓰지 않는다.
