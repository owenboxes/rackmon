# RackMon

**Rack Monster** — a rack for your AI agents

한국어 | [English](README.en.md)

**[⬇ 다운로드](https://github.com/owenboxes/rackmon/releases/latest)** · **[업데이트 소식](https://github.com/owenboxes/rackmon/releases)**

RackMon(랙몬)은 Claude Code, Codex, Antigravity와 내 컴퓨터의 오픈 모델을 **한 팀처럼 일하게 하는 Windows·Mac 앱**입니다. 어떤 AI로 팀을 꾸릴지 직접 정하거나 준비된 구성에서 고릅니다. 목표를 적으면 코디네이터가 그 팀들에 일을 나눠 맡기고, 정해 둔 검토와 검사를 거친 결과를 프로젝트에 합칩니다.

| 팀 구성 | 작업 화면 |
|---|---|
| ![팀 구성 화면](docs/images/team-builder.png) | ![작업 화면](docs/images/work-graph.png) |

화면은 시험용 예시 데이터입니다.

## 할 수 있는 일

- **Chat**: AI 하나와 간단히 대화합니다.
- **Work**: 프로젝트에 목표를 맡기고 여러 작업을 동시에 진행합니다.
- **팀 구성**: 팀, 에이전트, 코디네이터, 검토를 원하는 흐름으로 연결합니다.
- **오픈 모델**: 내 컴퓨터에 맞는 모델을 받아 무료로 씁니다.
- **사용량**: AI 계정마다 남은 한도를 보여 줍니다.

## 설치 방법

| 컴퓨터 | 받을 파일 |
|---|---|
| Windows 11 | 이름이 `Setup.exe`로 끝나는 파일 |
| Mac, Apple 칩(M1 이후) | 이름이 `mac-arm64.dmg`로 끝나는 파일 |
| Mac, Intel | 이름이 `mac-x64.dmg`로 끝나는 파일 |

1. [다운로드 페이지](https://github.com/owenboxes/rackmon/releases/latest) 아래쪽의 **Assets**에서 파일을 받아 설치합니다. Mac은 RackMon을 **응용 프로그램** 폴더로 옮깁니다.
2. 처음 열 때 경고가 나오면 Windows는 **추가 정보 → 실행**, Mac은 **시스템 설정 → 개인정보 보호 및 보안 → 그래도 열기**를 누릅니다.
3. git과 AI 프로그램(Claude Code, Codex, Antigravity 가운데 하나 이상)을 설치하고 로그인해 둡니다.
4. 컨테이너 팀에 쓰는 Docker Sandboxes와 오픈 모델에 쓰는 Ollama는 필요할 때 앱에서 버튼으로 설치합니다.

Mac은 macOS 14 이상이 필요합니다. 컨테이너 팀을 쓰려면 빈 메모리가 약 10GB 필요합니다.

## 주의사항

- **컨테이너 없는 팀은 AI가 권한 확인 없이 내 컴퓨터의 파일과 명령을 다룹니다.** 중요한 파일이 있다면 컨테이너 팀을 쓰세요.
- 컨테이너 없는 팀은 RackMon에서 정한 토큰·비용 한도를 넘을 수 있습니다. Copilot은 쓴 비용을 알 수 없어 RackMon의 비용 한도가 적용되지 않으며, GitHub 요금제의 한도를 따릅니다. OpenCode는 내 컴퓨터의 모델로만 실행해 사용료가 없습니다.
- Chat은 파일을 고치지 않지만, Codex는 내 컴퓨터의 파일을 읽을 수 있습니다.
- 작은 오픈 모델은 답과 코드가 자주 틀립니다.
- 설치 파일에는 서명이 없습니다.
- Mac 앱은 GitHub의 Mac 서버에서 시험했습니다. 실제 Mac에서 AI 팀 작업은 아직 확인하지 않았습니다.
- 새 버전이 있는지 하루에 한 번 GitHub에서 확인합니다. 설정에서 끌 수 있고, 사용자나 컴퓨터를 구별하는 값은 보내지 않습니다.

---

[알려진 문제](docs/BUGS.md) · [변경 내역](CHANGELOG.md) · [개발 문서](docs/DEVELOPMENT.md) · [MIT 라이선스](LICENSE) © owen
