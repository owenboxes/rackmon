# RackMon

**Rack Monster** — a rack for your AI agents

[한국어](README.md) | English

**[⬇ Download](https://github.com/owenboxes/rackmon/releases/latest)** · **[What's new](https://github.com/owenboxes/rackmon/releases)**

RackMon is an **app for Windows and Mac that makes Claude Code, Codex, Antigravity and the open models on your own computer work as one team**. You decide which AIs make up your teams, or pick a ready-made setup. Then write down a goal: a coordinator splits the work among those teams, and the results are merged into your project after the reviews and checks you set. The app is available in Korean and English.

| Team setup | Work screen |
|---|---|
| ![Team setup screen](docs/images/team-builder.png) | ![Work screen](docs/images/work-graph.png) |

The screenshots show the Korean interface with sample data.

## What it does

- **Chat**: a simple conversation with one AI.
- **Work**: hand goals to a project and run several works at the same time.
- **Team setup**: connect teams, agents, coordinators and reviews in the flow you want.
- **Open models**: download models that fit your computer and use them for free.
- **Usage**: see how much of each AI account's limit is left.

## Install

| Computer | File to download |
|---|---|
| Windows 11 | the one ending in `Setup.exe` |
| Mac with Apple silicon (M1 or later) | the one ending in `mac-arm64.dmg` |
| Mac with Intel | the one ending in `mac-x64.dmg` |

1. Get the file from **Assets** at the bottom of the [download page](https://github.com/owenboxes/rackmon/releases/latest) and install it. On a Mac, move RackMon to the **Applications** folder.
2. If a warning appears the first time you open it, choose **More info → Run anyway** on Windows, or **System Settings → Privacy & Security → Open Anyway** on a Mac.
3. Install git and at least one AI program (Claude Code, Codex or Antigravity), and sign in to it.
4. Docker Sandboxes (for container teams) and Ollama (for open models) can be installed with a button in the app when you need them.

A Mac needs macOS 14 or later. Container teams need about 10 GB of free memory.

## Before you use it

- **In a team without a container, the AI uses files and commands on your computer without asking for permission.** If you have important files there, use a container team.
- A team without a container can go over the token and cost limits you set in RackMon. RackMon cannot see what Copilot spends, so its cost limit does not apply there; the limits of your GitHub plan do. OpenCode runs only with models on your own computer, so it has no usage fee.
- Chat does not change files, but Codex can read files on your computer.
- Small open models often get answers and code wrong.
- The installers are not signed.
- The Mac app was tested on GitHub's Mac servers. AI teams have not been tried on a real Mac yet.
- The app checks GitHub for a new version once a day. You can turn this off in the settings, and it sends nothing that identifies you or your computer.

---

[Known issues](docs/BUGS.md) · [Changelog](CHANGELOG.md) · [Developer guide](docs/DEVELOPMENT.md) (these three are in Korean) · [MIT License](LICENSE) © owen
