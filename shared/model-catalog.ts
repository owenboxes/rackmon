// The list of local models shipped with the app (docs/specs/more-agents.md 2.3). Facts read on 2027-01-01.
// Order matters: it breaks ties between recommendations. Browser-safe.
// Sizes are all layers of the tag's manifest on registry.ollama.ai (the model and, for images, its vision part).
import type {CatalogModel, ModelUse} from './models.js';

const CHECKED = '2027-01-01';
type Text = {ko: string; en: string};
const t = (ko: string, en: string): Text => ({ko, en});
const LABELS: Record<string, Text> = {
  'MMLU-Pro': t('지식', 'Knowledge'),
  'LiveCodeBench v6': t('코딩 문제', 'Coding problems'),
  'GPQA Diamond': t('과학 추론', 'Science reasoning'),
  'SWE-bench Verified': t('코드 수정', 'Code fixing'),
  'SWE-bench Pro': t('어려운 코드 수정', 'Hard code fixing'),
  'Terminal-Bench 2.1': t('터미널 작업', 'Terminal tasks'),
};

type Entry = {id: string; use: ModelUse; gb?: number; bytes?: number; context: 128 | 256; maker: string; date: string; registered?: true; vision?: true;
  parameters: Text; korean: Text | null; license: [string, Text?]; summary: Text; scores: [test: string, value: string, by: string][];
  downloads: number; likes: number; hf: string; coding?: [passed: number, runs: number]};

const model = (e: Entry): CatalogModel => ({
  id: e.id, use: e.use, maker: e.maker, summary: e.summary, vision: !!e.vision,
  released: {date: e.date, basis: e.registered ? 'registered' : 'announced'},
  parameters: e.parameters, korean: e.korean, tools: true, context: e.context * 1024, bytes: e.bytes ?? Math.round(e.gb! * 1e9),
  license: {name: e.license[0], note: e.license[1] ?? null},
  scores: e.scores.map(([test, value, by]) => ({test, label: LABELS[test]!, value, by})),
  downloads: {count: e.downloads, readAt: CHECKED}, likes: {count: e.likes, readAt: CHECKED},
  huggingFace: e.hf, sources: [`https://ollama.com/library/${e.id}`, `https://huggingface.co/${e.hf}`], checkedAt: CHECKED,
  coding: e.coding ? {passed: e.coding[0], runs: e.coding[1]} : null,
});

const listed = t('지원 언어에 있음', 'Listed as a supported language');
const apache: [string] = ['Apache 2.0'];

export const MODEL_CATALOG: readonly CatalogModel[] = [
  model({id: 'qwen3.5:4b', use: 'summary', bytes: 3_324_173_757, context: 256, maker: 'Alibaba (Qwen)', date: '2026-02', vision: true,
    parameters: t('40억', '4B'), korean: t('201개 언어라고만 밝힘', 'Only says 201 languages'), license: apache,
    summary: t('요약과 분류, 간단한 대화에 맞는 작은 모델입니다. 이미지도 이해합니다.',
      'A small model for summary, triage, and light chat. It also understands images.'),
    scores: [['MMLU-Pro', '79.1', 'Qwen'], ['GPQA Diamond', '76.2', 'Qwen'], ['LiveCodeBench v6', '55.8', 'Qwen']],
    downloads: 32900000, likes: 1486, hf: 'Qwen/Qwen3.5-4B', coding: [4, 6]}),
  model({id: 'qwen3.5:9b', use: 'chat', gb: 6.55, context: 256, maker: 'Alibaba (Qwen)', date: '2026-02', vision: true,
    parameters: t('90억', '9B'), korean: t('201개 언어라고만 밝힘', 'Only says 201 languages'), license: apache,
    summary: t('여러 언어로 대화하고 이미지도 이해하는 범용 모델입니다.', 'A general model that chats in many languages and understands images.'),
    scores: [['MMLU-Pro', '82.5', 'Qwen'], ['GPQA Diamond', '81.7', 'Qwen'],
      ['SWE-bench Verified', '53.2', 'Ornith'], ['SWE-bench Verified', '60.0', 'Xiaomi']],
    downloads: 32900000, likes: 2647, hf: 'Qwen/Qwen3.5-9B', coding: [4, 6]}),
  model({id: 'ornith-1.5:9b', use: 'coding', gb: 6.55, context: 256, maker: 'Ornith', date: '2026-08-19', vision: true,
    parameters: t('90억', '9B'), korean: null, license: ['MIT'],
    summary: t('코드 수정과 도구 사용에 맞춘 모델입니다. 답하기 전에 생각하는 단계를 거칩니다.',
      'Made for code fixing and tool use. It thinks before it answers.'),
    scores: [['SWE-bench Verified', '70.6', 'Ornith'], ['Terminal-Bench 2.1', '46.2', 'Ornith'], ['GPQA Diamond', '86.4', 'Ornith']],
    downloads: 664500, likes: 630, hf: 'ornith-ai/Ornith-1.5-9B', coding: [6, 6]}),
  model({id: 'lfm3:1.7b', use: 'summary', gb: 1.1, context: 256, maker: 'Liquid AI', date: '2026-10-23', registered: true,
    parameters: t('17억', '1.7B'), korean: listed,
    license: ['LFM Open License v1.0', t('연 매출 1천만 달러를 넘는 회사는 상업 이용 제한',
      'Commercial use is limited for companies with over 10 million US dollars in yearly revenue')],
    summary: t('아주 작은 모델입니다. 만든 곳에서도 긴 코딩 작업과 복잡한 추론에는 권하지 않습니다.',
      'A very small model. Its maker does not recommend it for long coding work or complex reasoning.'),
    scores: [['GPQA Diamond', '63.4', 'Liquid AI'], ['SWE-bench Verified', '43.4', 'Liquid AI']],
    downloads: 230200, likes: 1586, hf: 'LiquidAI/LFM3-1.7B'}),
  model({id: 'granite4.2:3b', use: 'summary', gb: 2.24, context: 128, maker: 'IBM', date: '2026-08-25',
    parameters: t('37억', '3.7B'), korean: listed, license: apache,
    summary: t('작고 빠르며 도구 호출을 지원합니다. 다만 우리 한국어 확인 8개 중 2개만 통과해 요약과 분류 추천에서는 뺐습니다.',
      'Small and fast with tool support, but it passed only 2 of 8 of our Korean checks, so it is not recommended for summary and triage.'),
    scores: [['MMLU-Pro', '67.8', 'IBM'], ['LiveCodeBench v6', '69.7', 'IBM']],
    downloads: 480200, likes: 155, hf: 'ibm-granite/granite-4.2-3b', coding: [2, 6]}),
  model({id: 'gemma4:e4b', use: 'chat', gb: 6.58, context: 128, maker: 'Google DeepMind', date: '2026-03-31', vision: true,
    parameters: t('45억(실효)', '4.5B effective'), korean: t('140개 이상 언어라고만 밝힘', 'Only says over 140 languages'), license: apache,
    summary: t('개인 기기에서 쓰도록 만든 모델로 이미지를 이해합니다. 소리 입력은 Ollama에서 되는지 확인이 필요합니다.',
      'Made for personal devices and understands images. Audio input in Ollama is not confirmed.'),
    scores: [['MMLU-Pro', '69.4', 'Google'], ['LiveCodeBench v6', '52.0', 'Google'], ['GPQA Diamond', '58.6', 'Google']],
    downloads: 33000000, likes: 2220, hf: 'google/gemma-4-E4B-it'}),
  model({id: 'mimo-v2.6:9b', use: 'coding', gb: 6.55, context: 256, maker: 'Xiaomi', date: '2026-09-21', registered: true, vision: true,
    parameters: t('90억', '9B'), korean: null, license: ['MIT'],
    summary: t('Qwen3.5 9B를 바탕으로 코딩과 화면 보고 코드 만들기를 더 학습한 모델입니다.',
      'Based on Qwen3.5 9B, trained further on coding and on writing code from screenshots.'),
    scores: [['SWE-bench Verified', '61.1', 'Xiaomi'], ['Terminal-Bench 2.1', '37.1', 'Xiaomi']],
    downloads: 330000, likes: 720, hf: 'XiaomiMiMo/MiMo-V2.6-Distill-Qwen-9B'}),
  model({id: 'gpt-oss:20b', use: 'coding', gb: 13.79, context: 128, maker: 'OpenAI', date: '2025-08-05',
    parameters: t('210억 중 36억씩 사용', '21B, 3.6B active'), korean: t('주로 영어로 학습', 'Trained mostly on English'), license: apache,
    summary: t('추론과 도구 사용에 강하고 생각하는 정도를 세 단계로 고를 수 있습니다.',
      'Strong at reasoning and tool use, with three levels of thinking to choose from.'),
    scores: [['MMLU-Pro', '74.8', 'Qwen'], ['GPQA Diamond', '71.5', 'Qwen']],
    downloads: 17300000, likes: 5409, hf: 'openai/gpt-oss-20b'}),
  model({id: 'qwen3.8:27b', use: 'coding', gb: 17.74, context: 256, maker: 'Alibaba (Qwen)', date: '2026-08', vision: true,
    parameters: t('270억', '27B'), korean: null, license: apache,
    summary: t('코딩과 오래 걸리는 작업을 강화한 모델입니다. 이미지와 영상도 이해합니다.',
      'Strengthened for coding and long tasks. Also understands images and video.'),
    scores: [['GPQA Diamond', '89.2', 'Qwen'], ['SWE-bench Pro', '61.7', 'Qwen']],
    downloads: 9900000, likes: 21734, hf: 'Qwen/Qwen3.8-27B'}),
  model({id: 'gpt-oss:120b', use: 'coding', gb: 65.37, context: 128, maker: 'OpenAI', date: '2025-08-05',
    parameters: t('1,170억 중 51억씩 사용', '117B, 5.1B active'), korean: t('주로 영어로 학습', 'Trained mostly on English'), license: apache,
    summary: t('큰 추론 모델입니다. 일반 노트북에서는 돌리기 어렵습니다.', 'A large reasoning model. Hard to run on an ordinary laptop.'),
    scores: [['MMLU-Pro', '80.8', 'Qwen'], ['GPQA Diamond', '80.1', 'Qwen']],
    downloads: 17300000, likes: 5562, hf: 'openai/gpt-oss-120b'}),
];
