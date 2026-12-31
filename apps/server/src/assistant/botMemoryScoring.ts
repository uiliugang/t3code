import {
  BOT_MEMORY_DETAIL_MAX_CHARS,
  BOT_MEMORY_HANDOFF_MAX_CHARS,
  BOT_MEMORY_PINNED_BUDGET_CHARS,
  BOT_MEMORY_SUMMARY_MAX_CHARS,
  type BotMemoryCompactItem,
  type BotMemoryItem,
  type BotMemoryKind,
  type BotMemoryPropagationPolicy,
  type BotMemoryScopeKind,
  type BotMemorySummarySnapshot,
  type BotMemoryTrust,
  type EnvironmentId,
  ThreadId,
  effectiveBotName,
} from "@t3tools/contracts";
import { threadLinkRefs } from "@t3tools/shared/threadLinks";

import { cjkSearchPairs } from "../orchestration-v2/messageSearchIndex.ts";

const MS_PER_DAY = 86_400_000;

const ASCII_TOKEN_RE = /[a-z0-9][a-z0-9_./:-]{0,63}/gi;
const CJK_RUN_RE =
  /[\u3041-\u3096\u309d-\u309f\u30a1-\u30fa\u30fc-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff]+/g;

const STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "that",
  "this",
  "from",
  "are",
  "was",
  "were",
  "have",
  "has",
  "had",
  "not",
  "but",
  "you",
  "your",
  "please",
  "can",
  "could",
  "would",
  "should",
  "about",
  "into",
  "onto",
  "when",
  "what",
  "how",
  "why",
  "where",
  "who",
  "which",
  "will",
  "shall",
  "may",
  "might",
  "did",
  "does",
  "do",
  "is",
  "in",
  "on",
  "at",
  "to",
  "of",
  "by",
  "as",
  "or",
  "an",
  "be",
  "been",
  "being",
  "my",
  "me",
  "we",
  "our",
  "they",
  "them",
  "their",
  "he",
  "she",
  "his",
  "her",
  "it",
  "its",
  "there",
  "here",
  "some",
  "any",
  "all",
  "very",
  "just",
  "also",
  "than",
  "then",
  "written",
  "thing",
  "things",
  "something",
  "anything",
  "really",
  "actually",
  "so",
  "if",
  "no",
  "up",
  "us",
  "am",
  "ok",
  "hi",
  "much",
  "many",
  "long",
  "every",
  "other",
  "such",
  "after",
  "before",
  "during",
  "between",
  "through",
  "under",
  "again",
  "once",
  "each",
  "both",
  "few",
  "more",
  "most",
  "own",
  "same",
  "too",
  "while",
  "whom",
  "whose",
  "already",
  "ever",
  "still",
  "yet",
  "however",
  "though",
  "although",
  "because",
  "since",
  "until",
  "whether",
  "over",
  "only",
  "even",
  "several",
  "various",
  "ha",
  "oh",
  "ah",
  "uh",
  "pm",
  "ll",
  "ve",
  "re",
  "em",
  "im",
  "vs",
]);

const GENERIC_QUERY_HYPERNYMS = new Set([
  "name",
  "names",
  "hobby",
  "hobbies",
  "pet",
  "pets",
  "city",
  "cities",
  "place",
  "places",
  "food",
  "foods",
  "drink",
  "drinks",
  "event",
  "events",
  "item",
  "items",
  "cost",
  "price",
  "time",
  "times",
  "date",
  "dates",
  "year",
  "years",
  "month",
  "months",
  "week",
  "weeks",
  "day",
  "days",
  "hour",
  "hours",
  "minute",
  "minutes",
  "count",
  "number",
  "total",
  "amount",
  "often",
  "first",
  "last",
  "best",
  "favorite",
  "favourite",
  "brand",
  "type",
  "kind",
  "model",
  "title",
  "color",
  "colour",
  "size",
  "age",
  "job",
  "work",
  "role",
  "goal",
  "plan",
  "rule",
  "issue",
  "problem",
  "error",
  "status",
  "summary",
  "detail",
  "reason",
  "result",
  "answer",
  "question",
  "movie",
  "book",
  "song",
  "game",
  "show",
  "store",
  "shop",
  "restaurant",
  "hotel",
  "trip",
  "gift",
  "party",
  "class",
  "course",
  "friend",
  "family",
  "person",
  "people",
  "activity",
  "sport",
  "vehicle",
  "instrument",
  "spend",
  "spent",
  "spending",
  "start",
  "started",
  "take",
  "took",
  "make",
  "made",
  "give",
  "gave",
  "get",
  "got",
  "use",
  "used",
  "using",
  "say",
  "said",
  "tell",
  "told",
  "ask",
  "asked",
  "mention",
  "mentioned",
  "recommend",
  "recommended",
  "suggest",
  "suggested",
  "prefer",
  "preferred",
  "like",
  "liked",
  "want",
  "wanted",
  "need",
  "needed",
  "know",
  "think",
  "see",
  "saw",
  "visit",
  "visited",
  "buy",
  "bought",
  "past",
  "recent",
  "recently",
  "different",
  "currently",
  "current",
  "usually",
  "typically",
  "help",
  "advice",
  "tips",
  "good",
  "new",
  "old",
  "two",
  "three",
  "four",
  "five",
  "one",
]);

const CJK_QUERY_NOISE_RE =
  /什么时候|有没有|有什么|是什么|怎么样|怎么办|为什么|有哪些|是不是|能不能|要不要|可以吗|需要吗|告诉我|我们|你们|他们|她们|它们|这个|那个|这些|那些|这里|那里|应该|可以|需要|时候|问题|方面|一下|一点|一些|请问|帮我|怎么|什么|如何|为何|是否|能否|可否|哪些|哪个|以及|或者|还是|吗|呢|啊|吧|的|了|着/g;

const CJK_SINGLE_STOPCHARS = new Set(
  Array.from(
    "在是有和与对把被给让从向到去来很太最更也都就才又再还不没会能要想说看做用这那我你他她它谁哪几多少个些点次里中上下前后",
  ),
);

const CJK_COMMON_CHAR_SET = new Set(
  Array.from(
    "的一是在不了有和人这中大为上个国我以要他时来用们生到作地于出就分对成会可主发年动同工也能下过子说产种面而方后多定行学法所民得经十三之进着等部度家电力里如水化高自二理起小物现实加量都两体制机当使点从业本去把性好应开它合还因由其些然前外天政四日那社义事平形相全表间样与关各重新线内数正心反你明看原又么利比或但质气第向道命此变条只没结解问意建月公无系军很情者最立代想已通并提直题党程展五果料象员革位入常文总次品式活设及管特件长求老头基资边流路级少图山统接知较将组见计别她手角期根论运农指几九区强放决西被干做必战先回则任取据处队南给色光门即保治北造百规热领七海口东导器压志世金增争济阶油思术极交受联什认六共权收证改清己美再采转更单风切打白教速花带安场身车例真务具万每目至达走积示议声报斗完类八离华名确才科张信马节话米整空元况今集温传土许步群广石记需段研界拉林律叫且究观越织装影算低持音众书布复容儿须际商非验连断深难近矿千周委素技备半办青省列习响约支般史感劳便团往酸历市克何除消构府称太准精值号率族维划选标写存候毛亲快效斯院查江型眼王按格养易置派层片始却专状育厂京识适属圆包火住调满县局照参红细引听该铁价严",
  ),
);

/**
 * Curated bilingual software-engineering concept groups for zero-embedding query expansion.
 * Terms in the same group expand as one concept unit (discounted vs. literal matches),
 * bridging English/Chinese terminology and common engineering paraphrases at <1ms / $0.
 */
const BILINGUAL_CONCEPT_GROUPS: ReadonlyArray<ReadonlyArray<string>> = [
  ["pr", "pull request", "merge request", "mr", "拉取请求"],
  ["commit", "commit message", "提交", "提交信息"],
  ["description", "body", "copy", "正文", "描述", "文案"],
  ["title", "heading", "标题"],
  ["review", "code review", "cr", "审查", "评审", "验收"],
  ["branch", "worktree", "分支", "工作树"],
  ["language", "locale", "chinese", "english", "语言", "中文", "简体中文", "英文", "翻译", "i18n"],
  ["package", "dependency", "dependencies", "pkg", "依赖", "包管理", "依赖包", "装包"],
  ["install", "安装", "装依赖"],
  ["lint", "format", "typecheck", "check", "校验", "检查", "静态检查"],
  ["build", "compile", "bundle", "构建", "编译", "打包"],
  ["test", "tests", "testing", "unittest", "spec", "e2e", "测试", "单测", "实测", "集成测试"],
  ["emulator", "simulator", "avd", "模拟器", "仿真器"],
  ["parallel", "concurrent", "concurrency", "serial", "exclusive", "并发", "并行", "串行", "独占"],
  ["browser", "playwright", "chromium", "preview", "浏览器"],
  ["mobile", "移动端"],
  [
    "minification",
    "minify",
    "obfuscation",
    "obfuscate",
    "shrink",
    "proguard",
    "r8",
    "混淆",
    "裁剪",
    "压缩",
  ],
  ["native", "jni", "ndk", "原生"],
  ["callback", "callbacks", "回调"],
  ["crash", "exception", "panic", "报错", "崩溃", "异常"],
  ["deploy", "deployment", "release", "rollout", "publish", "发布", "上线", "部署", "发版"],
  ["canary", "bluegreen", "blue-green", "rolling", "traffic", "切流", "灰度", "蓝绿", "滚动"],
  ["production", "prod", "线上", "生产"],
  ["restart", "reboot", "upgrade", "重启", "升级"],
  ["gateway", "proxy", "reverse", "forward", "port", "网关", "代理", "端口", "转发"],
  ["database", "db", "数据库"],
  [
    "idempotency",
    "idempotent",
    "dedupe",
    "duplicate",
    "retry",
    "幂等",
    "防重",
    "重复",
    "重试",
    "双扣",
  ],
  ["payment", "charge", "billing", "deduct", "支付", "扣款", "扣费"],
  ["ui", "frontend", "visual", "mockup", "chart", "界面", "前端", "视觉", "图表"],
  [
    "pitfall",
    "gotcha",
    "caveat",
    "rule",
    "convention",
    "gate",
    "避坑",
    "踩坑",
    "规范",
    "约定",
    "规则",
    "门禁",
    "禁止",
  ],
  ["secret", "token", "credential", "password", "apikey", "密钥", "凭据", "密码"],
];

const ASCII_CONSONANT_DOUBLE_RE = /([bcdfghjklmnpqrstvwxz])\1$/;
const CJK_CHAR_RE = /[\u3041-\u3096\u30a1-\u30fa\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/;

/** Conservative rule-based English stemmer for lexical & FTS5 trigram recall. */
function stemEnglishToken(token: string): string {
  if (token.length < 4 || !/^[a-z]+$/.test(token)) return token;
  if (token.endsWith("ification") && token.length >= 11) {
    return `${token.slice(0, -9)}ify`;
  }
  if (token.endsWith("ization") && token.length >= 9) {
    return `${token.slice(0, -7)}ize`;
  }
  if ((token.endsWith("ations") || token.endsWith("itions")) && token.length >= 9) {
    return token.slice(0, -5);
  }
  if ((token.endsWith("ation") || token.endsWith("ition")) && token.length >= 8) {
    return token.slice(0, -4);
  }
  if (token.endsWith("tions") && token.length >= 8) {
    return token.slice(0, -4);
  }
  if (token.endsWith("tion") && token.length >= 7) {
    return token.slice(0, -3);
  }
  if (token.endsWith("ments") && token.length >= 8) {
    return token.slice(0, -5);
  }
  if (token.endsWith("ment") && token.length >= 7) {
    return token.slice(0, -4);
  }
  if (token.endsWith("ies") && token.length >= 5) {
    return `${token.slice(0, -3)}y`;
  }
  if (token.endsWith("ied") && token.length >= 5) {
    return `${token.slice(0, -3)}y`;
  }
  if (token.endsWith("ing") && token.length >= 6) {
    const base = token.slice(0, -3);
    if (ASCII_CONSONANT_DOUBLE_RE.test(base)) {
      return base.slice(0, -1);
    }
    return base;
  }
  if (token.endsWith("ed") && token.length >= 5) {
    const base = token.slice(0, -2);
    if (ASCII_CONSONANT_DOUBLE_RE.test(base)) {
      return base.slice(0, -1);
    }
    return base;
  }
  if (token.endsWith("es") && token.length >= 5) {
    if (/(?:ch|sh|ss|x|z)es$/.test(token)) {
      return token.slice(0, -2);
    }
    return token.slice(0, -1);
  }
  if (token.endsWith("s") && !token.endsWith("ss") && !token.endsWith("us") && token.length >= 4) {
    return token.slice(0, -1);
  }
  return token;
}

function isAsciiWordChar(code: number): boolean {
  return (
    (code >= 97 && code <= 122) || // a-z
    (code >= 48 && code <= 57) // 0-9
  );
}

/** Strict ASCII word-boundary match for exact whole-word lookup (including composite code identifiers). */
function matchesExactAsciiToken(haystackLower: string, token: string): boolean {
  if (token.length === 0) return false;
  let fromIndex = 0;
  while (fromIndex <= haystackLower.length - token.length) {
    const found = haystackLower.indexOf(token, fromIndex);
    if (found < 0) return false;
    const leftOk = found === 0 || !isAsciiWordChar(haystackLower.charCodeAt(found - 1));
    const end = found + token.length;
    const rightOk = end >= haystackLower.length || !isAsciiWordChar(haystackLower.charCodeAt(end));
    if (leftOk && rightOk) return true;
    fromIndex = found + 1;
  }
  return false;
}

interface TextAsciiLexicon {
  readonly lower: string;
  readonly words: ReadonlySet<string>;
  readonly stems: ReadonlySet<string>;
}

const ASCII_SIMPLE_WORD_RE = /[a-z0-9]+/g;

function buildTextAsciiLexicon(textLower: string): TextAsciiLexicon {
  const words = new Set<string>();
  const stems = new Set<string>();
  for (const match of textLower.matchAll(ASCII_SIMPLE_WORD_RE)) {
    const word = match[0];
    words.add(word);
    if (word.length >= 4) {
      const stem = stemEnglishToken(word);
      if (stem.length >= 4) stems.add(stem);
    }
  }
  return { lower: textLower, words, stems };
}

function isPluralPair(token: string, words: ReadonlySet<string>): boolean {
  if (token.length < 4) return false;
  if (words.has(`${token}s`) || words.has(`${token}es`)) return true;
  if (token.endsWith("y") && words.has(`${token.slice(0, -1)}ies`)) return true;
  if (token.endsWith("ies") && token.length >= 5 && words.has(`${token.slice(0, -3)}y`)) {
    return true;
  }
  if (token.endsWith("es") && /(?:ch|sh|ss|x|z)es$/.test(token) && words.has(token.slice(0, -2))) {
    return true;
  }
  if (
    token.endsWith("s") &&
    !token.endsWith("ss") &&
    !token.endsWith("us") &&
    words.has(token.slice(0, -1))
  ) {
    return true;
  }
  return false;
}

/**
 * Scores an ASCII token against a text lexicon with strict right boundaries:
 * exact whole-word = 1.0, plural = 0.90, shared morphological stem = 0.72,
 * unrelated prefix (e.g. `java` vs `javascript`, `name` vs `namely`) = 0.
 */
function matchAsciiTokenStrength(lexicon: TextAsciiLexicon, token: string, stem?: string): number {
  if (token.length === 0) return 0;
  if (/[/:_.-]/.test(token)) {
    if (matchesExactAsciiToken(lexicon.lower, token)) return 1.0;
    const subParts = token
      .split(/[/:_.-]+/)
      .filter((part) => part.length >= 2 && !STOPWORDS.has(part));
    if (subParts.length <= 1) return 0;
    let totalStrength = 0;
    for (const part of subParts) {
      totalStrength += matchAsciiTokenStrength(lexicon, part);
    }
    return totalStrength > 0 ? (totalStrength / subParts.length) * 0.75 : 0;
  }
  if (lexicon.words.has(token)) return 1.0;
  if (token.length <= 3) return 0;
  if (isPluralPair(token, lexicon.words)) return 0.9;
  const effectiveStem = stem ?? stemEnglishToken(token);
  if (effectiveStem.length >= 4 && lexicon.stems.has(effectiveStem)) {
    return 0.72;
  }
  return 0;
}

function matchesTermInLexicon(lexicon: TextAsciiLexicon, term: string): number {
  if (CJK_CHAR_RE.test(term)) {
    return lexicon.lower.includes(term) ? 1.0 : 0;
  }
  if (term.includes(" ")) {
    return lexicon.lower.includes(term) ? 1.0 : 0;
  }
  return matchAsciiTokenStrength(lexicon, term);
}

const SECRET_PATTERNS: ReadonlyArray<{ readonly pattern: RegExp; readonly replacement: string }> = [
  { pattern: /\bsk-[A-Za-z0-9_-]{20,}\b/g, replacement: "[REDACTED_API_KEY]" },
  { pattern: /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/g, replacement: "[REDACTED_GH_TOKEN]" },
  { pattern: /\bAKIA[0-9A-Z]{16}\b/g, replacement: "[REDACTED_AWS_KEY]" },
  { pattern: /\bxox[baprs]-[0-9A-Za-z-]{4,}\b/g, replacement: "[REDACTED_SLACK_TOKEN]" },
  { pattern: /\bglpat-[0-9A-Za-z_-]{6,}\b/g, replacement: "[REDACTED_GITLAB_TOKEN]" },
  { pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g, replacement: "[REDACTED_GOOGLE_API_KEY]" },
  { pattern: /\bBearer\s+[A-Za-z0-9._-]{20,}\b/gi, replacement: "Bearer [REDACTED]" },
  {
    pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    replacement: "[REDACTED_JWT]",
  },
  {
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replacement: "[REDACTED_PRIVATE_KEY]",
  },
  {
    pattern:
      /\b(password|passwd|secret|api[_-]?key|access[_-]?token)\s*[:=]\s*["'`]?([^\s"'`]{8,})["'`]?/gi,
    replacement: "$1=[REDACTED]",
  },
  {
    pattern:
      /(密码|口令|密钥|秘钥|令牌|私钥)(\s*(?:是|为|[:：=])\s*)(?!\[REDACTED)["'`「『]?([^\s\u3000-\u9fff\uff00-\uffef"'`「」『』]{6,})["'`」』]?/g,
    replacement: "$1$2[REDACTED]",
  },
];

const HIGH_CONFIDENCE_EXPLICIT_CAPTURE_RE =
  /(记住|切记|以后|一律|请用|统一用|改用|别再用|不要再用|remember|always|never|from\s+now\s+on)/i;

const CAPTURE_SIGNAL_RE =
  /(记住|以后|每次|默认|不要|别再|禁止|必须|务必|优先|规范|约定|习惯|偏好|喜欢|原则|风格|踩坑|教训|切记|避免|(?:统一|以后|默认|全部|已经|已)改成|改用|换成|统一用|统一|一律|都用|全用|迁到|迁移到|切到|切换到|升级到|降级到|部署在|运行在|跑在.{0,12}端口|监听.{0,8}端口|端口(?:是|为|改成|换到)|固定(?:在|用|每周|每天)|平时(?:用|都)|日常(?:用|都)|尽量(?:用|保持|简短|简洁)|注意(?!保暖|休息|身体|安全|防晒|防寒|饮食|天气)|remember|always|never|prefer|avoid|convention|rule|default|from\s+now\s+on|instead\s+of|don't|do\s+not|must|pitfall|lesson|gotcha|migrated\s+to|switched\s+to|moved\s+to|upgraded\s+to|runs?\s+on\s+port|listening\s+on\s+port|i\s+like\b|i\s+prefer\b|i\s+usually\b|we\s+use\b|our\s+convention|strictly\s+use)/i;

const ONE_OFF_EDIT_COMMAND_RE =
  /^(?:帮我|麻烦|请)?把(?:这|那|当前|上面|下面|此).{0,24}(?:改成|换成|改为|重命名为)/;

const TEMPORARY_INSTRUCTION_RE =
  /(?:这次先|本次先|这一次先|先临时|临时先|仅这一次|就这一次|仅限本次|这次就|今天先|临时跳过|暂时先|先暂且|本次仅)|\b(?:just\s+for\s+today|just\s+this\s+once|only\s+this\s+time|for\s+this\s+quick\s+draft|for\s+now\s+only|temporarily\s+(?:skip|use|disable)|one-?off\s+(?:only|draft|test)|quick\s+draft\s+only)\b/i;

const STANDING_OVERRIDE_RE =
  /(?:以后|永远|始终|长期|每次|一律|from\s+now\s+on|permanently|going\s+forward)/i;

const GENERIC_QA_USER_RE =
  /^(?:(?:why|how|what|when|where|does|do|is|are|can|should|could)\b|为什么|为何|怎么|如何|请问|请解释|解释一下|什么是|区别是什么)/i;

const PERSONAL_OR_PROJECT_ANCHOR_RE =
  /(?:我们|咱们|我|本机|本地|这个仓库|这个项目|该仓库|该项目|以后|记住|切记|一律|迁到|迁移到|切到|改成|改用|换成|\b(?:my|our|we|i|this\s+repo|this\s+project|remember|from\s+now\s+on|always\s+use|never\s+use)\b)/i;

const ASSISTANT_CONFIRM_CAPTURE_RE =
  /(?:已记住|已记录|以后会|后续都会|后续统一|will\s+remember|noted\s+for\s+future)/i;

const CORRECTION_SIGNAL_RE =
  /(?:不对|错了|不是这样|不要这样|别这样|不要再|别再|搞错了|说过了|改用|换成|不是用|应该是|不要用)|\b(?:wrong|incorrect|not\s+like\s+that|stop\s+doing|don't\s+do\s+that|instead\s+use|should\s+be|already\s+told\s+you|no,?\s+use)\b/i;

const NEGATIVE_POLARITY_RE =
  /(?:禁止|严禁|不要|别再|别用|切勿|不可|不得|不允许|不能|禁用|关闭|取消|跳过|避免|不启用|不开启|不再)|\b(?:never|not|don't|do\s+not|cannot|can't|must\s+not|mustn't|should\s+not|shouldn't|forbid(?:den)?|prohibit(?:ed)?|disallow(?:ed)?|avoid|disable(?:d)?|no\s+longer|stop)\b/i;

const OPPOSING_ENTITY_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ["主库", "备库"],
  ["主库", "从库"],
  ["主节点", "从节点"],
  ["主节点", "备节点"],
  ["串行", "并行"],
  ["同步", "异步"],
  ["开启", "关闭"],
  ["启用", "禁用"],
  ["允许", "禁止"],
  ["生产", "测试"],
  ["线上", "本地"],
  ["primary", "replica"],
  ["primary", "standby"],
  ["master", "slave"],
  ["sync", "async"],
  ["serial", "parallel"],
  ["enable", "disable"],
  ["enabled", "disabled"],
  ["allow", "deny"],
  ["true", "false"],
  ["prod", "staging"],
  ["production", "staging"],
];

const CJK_DOMAIN_ENTITY_HEAD_RE =
  /([\u4e00-\u9fff]{2,4})(服务|微服务|模块|系统|数据库|集群|节点|接口|网关|端口|环境|仓库|项目|应用|队列|缓存|代理)/g;

const GENERIC_CJK_ENTITY_PREFIXES = new Set([
  "核心",
  "本地",
  "开发",
  "默认",
  "所有",
  "全部",
  "当前",
  "这个",
  "那个",
  "生产",
  "线上",
  "测试",
  "后端",
  "前端",
  "基础",
  "公共",
  "通用",
  "单个",
  "多个",
]);

const TRUST_RANK: Record<BotMemoryTrust, number> = {
  bot_observed: 0,
  lane_outcome: 1,
  user_correction: 2,
  user_explicit: 3,
};

const PROPAGATION_STRICTNESS: Record<BotMemoryPropagationPolicy, number> = {
  "trusted-all": 0,
  "selected-environments": 1,
  "local-only": 2,
};

export function higherMemoryTrust(a: BotMemoryTrust, b: BotMemoryTrust): BotMemoryTrust {
  return TRUST_RANK[a] >= TRUST_RANK[b] ? a : b;
}

export function strictestPropagationPolicy(
  policies: ReadonlyArray<BotMemoryPropagationPolicy>,
): BotMemoryPropagationPolicy {
  let strictest: BotMemoryPropagationPolicy = "trusted-all";
  for (const policy of policies) {
    if (PROPAGATION_STRICTNESS[policy] > PROPAGATION_STRICTNESS[strictest]) {
      strictest = policy;
    }
  }
  return strictest;
}

export function mergeMemoryDetails(primary: string, secondary: string): string {
  const normPrimary = normalizeMemoryDetail(primary);
  const normSecondary = normalizeMemoryDetail(secondary);
  if (normPrimary.length === 0) return normSecondary;
  if (normSecondary.length === 0) return normPrimary;
  const primaryLower = normPrimary.toLowerCase();
  if (primaryLower.includes(normSecondary.toLowerCase())) return normPrimary;
  if (normSecondary.toLowerCase().includes(primaryLower)) return normSecondary;

  const existingLines = new Set(
    normPrimary
      .split("\n")
      .map((line) => line.trim().toLowerCase())
      .filter((line) => line.length > 0),
  );
  const additions: Array<string> = [];
  for (const rawLine of normSecondary.split("\n")) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) continue;
    const lowered = trimmed.toLowerCase();
    if (existingLines.has(lowered) || primaryLower.includes(lowered)) continue;
    existingLines.add(lowered);
    additions.push(trimmed);
  }
  if (additions.length === 0) return normPrimary;
  return normalizeMemoryDetail(`${normPrimary}\n${additions.join("\n")}`);
}

const STARTER_PLACEHOLDER_RE =
  /^\(Record user communication preferences|^\(Track ongoing multi-thread efforts|^Persistent coordination notes, user preferences, and active fleet context\.$/i;

export interface ExpandedConceptGroup {
  readonly groupIndex: number;
  readonly aliases: ReadonlyArray<string>;
  readonly matchedAsciiTokens: ReadonlyArray<string>;
  readonly matchedCjkBigrams: ReadonlyArray<string>;
  readonly queryTriggers: ReadonlyArray<string>;
}

export interface MemoryQueryTerms {
  readonly normalized: string;
  readonly asciiTokens: ReadonlyArray<string>;
  readonly asciiStems: ReadonlyMap<string, string>;
  readonly factualNumericTokens: ReadonlyArray<string>;
  readonly trigramTokens: ReadonlyArray<string>;
  readonly ftsTrigramTokens: ReadonlyArray<string>;
  readonly cjkBigrams: ReadonlyArray<string>;
  readonly literalFtsCjkBigrams: ReadonlyArray<string>;
  readonly ftsCjkBigrams: ReadonlyArray<string>;
  readonly cjkSingleChars: ReadonlyArray<string>;
  readonly expandedConcepts: ReadonlyArray<ExpandedConceptGroup>;
  readonly hasUnindexedShortToken: boolean;
}

export interface CorpusTermStats {
  readonly docCount: number;
  readonly docFreq: ReadonlyMap<string, number>;
}

export function truncateChars(value: string, maxChars: number): string {
  const normalized = value.replace(/\r\n/g, "\n").trim();
  const chars = Array.from(normalized);
  if (chars.length <= maxChars) return normalized;
  return `${chars
    .slice(0, Math.max(0, maxChars - 1))
    .join("")
    .trimEnd()}…`;
}

export function normalizeMemorySummary(value: string): string {
  const collapsed = value.replace(/\r\n/g, "\n").replace(/\s+/g, " ").trim();
  return truncateChars(redactSensitiveMemoryText(collapsed), BOT_MEMORY_SUMMARY_MAX_CHARS);
}

export function normalizeMemoryDetail(value: string): string {
  const normalized = value.replace(/\r\n/g, "\n").trim();
  if (normalized.length === 0) return "";
  return truncateChars(redactSensitiveMemoryText(normalized), BOT_MEMORY_DETAIL_MAX_CHARS);
}

export function redactSensitiveMemoryText(text: string): string {
  let result = text;
  for (const { pattern, replacement } of SECRET_PATTERNS) {
    result = result.replace(pattern, replacement);
  }
  return result;
}

function isIndexedShortAsciiToken(token: string): boolean {
  return (
    token.length === 2 &&
    /^[a-z0-9]{2}$/.test(token) &&
    /[a-z]/.test(token) &&
    !STOPWORDS.has(token)
  );
}

function stripTrailingTokenPunctuation(token: string): string {
  return token.replace(/[./:-]+$/, "");
}

function extractShortAsciiIndexTokens(text: string): ReadonlyArray<string> {
  const normalized = text.normalize("NFC").toLowerCase();
  const tokens = new Set<string>();
  for (const match of normalized.matchAll(ASCII_TOKEN_RE)) {
    const raw = stripTrailingTokenPunctuation(match[0]);
    if (raw.length === 0) continue;
    const subParts = raw.split(/[/:_.-]+/).filter((part) => part.length > 0);
    const candidates = subParts.length > 1 ? [raw, ...subParts] : [raw];
    for (const token of candidates) {
      if (isIndexedShortAsciiToken(token)) {
        tokens.add(token);
      }
    }
  }
  return [...tokens];
}

export function computeMemoryCjkBigrams(summary: string, detail: string): string | null {
  const combined = `${summary}\n${detail}`;
  const cjk = cjkSearchPairs(combined);
  const shortAscii = extractShortAsciiIndexTokens(combined);
  if (cjk === null && shortAscii.length === 0) return null;
  if (cjk === null) return shortAscii.join(" ");
  if (shortAscii.length === 0) return cjk;
  return `${cjk} ${shortAscii.join(" ")}`;
}

function expandQueryConcepts(
  normalized: string,
  asciiSet: ReadonlySet<string>,
  asciiStems: ReadonlyMap<string, string>,
  cjkBigrams: ReadonlyArray<string>,
): ReadonlyArray<ExpandedConceptGroup> {
  const stemToTokens = new Map<string, Array<string>>();
  for (const [token, stem] of asciiStems.entries()) {
    const list = stemToTokens.get(stem) ?? [];
    list.push(token);
    stemToTokens.set(stem, list);
  }
  const cjkBigramSet = new Set(cjkBigrams);
  const groups: Array<ExpandedConceptGroup> = [];

  for (let i = 0; i < BILINGUAL_CONCEPT_GROUPS.length; i += 1) {
    const group = BILINGUAL_CONCEPT_GROUPS[i]!;
    const matchedAscii = new Set<string>();
    const matchedCjk = new Set<string>();
    const queryTriggers = new Set<string>();

    for (const term of group) {
      if (CJK_CHAR_RE.test(term)) {
        if (normalized.includes(term)) {
          queryTriggers.add(term);
          const pairs = cjkSearchPairs(term);
          if (pairs !== null) {
            for (const pair of pairs.split(" ")) {
              if (cjkBigramSet.has(pair)) matchedCjk.add(pair);
            }
          }
        }
      } else if (term.includes(" ")) {
        if (normalized.includes(term)) {
          queryTriggers.add(term);
          for (const part of term.split(/\s+/)) {
            if (asciiSet.has(part)) matchedAscii.add(part);
          }
        }
      } else {
        const termStem = stemEnglishToken(term);
        if (asciiSet.has(term)) {
          queryTriggers.add(term);
          matchedAscii.add(term);
        }
        const byExactStem = stemToTokens.get(term);
        if (byExactStem !== undefined) {
          queryTriggers.add(term);
          for (const tok of byExactStem) matchedAscii.add(tok);
        }
        if (termStem.length >= 4) {
          const byTermStem = stemToTokens.get(termStem);
          if (byTermStem !== undefined) {
            queryTriggers.add(term);
            for (const tok of byTermStem) matchedAscii.add(tok);
          }
        }
      }
    }

    if (queryTriggers.size > 0) {
      groups.push({
        groupIndex: i,
        aliases: group,
        matchedAsciiTokens: [...matchedAscii],
        matchedCjkBigrams: [...matchedCjk],
        queryTriggers: [...queryTriggers],
      });
    }
  }

  return groups;
}

/**
 * Extracts standalone factual numbers (ports, versions, measurements >= 2 chars like `7890`, `30`, `5.7`),
 * ignoring dates, clock times, `#123`/PR/ticket refs, hyphen/underscore/alphanumeric ids (`T3-456`,
 * `Pixel_API_36`, `r8`, `q3`), and 4-digit years.
 */
function extractFactualNumberSet(text: string): ReadonlySet<string> {
  const stripped = text
    .replace(
      /\b\d{4}[-/]\d{1,2}[-/]\d{1,2}(?:[T\s]\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?(?![A-Za-z0-9])/gi,
      " ",
    )
    .replace(/(?<![.\d])\b\d{1,2}:\d{2}(?::\d{2})?\b(?!\d)/g, " ")
    .replace(/\b(?:pr|mr|cr|issue|ticket|bug|jira)[-#\s]+\d+\b/gi, " ");
  const nums = new Set<string>();
  for (const match of stripped.matchAll(/(?<![#A-Za-z0-9_.-])\d+(?:\.\d+)*/g)) {
    const raw = match[0];
    if (raw.length < 2) continue;
    if (/^(?:19|20)\d{2}$/.test(raw)) continue;
    nums.add(raw);
  }
  return nums;
}

export function tokenizeMemoryQuery(query: string): MemoryQueryTerms {
  const normalized = query.normalize("NFC").trim().toLowerCase();
  const factualNumericTokens = [...extractFactualNumberSet(normalized)];
  const asciiSet = new Set<string>();
  const asciiStems = new Map<string, string>();
  const trigramSet = new Set<string>();
  const shortAsciiFtsSet = new Set<string>();
  let hasUnindexedShortToken = false;

  for (const match of normalized.matchAll(ASCII_TOKEN_RE)) {
    const raw = stripTrailingTokenPunctuation(match[0]);
    if (raw.length <= 1) continue;
    if (!STOPWORDS.has(raw)) {
      asciiSet.add(raw);
      const rawStem = stemEnglishToken(raw);
      if (rawStem.length >= 3) {
        asciiStems.set(raw, rawStem);
      }
    }
    const subParts = raw.split(/[/:_-]+/).filter((part) => part.length > 0);
    const ftsCandidates = subParts.length > 1 ? [raw, ...subParts] : [raw];
    for (const token of ftsCandidates) {
      if (token.length <= 1 || STOPWORDS.has(token)) continue;
      if (token.length === 2) {
        if (isIndexedShortAsciiToken(token)) {
          shortAsciiFtsSet.add(token);
        } else {
          hasUnindexedShortToken = true;
        }
      }
      const stem = stemEnglishToken(token);
      if (stem.length >= 3) {
        trigramSet.add(stem);
      }
      if (token.length >= 3) {
        trigramSet.add(token);
      }
    }
  }

  // Strip unambiguous Chinese question/filler scaffolding before sliding CJK bigrams so
  // natural-language questions do not dilute coverage with cross-clause noise bigrams.
  const cjkCleaned = normalized.replace(CJK_QUERY_NOISE_RE, " ");
  const cjkPairs = cjkSearchPairs(cjkCleaned);
  const cjkBigrams =
    cjkPairs === null ? [] : Array.from(new Set(cjkPairs.split(" ").filter((p) => p.length > 0)));
  const cjkSingles = new Set<string>();
  for (const [run] of cjkCleaned.matchAll(CJK_RUN_RE)) {
    if (run.length === 1 && !CJK_SINGLE_STOPCHARS.has(run)) {
      cjkSingles.add(run);
    }
  }

  const expandedConcepts = expandQueryConcepts(normalized, asciiSet, asciiStems, cjkBigrams);
  const literalFtsCjkBigrams = Array.from(new Set([...shortAsciiFtsSet, ...cjkBigrams]));
  const ftsTrigramSet = new Set<string>(trigramSet);
  const ftsCjkSet = new Set<string>(literalFtsCjkBigrams);

  for (const concept of expandedConcepts) {
    for (const alias of concept.aliases) {
      if (CJK_CHAR_RE.test(alias)) {
        const pairs = cjkSearchPairs(alias);
        if (pairs !== null) {
          for (const pair of pairs.split(" ")) {
            if (pair.length > 0) ftsCjkSet.add(pair);
          }
        }
      } else if (!alias.includes(" ")) {
        if (alias.length === 2 && isIndexedShortAsciiToken(alias)) {
          ftsCjkSet.add(alias);
        } else if (alias.length < 3) {
          hasUnindexedShortToken = true;
        } else {
          ftsTrigramSet.add(alias);
          const stem = stemEnglishToken(alias);
          if (stem.length >= 3) ftsTrigramSet.add(stem);
        }
      }
    }
  }

  return {
    normalized,
    asciiTokens: [...asciiSet],
    asciiStems,
    factualNumericTokens,
    trigramTokens: [...trigramSet],
    ftsTrigramTokens: [...ftsTrigramSet],
    cjkBigrams,
    literalFtsCjkBigrams,
    ftsCjkBigrams: [...ftsCjkSet],
    cjkSingleChars: [...cjkSingles],
    expandedConcepts,
    hasUnindexedShortToken,
  };
}

function documentTokens(text: string) {
  const seen = new Set<string>();
  for (const match of text.matchAll(ASCII_TOKEN_RE)) {
    const raw = stripTrailingTokenPunctuation(match[0]);
    if (raw.length === 0) continue;
    const subParts = raw.split(/[/:_-]+/).filter((part) => part.length > 0);
    const candidates = subParts.length > 1 ? [raw, ...subParts] : [raw];
    for (const token of candidates) {
      if (token.length <= 1 || STOPWORDS.has(token)) continue;
      seen.add(token);
      const stem = stemEnglishToken(token);
      if (stem.length >= 3) seen.add(stem);
    }
  }
  return seen;
}

function prepareMemoryText({ summary, detail }: Pick<BotMemoryItem, "summary" | "detail">) {
  const summaryLexicon = buildTextAsciiLexicon(summary.normalize("NFC").toLowerCase());
  const detailLexicon = detail
    ? buildTextAsciiLexicon(detail.normalize("NFC").toLowerCase())
    : null;
  const text = `${summaryLexicon.lower}\n${detailLexicon?.lower ?? ""}`;
  return { summary, detail, summaryLexicon, detailLexicon, text, tokens: documentTokens(text) };
}

export function createMemoryTextCache() {
  const entries = new Map<string, ReturnType<typeof prepareMemoryText>>();
  return (item: BotMemoryItem) => {
    const cached = entries.get(item.id);
    if (cached?.summary === item.summary && cached.detail === item.detail) {
      entries.delete(item.id);
      entries.set(item.id, cached);
      return cached;
    }
    const prepared = prepareMemoryText(item);
    if (cached !== undefined) {
      entries.delete(item.id);
    } else if (entries.size >= 512) {
      entries.delete(entries.keys().next().value!);
    }
    entries.set(item.id, prepared);
    return prepared;
  };
}

/**
 * Computes lightweight document frequencies across a bounded candidate pool for BM25-style IDF
 * weighting so ubiquitous entities/verbs never drown out rare discriminative terms.
 */
export function buildCorpusTermStats<Item extends Pick<BotMemoryItem, "summary" | "detail">>(
  items: ReadonlyArray<Item>,
  terms?: MemoryQueryTerms,
  prepare: (item: Item) => ReturnType<typeof prepareMemoryText> = prepareMemoryText,
): CorpusTermStats {
  const docFreq = new Map<string, number>();
  if (terms !== undefined) {
    if (items.length < 6) return { docCount: items.length, docFreq };
    const asciiTargets = new Set<string>();
    const cjkTargets = new Set<string>();
    for (const tok of terms.asciiTokens) asciiTargets.add(tok);
    for (const stem of terms.asciiStems.values()) asciiTargets.add(stem);
    for (const bg of terms.cjkBigrams) cjkTargets.add(bg);
    for (const concept of terms.expandedConcepts) {
      for (const tok of concept.matchedAsciiTokens) asciiTargets.add(tok);
      for (const bg of concept.matchedCjkBigrams) cjkTargets.add(bg);
    }
    if (asciiTargets.size === 0 && cjkTargets.size === 0) {
      return { docCount: items.length, docFreq };
    }
    const cjkList = [...cjkTargets];
    const hasAscii = asciiTargets.size > 0;
    for (const item of items) {
      const { text, tokens } = prepare(item);
      for (let i = 0; i < cjkList.length; i += 1) {
        const bg = cjkList[i]!;
        if (text.includes(bg)) {
          docFreq.set(bg, (docFreq.get(bg) ?? 0) + 1);
        }
      }
      if (hasAscii) {
        for (const term of tokens) {
          if (!asciiTargets.has(term)) continue;
          docFreq.set(term, (docFreq.get(term) ?? 0) + 1);
        }
      }
    }
    return { docCount: items.length, docFreq };
  }

  for (const item of items) {
    const text = `${item.summary}\n${item.detail}`.normalize("NFC").toLowerCase();
    const seen = documentTokens(text);
    const bigrams = cjkSearchPairs(text);
    if (bigrams !== null) {
      for (const pair of bigrams.split(" ")) {
        if (pair.length > 0) seen.add(pair);
      }
    }
    for (const term of seen) {
      docFreq.set(term, (docFreq.get(term) ?? 0) + 1);
    }
  }
  return { docCount: items.length, docFreq };
}

function termIdfWeight(term: string, stats?: CorpusTermStats): number {
  if (stats === undefined || stats.docCount < 6) return 1;
  const df = stats.docFreq.get(term) ?? 0;
  // Standard Lucene/BM25 smooth IDF, clamped so single rare hits stay balanced.
  const idf = Math.log(1 + (stats.docCount - df + 0.5) / (df + 0.5));
  return Math.max(0.35, Math.min(3.2, idf));
}

/** Escapes a literal term for SQLite FTS5 MATCH queries (`"term"` with doubled quotes). */
function quoteFts5Term(term: string): string {
  return `"${term.replaceAll('"', '""')}"`;
}

/** Ranks FTS5 terms by specificity so truncation keeps rare identifiers and tail keywords. */
function ftsTermDistinctiveness(term: string): number {
  let score = 0;
  if (/[0-9]/.test(term)) score += 35;
  if (/[_/:.-]/.test(term)) score += 30;
  if (CJK_CHAR_RE.test(term)) {
    let rareChars = 0;
    for (const ch of term) {
      if (!CJK_COMMON_CHAR_SET.has(ch)) rareChars += 1;
    }
    score += 12 + rareChars * 10;
  } else if (term.length === 2 && isIndexedShortAsciiToken(term)) {
    score += 28;
  } else {
    score += Math.min(36, term.length * 3);
    if (GENERIC_QUERY_HYPERNYMS.has(term)) score -= 12;
  }
  return score;
}

function selectDistinctiveFtsTerms(
  terms: ReadonlyArray<string>,
  limit: number,
): ReadonlyArray<string> {
  if (terms.length <= limit) return terms;
  return terms
    .map((term, index) => ({ term, index, rank: ftsTermDistinctiveness(term) }))
    .toSorted((a, b) => b.rank - a.rank || a.index - b.index)
    .slice(0, limit)
    .map((entry) => entry.term);
}

/**
 * Builds an FTS5 `OR` query keeping `primaryTerms` ahead of optional `secondaryTerms`
 * (e.g. literal query keywords ahead of expanded concept aliases) so synonyms never evict literals.
 */
export function buildFts5OrQuery(
  terms: ReadonlyArray<string>,
  maxTerms = 24,
  secondaryTerms?: ReadonlyArray<string>,
): string | null {
  const primary = Array.from(new Set(terms.map((t) => t.trim()).filter((t) => t.length > 0)));
  const primarySet = new Set(primary);
  const secondary =
    secondaryTerms === undefined
      ? []
      : Array.from(
          new Set(
            secondaryTerms.map((t) => t.trim()).filter((t) => t.length > 0 && !primarySet.has(t)),
          ),
        );
  if (primary.length === 0 && secondary.length === 0) return null;

  const selectedPrimary = selectDistinctiveFtsTerms(primary, maxTerms);
  const remainingSlots = maxTerms - selectedPrimary.length;
  const selectedSecondary =
    remainingSlots > 0 && secondary.length > 0
      ? selectDistinctiveFtsTerms(secondary, remainingSlots)
      : [];
  const selected = [...selectedPrimary, ...selectedSecondary];
  return selected.map(quoteFts5Term).join(" OR ");
}

export function computeScopeWeight(scopeKind: BotMemoryScopeKind): number {
  switch (scopeKind) {
    case "env":
      return 1.3;
    case "repo":
      return 1.25;
    case "tag":
      return 1.15;
    case "global":
      return 1.0;
  }
}

function computeTrustWeight(trust: BotMemoryTrust): number {
  switch (trust) {
    case "user_explicit":
      return 1.15;
    case "user_correction":
      return 1.12;
    case "lane_outcome":
      return 1.05;
    case "bot_observed":
      return 0.95;
  }
}

function computeRecencyDecay(
  kind: BotMemoryKind,
  updatedAtMs: number,
  nowMs: number,
  pinned: boolean,
): number {
  if (pinned) return 1.0;
  const ageDays = Math.max(0, (nowMs - updatedAtMs) / MS_PER_DAY);
  switch (kind) {
    case "preference":
    case "lesson":
      return 1.0;
    case "fact":
      return Math.max(0.6, Math.pow(0.5, ageDays / 180));
    case "episode":
      return Math.max(0.15, Math.pow(0.5, ageDays / 21));
  }
}

function computeUtilityScore(
  confidence: number,
  helpfulCount: number,
  contradictedCount: number,
): number {
  const clampedConfidence = Math.min(1, Math.max(0, confidence));
  const feedbackRatio = (helpfulCount + 1) / (helpfulCount + contradictedCount + 2);
  const raw = 0.45 + 0.35 * clampedConfidence + 0.25 * feedbackRatio;
  return Math.min(1.2, Math.max(0.2, raw));
}

function toSimilarityTokenSet(text: string): ReadonlySet<string> {
  const normalized = text.normalize("NFC").toLowerCase();
  const tokens = new Set<string>();
  for (const match of normalized.matchAll(ASCII_TOKEN_RE)) {
    const token = stripTrailingTokenPunctuation(match[0]);
    if (token.length >= 2 && !STOPWORDS.has(token)) {
      tokens.add(token);
    }
  }
  const bigrams = cjkSearchPairs(normalized);
  if (bigrams !== null) {
    for (const pair of bigrams.split(" ")) {
      if (pair.length > 0) tokens.add(pair);
    }
  }
  return tokens;
}

function tokenSetJaccard<T>(a: ReadonlySet<T>, b: ReadonlySet<T>): number {
  if (a.size === 0 || b.size === 0) return 0;
  const [smaller, larger] = a.size <= b.size ? [a, b] : [b, a];
  let intersection = 0;
  for (const token of smaller) {
    if (larger.has(token)) intersection += 1;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

export function tokenJaccardSimilarity(left: string, right: string): number {
  return tokenSetJaccard(toSimilarityTokenSet(left), toSimilarityTokenSet(right));
}

function setsEqual(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  if (left.size !== right.size) return false;
  for (const value of left) {
    if (!right.has(value)) return false;
  }
  return true;
}

function extractNumericEntitySet(text: string): ReadonlySet<string> {
  const nums = new Set<string>();
  for (const match of text.matchAll(/\d+(?:\.\d+)*/g)) {
    nums.add(match[0]);
  }
  return nums;
}

function extractStructuredIdentifierSet(text: string): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const match of text.matchAll(/`([^`]+)`/g)) {
    const inner = match[1]?.trim().toLowerCase();
    if (inner !== undefined && inner.length >= 2) ids.add(inner);
  }
  for (const match of text.matchAll(
    /(?:\/[A-Za-z0-9_.-]+)+|[A-Za-z0-9_.-]+[/:][A-Za-z0-9_.-]+|[A-Za-z0-9]+(?:[_-][A-Za-z0-9]+)+/g,
  )) {
    const token = match[0].toLowerCase();
    if (token.length >= 3) ids.add(token);
  }
  return ids;
}

function extractEntityAsciiSet(text: string, hasCjkContext: boolean): ReadonlySet<string> {
  const entities = new Set<string>();
  for (const match of text.matchAll(/[A-Za-z][A-Za-z0-9]*/g)) {
    const raw = match[0];
    const index = match.index ?? 0;
    const lowered = raw.toLowerCase();
    if (lowered.length < 2 || STOPWORDS.has(lowered) || GENERIC_QUERY_HYPERNYMS.has(lowered)) {
      continue;
    }
    const stem = stemEnglishToken(lowered);
    if (STOPWORDS.has(stem) || GENERIC_QUERY_HYPERNYMS.has(stem)) continue;

    if (hasCjkContext) {
      entities.add(stem);
      continue;
    }
    const isSentenceStart =
      index === 0 || /(?:[.!?\n\r]\s*|^\s*)$/.test(text.slice(Math.max(0, index - 4), index));
    const isAcronym = /^[A-Z]{2,}[0-9]*$/.test(raw);
    const isMixedCaseTech = /[a-z][A-Z]/.test(raw) || /\d/.test(raw);
    const isMidSentenceProperNoun = !isSentenceStart && /^[A-Z][a-z]{2,}$/.test(raw);
    if (isAcronym || isMixedCaseTech || isMidSentenceProperNoun) {
      entities.add(stem);
    }
  }
  return entities;
}

function containsOpposingTerm(lowerText: string, term: string): boolean {
  if (CJK_CHAR_RE.test(term)) return lowerText.includes(term);
  return matchesExactAsciiToken(lowerText, term);
}

function hasTextEntityOrPolarityConflict(left: string, right: string): boolean {
  const leftNfc = left.normalize("NFC").trim();
  const rightNfc = right.normalize("NFC").trim();
  if (leftNfc.length === 0 || rightNfc.length === 0) return false;
  if (leftNfc.toLowerCase() === rightNfc.toLowerCase()) return false;

  // 1. Numeric/port/version guard (e.g. 8081 vs 8082, 5432 vs 5433, v16 vs v14).
  if (!setsEqual(extractNumericEntitySet(leftNfc), extractNumericEntitySet(rightNfc))) {
    return true;
  }

  // 2. Polarity & opposing role/directive guard (e.g. 务必开启 vs 禁止开启, 主库 vs 备库).
  const leftHasNeg = NEGATIVE_POLARITY_RE.test(leftNfc);
  const rightHasNeg = NEGATIVE_POLARITY_RE.test(rightNfc);
  if (leftHasNeg !== rightHasNeg) return true;

  const leftLower = leftNfc.toLowerCase();
  const rightLower = rightNfc.toLowerCase();
  for (const [termA, termB] of OPPOSING_ENTITY_PAIRS) {
    const leftA = containsOpposingTerm(leftLower, termA);
    const leftB = containsOpposingTerm(leftLower, termB);
    const rightA = containsOpposingTerm(rightLower, termA);
    const rightB = containsOpposingTerm(rightLower, termB);
    if ((leftA && !leftB && rightB && !rightA) || (leftB && !leftA && rightA && !rightB)) {
      return true;
    }
  }

  // 3. Structured path / URL / code identifier diff guard.
  const leftIds = extractStructuredIdentifierSet(leftNfc);
  const rightIds = extractStructuredIdentifierSet(rightNfc);
  if (!setsEqual(leftIds, rightIds)) {
    for (const id of leftIds) {
      if (!rightLower.includes(id)) return true;
    }
    for (const id of rightIds) {
      if (!leftLower.includes(id)) return true;
    }
  }

  // 4. Substituted distinct entity-like ASCII terms (e.g. MySQL vs PostgreSQL, payments vs billing),
  // ignoring ordinary English phrasing/inflection tweaks so English near-duplicates still merge.
  const hasCjkContext = CJK_CHAR_RE.test(leftNfc) || CJK_CHAR_RE.test(rightNfc);
  const leftWords = extractEntityAsciiSet(leftNfc, hasCjkContext);
  const rightWords = extractEntityAsciiSet(rightNfc, hasCjkContext);
  let leftOnlyAscii = false;
  let rightOnlyAscii = false;
  for (const word of leftWords) {
    if (!rightWords.has(word)) {
      leftOnlyAscii = true;
      break;
    }
  }
  for (const word of rightWords) {
    if (!leftWords.has(word)) {
      rightOnlyAscii = true;
      break;
    }
  }
  if (leftOnlyAscii && rightOnlyAscii) return true;

  // 5. Substituted CJK service/module/database entity prefix before a shared domain head noun.
  const collectHeadPrefixes = (text: string) => {
    const map = new Map<string, Set<string>>();
    for (const match of text.matchAll(CJK_DOMAIN_ENTITY_HEAD_RE)) {
      const prefix = match[1]!;
      const head = match[2]!;
      if (GENERIC_CJK_ENTITY_PREFIXES.has(prefix)) continue;
      const set = map.get(head) ?? new Set<string>();
      set.add(prefix);
      map.set(head, set);
    }
    return map;
  };
  const leftEntities = collectHeadPrefixes(leftNfc);
  const rightEntities = collectHeadPrefixes(rightNfc);
  for (const [head, leftSet] of leftEntities) {
    const rightSet = rightEntities.get(head);
    if (rightSet === undefined) continue;
    let hasLeftOnly = false;
    let hasRightOnly = false;
    for (const p of leftSet) {
      if (!rightSet.has(p) && !rightNfc.includes(p)) hasLeftOnly = true;
    }
    for (const p of rightSet) {
      if (!leftSet.has(p) && !leftNfc.includes(p)) hasRightOnly = true;
    }
    if (hasLeftOnly && hasRightOnly) return true;
  }

  return false;
}

/**
 * Deterministic Entity & Polarity Diff Guard preventing create-time near-duplicate overwrite
 * and Dream Phase A auto-merge from collapsing conflicting ports, versions, entities, or rules.
 */
export function hasNearDuplicateConflict(
  leftSummary: string,
  rightSummary: string,
  leftDetail = "",
  rightDetail = "",
): boolean {
  if (hasTextEntityOrPolarityConflict(leftSummary, rightSummary)) return true;
  if (leftDetail.trim().length > 0 && rightDetail.trim().length > 0) {
    // Complementary detail notes (e.g. different search aliases) are allowed to merge;
    // block only when both details state conflicting numbers/ports or opposing polarity.
    const leftNums = extractNumericEntitySet(leftDetail);
    const rightNums = extractNumericEntitySet(rightDetail);
    if (leftNums.size > 0 && rightNums.size > 0 && !setsEqual(leftNums, rightNums)) {
      return true;
    }
    if (NEGATIVE_POLARITY_RE.test(leftDetail) !== NEGATIVE_POLARITY_RE.test(rightDetail)) {
      return true;
    }
  }
  return false;
}

/**
 * Computes lexical relevance in `[0, 1]` for a memory item against parsed query terms,
 * combining exact/token/CJK coverage with an optional normalized FTS5 BM25 bonus.
 */
function computeLexicalRelevance(input: {
  readonly prepared: ReturnType<typeof prepareMemoryText>;
  readonly terms: MemoryQueryTerms;
  readonly ftsRankNormalized?: number | undefined;
  readonly corpusStats?: CorpusTermStats | undefined;
}): { readonly relevance: number; readonly entityConflict: boolean } {
  const { terms, ftsRankNormalized, corpusStats } = input;
  const { summaryLexicon, detailLexicon } = input.prepared;
  const summaryLower = summaryLexicon.lower;
  const detailLower = detailLexicon?.lower ?? "";
  const fullLower = detailLower.length > 0 ? `${summaryLower}\n${detailLower}` : summaryLower;

  const totalLiteralUnits =
    terms.asciiTokens.length + terms.cjkBigrams.length + terms.cjkSingleChars.length;
  if (totalLiteralUnits === 0 && terms.expandedConcepts.length === 0) {
    return {
      relevance: terms.normalized.length > 0 && fullLower.includes(terms.normalized) ? 0.8 : 0,
      entityConflict: false,
    };
  }

  // Tokens/bigrams absorbed into a triggered concept group are scored once inside that concept
  // so every query unit shares one unified IDF-weighted denominator (preventing 1-of-N false hits).
  const conceptAscii = new Set<string>();
  const conceptCjk = new Set<string>();
  for (const concept of terms.expandedConcepts) {
    for (const tok of concept.matchedAsciiTokens) conceptAscii.add(tok);
    for (const bg of concept.matchedCjkBigrams) conceptCjk.add(bg);
  }

  let totalWeight = 0;
  let matchedWeight = 0;
  let summaryWeight = 0;
  let signalHits = 0;
  let remainingAsciiCount = 0;
  let missingZeroDfSpecificCount = 0;
  let matchedSpecificCount = 0;

  for (const token of terms.asciiTokens) {
    if (conceptAscii.has(token)) continue;
    remainingAsciiCount += 1;
    const stem = terms.asciiStems.get(token);
    const idf = Math.max(
      termIdfWeight(token, corpusStats),
      stem !== undefined ? termIdfWeight(stem, corpusStats) : 0,
    );
    totalWeight += idf;

    const summaryStrength = matchAsciiTokenStrength(summaryLexicon, token, stem);
    const detailStrength =
      detailLexicon !== null ? matchAsciiTokenStrength(detailLexicon, token, stem) : 0;
    if (summaryStrength > 0) {
      const gained = idf * summaryStrength;
      matchedWeight += gained;
      summaryWeight += gained;
      signalHits += 1;
      if (!GENERIC_QUERY_HYPERNYMS.has(token)) {
        matchedSpecificCount += 1;
      }
    } else if (detailStrength > 0) {
      const gained = idf * detailStrength * 0.88;
      matchedWeight += gained;
      signalHits += 1;
      if (!GENERIC_QUERY_HYPERNYMS.has(token)) {
        matchedSpecificCount += 1;
      }
    } else if (
      corpusStats !== undefined &&
      corpusStats.docCount >= 6 &&
      token.length >= 3 &&
      !GENERIC_QUERY_HYPERNYMS.has(token)
    ) {
      const tokenDf = corpusStats.docFreq.get(token) ?? 0;
      const stemDf = stem !== undefined ? (corpusStats.docFreq.get(stem) ?? 0) : 0;
      if (tokenDf === 0 && stemDf === 0) {
        missingZeroDfSpecificCount += 1;
      }
    }
  }

  // Sliding CJK bigrams not already covered by concepts; discount cross-word sliding noise.
  let cjkTotalWeight = 0;
  let cjkMatchedWeight = 0;
  let remainingCjkCount = 0;
  for (const bigram of terms.cjkBigrams) {
    if (conceptCjk.has(bigram)) continue;
    remainingCjkCount += 1;
    const idf = termIdfWeight(bigram, corpusStats);
    cjkTotalWeight += idf;
    if (summaryLower.includes(bigram)) {
      cjkMatchedWeight += idf;
      summaryWeight += idf;
      signalHits += 1;
      matchedSpecificCount += 1;
    } else if (detailLower.includes(bigram)) {
      cjkMatchedWeight += idf * 0.85;
      signalHits += 1;
      matchedSpecificCount += 1;
    }
  }
  if (remainingCjkCount > 0) {
    const cjkEffectiveFactor = remainingCjkCount >= 4 ? 0.55 : 1.0;
    totalWeight += cjkTotalWeight * cjkEffectiveFactor;
    matchedWeight += Math.min(cjkTotalWeight * cjkEffectiveFactor, cjkMatchedWeight);
  }

  for (const single of terms.cjkSingleChars) {
    const idf = 0.7;
    totalWeight += idf;
    if (summaryLower.includes(single)) {
      matchedWeight += idf;
      summaryWeight += idf;
      signalHits += 1;
    } else if (detailLower.includes(single)) {
      matchedWeight += idf * 0.7;
      signalHits += 1;
    }
  }

  // Score each triggered concept group once: literal match = 1.0x, expanded synonym = 0.84x.
  for (const concept of terms.expandedConcepts) {
    let conceptIdf = 1.0;
    if (corpusStats !== undefined && corpusStats.docCount >= 6) {
      let maxIdf = 0;
      for (const tok of concept.matchedAsciiTokens) {
        maxIdf = Math.max(maxIdf, termIdfWeight(tok, corpusStats));
      }
      for (const bg of concept.matchedCjkBigrams) {
        maxIdf = Math.max(maxIdf, termIdfWeight(bg, corpusStats));
      }
      if (maxIdf > 0) conceptIdf = maxIdf;
    }
    totalWeight += conceptIdf;

    let literalSummaryStrength = 0;
    let literalDetailStrength = 0;
    for (const trigger of concept.queryTriggers) {
      literalSummaryStrength = Math.max(
        literalSummaryStrength,
        matchesTermInLexicon(summaryLexicon, trigger),
      );
      if (detailLexicon !== null) {
        literalDetailStrength = Math.max(
          literalDetailStrength,
          matchesTermInLexicon(detailLexicon, trigger),
        );
      }
    }
    if (literalSummaryStrength === 0 && literalDetailStrength === 0) {
      for (const tok of concept.matchedAsciiTokens) {
        const stem = terms.asciiStems.get(tok);
        if (stem !== undefined && stem.length >= 4) {
          literalSummaryStrength = Math.max(
            literalSummaryStrength,
            matchAsciiTokenStrength(summaryLexicon, tok, stem),
          );
          if (detailLexicon !== null) {
            literalDetailStrength = Math.max(
              literalDetailStrength,
              matchAsciiTokenStrength(detailLexicon, tok, stem),
            );
          }
        }
      }
    }

    if (literalSummaryStrength > 0) {
      const gained = conceptIdf * literalSummaryStrength;
      matchedWeight += gained;
      summaryWeight += gained;
      signalHits += 1;
      matchedSpecificCount += 1;
      continue;
    }
    if (literalDetailStrength > 0) {
      matchedWeight += conceptIdf * literalDetailStrength * 0.88;
      signalHits += 1;
      matchedSpecificCount += 1;
      continue;
    }

    let aliasSummaryStrength = 0;
    let aliasDetailStrength = 0;
    for (const alias of concept.aliases) {
      aliasSummaryStrength = Math.max(
        aliasSummaryStrength,
        matchesTermInLexicon(summaryLexicon, alias),
      );
      if (detailLexicon !== null) {
        aliasDetailStrength = Math.max(
          aliasDetailStrength,
          matchesTermInLexicon(detailLexicon, alias),
        );
      }
    }
    if (aliasSummaryStrength > 0) {
      const gained = conceptIdf * 0.84 * aliasSummaryStrength;
      matchedWeight += gained;
      summaryWeight += gained;
      signalHits += 1;
      matchedSpecificCount += 1;
    } else if (aliasDetailStrength > 0) {
      matchedWeight += conceptIdf * 0.72 * aliasDetailStrength;
      signalHits += 1;
      matchedSpecificCount += 1;
    }
  }

  const queryUnits =
    remainingAsciiCount +
    Math.ceil(remainingCjkCount / 2) +
    terms.cjkSingleChars.length +
    terms.expandedConcepts.length;
  const rawCoverage = totalWeight > 0 ? Math.min(1, matchedWeight / totalWeight) : 0;
  // Smooth concave curve on multi-hit long queries (6+ units) prevents linear dilution of concise
  // rules while preserving strict monotonic top-k ranking on normal queries.
  const coverageExponent =
    signalHits >= 2 && queryUnits >= 6 ? 1 / (1 + Math.min(0.48, (queryUnits - 5) * 0.12)) : 1;
  const coverage = rawCoverage > 0 ? Math.pow(rawCoverage, coverageExponent) : 0;
  const phraseBonus =
    terms.normalized.length >= 3 && fullLower.includes(terms.normalized) ? 0.2 : 0;
  const summaryRatio = totalWeight > 0 ? Math.min(1, summaryWeight / totalWeight) : 0;
  const summaryBonus =
    summaryRatio > 0 ? Math.min(0.15, Math.pow(summaryRatio, coverageExponent) * 0.15) : 0;
  const hasRealMatch = signalHits > 0 || phraseBonus > 0;
  const ftsBonus =
    ftsRankNormalized !== undefined && ftsRankNormalized > 0 && hasRealMatch
      ? 0.2 * Math.min(1, ftsRankNormalized) * Math.min(1, coverage * 1.4)
      : 0;

  // Check factual numeric contradictions before the !hasRealMatch exit so cross-lingual
  // zero-overlap pairs (e.g. "30-gallon" vs "20 加仑") still block vector resurrection.
  let hasNumericConflict = false;
  if (phraseBonus === 0 && terms.factualNumericTokens.length > 0) {
    const candidateNums = extractFactualNumberSet(fullLower);
    if (
      candidateNums.size > 0 &&
      !terms.factualNumericTokens.some((num) => candidateNums.has(num))
    ) {
      hasNumericConflict = true;
    }
  }

  if (!hasRealMatch) return { relevance: 0, entityConflict: hasNumericConflict };

  // Suppress noisy single weak matches on multi-unit queries so generic concepts ("i18n", "test", "release")
  // cannot leak unrelated memories or break abstention.
  const singleWeakHitPenalty =
    queryUnits >= 3 && signalHits <= 1 && phraseBonus === 0 && rawCoverage < 0.35 ? 0.42 : 1.0;

  // Entity-level abstention guard: penalize conflicting factual numbers (e.g. port 9999 vs 7890,
  // 30-gallon vs 20-gallon) or candidates that matched only generic hypernyms while missing a zero-DF target.
  // Only actual numeric contradictions set `entityConflict` to block semantic vector recall;
  // generic-hypernym zero-DF misses remain a sparse-only penalty so paraphrases still recall via vectors.
  let entityMissPenalty = 1.0;
  if (hasNumericConflict) {
    entityMissPenalty *= 0.25;
  } else if (phraseBonus === 0 && missingZeroDfSpecificCount >= 1 && matchedSpecificCount === 0) {
    entityMissPenalty *= 0.25;
  }

  return {
    relevance: Math.min(
      1,
      (coverage * 0.72 + phraseBonus + summaryBonus + ftsBonus) *
        singleWeakHitPenalty *
        entityMissPenalty,
    ),
    entityConflict: hasNumericConflict,
  };
}

export interface ScoredMemoryCandidate {
  readonly item: BotMemoryItem;
  readonly score: number;
}

export interface MemoryLexicalScoreDetail {
  readonly score: number;
  readonly entityConflict: boolean;
}

export function scoreMemoryItemDetailed(input: {
  readonly prepare?: ReturnType<typeof createMemoryTextCache>;
  readonly item: BotMemoryItem;
  readonly terms: MemoryQueryTerms;
  readonly nowMs: number;
  readonly ftsRankNormalized?: number | undefined;
  readonly corpusStats?: CorpusTermStats | undefined;
}): MemoryLexicalScoreDetail {
  const { relevance: lexical, entityConflict } = computeLexicalRelevance({
    prepared: (input.prepare ?? prepareMemoryText)(input.item),
    terms: input.terms,
    ftsRankNormalized: input.ftsRankNormalized,
    corpusStats: input.corpusStats,
  });
  if (lexical <= 0) return { score: 0, entityConflict };
  const updatedAtMs = Date.parse(input.item.updatedAt);
  const safeUpdatedAtMs = Number.isNaN(updatedAtMs) ? input.nowMs : updatedAtMs;
  const pinnedBoost = input.item.pinned ? 1.12 : 1.0;
  const score =
    lexical *
    computeScopeWeight(input.item.scopeKind) *
    computeRecencyDecay(input.item.kind, safeUpdatedAtMs, input.nowMs, input.item.pinned) *
    computeUtilityScore(
      input.item.confidence,
      input.item.helpfulCount,
      input.item.contradictedCount,
    ) *
    computeTrustWeight(input.item.trust) *
    pinnedBoost;
  return { score: Math.round(score * 1000) / 1000, entityConflict };
}

export function scoreMemoryItem(input: {
  readonly prepare?: ReturnType<typeof createMemoryTextCache>;
  readonly item: BotMemoryItem;
  readonly terms: MemoryQueryTerms;
  readonly nowMs: number;
  readonly ftsRankNormalized?: number | undefined;
  readonly corpusStats?: CorpusTermStats | undefined;
}): number {
  return scoreMemoryItemDetailed(input).score;
}

const MMR_DETAIL_PREFIX_CHARS = 240;

function toMmrSimilarityKeys(summary: string, detail: string): ReadonlySet<string | number> {
  const lead =
    detail.length > MMR_DETAIL_PREFIX_CHARS
      ? `${summary} ${detail.slice(0, MMR_DETAIL_PREFIX_CHARS)}`
      : detail.length > 0
        ? `${summary} ${detail}`
        : summary;
  const normalized = lead.normalize("NFC").toLowerCase();
  const keys = new Set<string | number>();
  for (const match of normalized.matchAll(ASCII_TOKEN_RE)) {
    const token = stripTrailingTokenPunctuation(match[0]);
    if (token.length >= 2 && !STOPWORDS.has(token)) {
      keys.add(token);
    }
  }
  for (const [run] of normalized.matchAll(CJK_RUN_RE)) {
    for (let i = 1; i < run.length; i += 1) {
      keys.add((run.charCodeAt(i - 1) << 16) | run.charCodeAt(i));
    }
  }
  return keys;
}

export function applyMmr(
  candidates: ReadonlyArray<ScoredMemoryCandidate>,
  limit: number,
  lambda = 0.7,
): ReadonlyArray<ScoredMemoryCandidate> {
  if (candidates.length <= 1 || limit <= 0) return candidates.slice(0, Math.max(0, limit));
  const poolLimit = Math.max(limit * 4, 32);
  const pool = [...candidates].toSorted((a, b) => b.score - a.score).slice(0, poolLimit);
  const count = pool.length;
  const maxSelected = Math.min(limit, count);
  const tokenSets = pool.map((candidate) =>
    toMmrSimilarityKeys(candidate.item.summary, candidate.item.detail),
  );
  const selectedMask = new Uint8Array(count);
  const maxSims = new Float64Array(count);

  const selected: Array<ScoredMemoryCandidate> = [pool[0]!];
  selectedMask[0] = 1;
  let lastSelectedIndex = 0;

  while (selected.length < maxSelected) {
    const lastTokens = tokenSets[lastSelectedIndex]!;
    let bestIndex = -1;
    let bestMmr = -Infinity;
    for (let i = 0; i < count; i += 1) {
      if (selectedMask[i] === 1) continue;
      const sim = tokenSetJaccard(tokenSets[i]!, lastTokens);
      if (sim > maxSims[i]!) {
        maxSims[i] = sim;
      }
      const mmrScore = lambda * pool[i]!.score - (1 - lambda) * maxSims[i]!;
      if (mmrScore > bestMmr) {
        bestMmr = mmrScore;
        bestIndex = i;
      }
    }
    if (bestIndex < 0) break;
    selectedMask[bestIndex] = 1;
    selected.push(pool[bestIndex]!);
    lastSelectedIndex = bestIndex;
  }
  return selected;
}

export function toCompactMemoryItem(
  item: BotMemoryItem,
  options?: { readonly score?: number | undefined; readonly includeDetail?: boolean | undefined },
): BotMemoryCompactItem {
  return {
    id: item.id,
    scopeKind: item.scopeKind,
    scopeKey: item.scopeKey,
    kind: item.kind,
    summary: item.summary,
    pinned: item.pinned,
    trust: item.trust,
    confidence: item.confidence,
    ...(options?.score !== undefined ? { score: options.score } : {}),
    ...(options?.includeDetail && item.detail.length > 0 ? { detail: item.detail } : {}),
    sourceThreadId: item.sourceThreadId,
    updatedAt: item.updatedAt,
  };
}

function formatScopeLabel(scopeKind: BotMemoryScopeKind, scopeKey: string): string {
  if (scopeKind === "global") return "global";
  if (scopeKind === "env") return "env";
  const compactKey = scopeKey.length > 42 ? `…${scopeKey.slice(-41)}` : scopeKey;
  return `${scopeKind}:${compactKey}`;
}

export function formatHandoffBlock(input: {
  readonly items: ReadonlyArray<BotMemoryItem>;
  readonly mode: "router_selected" | "auto";
  readonly maxChars?: number | undefined;
  readonly handoffId?: string | undefined;
}): { readonly block: string; readonly includedIds: ReadonlyArray<BotMemoryItem["id"]> } {
  if (input.items.length === 0) {
    return { block: "", includedIds: [] };
  }
  const budget = Math.min(
    input.maxChars ?? BOT_MEMORY_HANDOFF_MAX_CHARS,
    BOT_MEMORY_HANDOFF_MAX_CHARS,
  );
  const idAttr =
    input.handoffId !== undefined && input.handoffId.length > 0 ? ` id="${input.handoffId}"` : "";
  const header = [
    `<bot_memory_handoff mode="${input.mode}" trust="background"${idAttr}>`,
    "<!-- Background notes from Bot memory. Current task instructions and repository files take precedence. -->",
  ].join("\n");
  const footer = "</bot_memory_handoff>";

  const lines: Array<string> = [];
  const includedIds: Array<BotMemoryItem["id"]> = [];
  let used = header.length + footer.length + 2;

  for (const item of input.items) {
    const scope = formatScopeLabel(item.scopeKind, item.scopeKey);
    const line = `- [${scope}][${item.kind}][mem:${item.id}] ${item.summary}`;
    const needed = line.length + 1;
    if (used + needed > budget) {
      if (lines.length === 0) {
        const remaining = budget - used - 2;
        if (remaining > 24) {
          lines.push(truncateChars(line, remaining));
          includedIds.push(item.id);
        }
      }
      break;
    }
    lines.push(line);
    includedIds.push(item.id);
    used += needed;
  }

  if (lines.length === 0) {
    return { block: "", includedIds: [] };
  }

  return {
    block: `${header}\n${lines.join("\n")}\n${footer}`,
    includedIds,
  };
}

export function formatPinnedL0Text(summary: BotMemorySummarySnapshot): string {
  const counts = summary.scopeCounts;
  const header = `Scoped memories: total=${summary.totalActive} (global:${counts.global}, repo:${counts.repo}, tag:${counts.tag}, env:${counts.env}). Use \`t3_bot_memory\` (action="search") to recall relevant items.`;
  if (summary.pinnedItems.length === 0) {
    return header;
  }
  const lines = [header, "", "Pinned core:"];
  let used = lines.join("\n").length;
  for (const item of summary.pinnedItems) {
    const line = `- [${formatScopeLabel(item.scopeKind, item.scopeKey)}][${item.kind}] ${item.summary}`;
    if (used + line.length + 1 > BOT_MEMORY_PINNED_BUDGET_CHARS) break;
    lines.push(line);
    used += line.length + 1;
  }
  return lines.join("\n");
}

function encodeMarkdownScopeKey(scopeKey: string): string {
  return scopeKey.replace(/%/g, "%25").replace(/\(/g, "%28").replace(/\)/g, "%29");
}

function decodeMarkdownScopeKey(raw: string): string {
  return raw.replace(/%29/gi, ")").replace(/%28/gi, "(").replace(/%25/gi, "%");
}

export function renderMemoriesAsMarkdown(
  items: ReadonlyArray<BotMemoryItem>,
  botName?: string,
  options?: { readonly explicitPrivateIds?: ReadonlySet<string> | undefined },
): string {
  const name = effectiveBotName(botName);
  const active = items.filter((item) => item.status === "active");
  if (active.length === 0) {
    return `# ${name} Memory\n\n(No active memories yet.)\n`;
  }

  const sections: Array<{ readonly title: string; readonly kind: BotMemoryScopeKind }> = [
    { title: "Global", kind: "global" },
    { title: "Tags", kind: "tag" },
    { title: "Repositories", kind: "repo" },
    { title: "Local Environment", kind: "env" },
  ];
  const explicitPrivateIds = options?.explicitPrivateIds;

  const lines: Array<string> = [`# ${name} Memory`, ""];
  for (const section of sections) {
    const matched = active.filter((item) => item.scopeKind === section.kind);
    if (matched.length === 0) continue;
    lines.push(`## ${section.title}`, "");
    for (const item of matched) {
      const pinTag = item.pinned ? "[pinned] " : "";
      const portableScopeAndKind =
        item.scopeKind !== "env" &&
        item.kind !== "episode" &&
        !(item.scopeKind === "repo" && item.scopeKey.startsWith("folder:"));
      const localOnlyTag =
        portableScopeAndKind &&
        item.propagationPolicy !== "trusted-all" &&
        explicitPrivateIds?.has(item.id)
          ? "[local-only] "
          : "";
      const scopeSuffix =
        section.kind === "global" || section.kind === "env"
          ? ""
          : ` (${encodeMarkdownScopeKey(item.scopeKey)})`;
      lines.push(`- ${pinTag}${localOnlyTag}[${item.kind}]${scopeSuffix} ${item.summary}`);
      if (item.detail.trim().length > 0) {
        for (const detailLine of item.detail.replace(/\r\n/g, "\n").split("\n")) {
          lines.push(`  > ${detailLine}`);
        }
      }
    }
    lines.push("");
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

export interface LegacyMemoryEntry {
  readonly summary: string;
  readonly kind: BotMemoryKind;
}

export interface ParsedMemoryMarkdownEntry {
  readonly scopeKind: BotMemoryScopeKind;
  readonly scopeKey: string;
  readonly kind: BotMemoryKind;
  readonly pinned: boolean;
  readonly localOnly: boolean;
  readonly summary: string;
  readonly detail: string;
}

const VALID_MEMORY_KINDS: ReadonlySet<string> = new Set([
  "preference",
  "fact",
  "lesson",
  "episode",
]);

/**
 * Parses `MEMORY.md` (both `renderMemoriesAsMarkdown` exports and hand-edited Markdown)
 * into structured scoped entries so `Edit MEMORY.md` (`replace`) stays lossless with SQLite.
 */
export function parseMemoryMarkdownDocument(
  content: string,
  options?: { readonly strictScopes?: boolean | undefined },
): {
  readonly entries: ReadonlyArray<ParsedMemoryMarkdownEntry>;
  readonly invalidScopeLines: ReadonlyArray<string>;
  readonly unknownHeadings: ReadonlyArray<string>;
} {
  const strictScopes = options?.strictScopes === true;
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  const results: Array<{
    scopeKind: BotMemoryScopeKind;
    scopeKey: string;
    kind: BotMemoryKind;
    pinned: boolean;
    localOnly: boolean;
    summary: string;
    detailParts: Array<string>;
  }> = [];
  const invalidScopeLines: Array<string> = [];
  const unknownHeadings: Array<string> = [];

  let sectionScopeKind: BotMemoryScopeKind = "global";
  let sectionDefaultKind: BotMemoryKind | null = null;
  let seenSectionHeading = false;
  let lastEntry: (typeof results)[number] | null = null;

  for (const rawLine of lines) {
    // Explicit exported detail line (`  > ...`) preserves multiline details, including `- ` and `## `.
    if (lastEntry !== null) {
      const explicitDetailMatch = /^\s{2,}>\s?(.*)$/.exec(rawLine);
      if (explicitDetailMatch !== null) {
        lastEntry.detailParts.push(explicitDetailMatch[1]!);
        continue;
      }
    }

    const trimmed = rawLine.trim();
    if (trimmed.length === 0) {
      lastEntry = null;
      continue;
    }

    const headingMatch = /^(#{1,6})\s+(.+)$/.exec(trimmed);
    if (headingMatch !== null) {
      const hashes = headingMatch[1]!;
      const heading = headingMatch[2]!.trim().toLowerCase();
      lastEntry = null;
      if (heading === "global" || heading === "全局") {
        sectionScopeKind = "global";
        sectionDefaultKind = null;
        seenSectionHeading = true;
      } else if (heading === "tags" || heading === "tag" || heading === "标签") {
        sectionScopeKind = "tag";
        sectionDefaultKind = null;
        seenSectionHeading = true;
      } else if (
        heading === "repositories" ||
        heading === "projects" ||
        heading === "repo" ||
        heading === "项目"
      ) {
        sectionScopeKind = "repo";
        sectionDefaultKind = null;
        seenSectionHeading = true;
      } else if (heading === "local environment" || heading === "local" || heading === "本机") {
        sectionScopeKind = "env";
        sectionDefaultKind = null;
        seenSectionHeading = true;
      } else if (hashes.length === 1 && !seenSectionHeading && results.length === 0) {
        // Top-level document title (`# ...`) does not alter section scope.
      } else if (strictScopes) {
        // Strict replacement rejects any non-canonical heading before legacy substring heuristics
        // so headings like `## Local Environment Preferences` cannot silently widen to global.
        unknownHeadings.push(trimmed);
      } else if (heading.includes("prefer") || heading.includes("偏好")) {
        sectionScopeKind = "global";
        sectionDefaultKind = "preference";
        seenSectionHeading = true;
      } else if (
        heading.includes("lesson") ||
        heading.includes("convention") ||
        heading.includes("规范") ||
        heading.includes("教训")
      ) {
        sectionScopeKind = "global";
        sectionDefaultKind = "lesson";
        seenSectionHeading = true;
      } else if (
        heading.includes("initiative") ||
        heading.includes("active") ||
        heading.includes("进行")
      ) {
        sectionScopeKind = "global";
        sectionDefaultKind = "episode";
        seenSectionHeading = true;
      } else {
        sectionScopeKind = "global";
        sectionDefaultKind = null;
        seenSectionHeading = true;
      }
      continue;
    }

    if (STARTER_PLACEHOLDER_RE.test(trimmed) || /^\(no active memories yet\.?\)$/i.test(trimmed)) {
      lastEntry = null;
      continue;
    }

    // Legacy plain indented continuation line belongs to the preceding bullet's `detail`.
    if (
      lastEntry !== null &&
      /^\s{2,}\S/.test(rawLine) &&
      !/^\s*(?:[-*+]|\d+\.)\s+/.test(rawLine)
    ) {
      lastEntry.detailParts.push(trimmed);
      continue;
    }

    const bulletMatch = /^(?:[-*+]|\d+\.)\s+(.+)$/.exec(trimmed);
    let body = (bulletMatch !== null ? bulletMatch[1]! : trimmed).trim();
    if (body.length === 0 || STARTER_PLACEHOLDER_RE.test(body)) {
      lastEntry = null;
      continue;
    }

    let pinned = false;
    let localOnly = false;
    while (true) {
      const pinnedMatch = /^\[pinned\]\s+/i.exec(body);
      if (pinnedMatch !== null) {
        pinned = true;
        body = body.slice(pinnedMatch[0].length).trim();
        continue;
      }
      const localMatch = /^\[local-only\]\s+/i.exec(body);
      if (localMatch !== null) {
        localOnly = true;
        body = body.slice(localMatch[0].length).trim();
        continue;
      }
      break;
    }

    let kind: BotMemoryKind = sectionDefaultKind ?? "fact";
    const kindMatch = /^\[([a-z]+)\]\s+/i.exec(body);
    if (kindMatch !== null && VALID_MEMORY_KINDS.has(kindMatch[1]!.toLowerCase())) {
      kind = kindMatch[1]!.toLowerCase() as BotMemoryKind;
      body = body.slice(kindMatch[0].length).trim();
    }

    let scopeKind: BotMemoryScopeKind = sectionScopeKind;
    let scopeKey = scopeKind === "env" ? "local" : "global";
    if (scopeKind === "repo" || scopeKind === "tag") {
      const scopeMatch = /^\(([^)]+)\)\s+(.+)$/.exec(body);
      if (scopeMatch !== null && scopeMatch[1]!.trim().length > 0) {
        scopeKey = decodeMarkdownScopeKey(scopeMatch[1]!.trim());
        body = scopeMatch[2]!.trim();
      } else if (strictScopes) {
        invalidScopeLines.push(trimmed);
        lastEntry = null;
        continue;
      } else {
        scopeKind = "global";
        scopeKey = "global";
      }
    }

    const summary = normalizeMemorySummary(body);
    if (summary.length === 0) {
      lastEntry = null;
      continue;
    }
    const entry = {
      scopeKind,
      scopeKey,
      kind,
      pinned,
      localOnly,
      summary,
      detailParts: [] as Array<string>,
    };
    results.push(entry);
    lastEntry = entry;
  }

  return {
    entries: results.map((entry) => ({
      scopeKind: entry.scopeKind,
      scopeKey: entry.scopeKey,
      kind: entry.kind,
      pinned: entry.pinned,
      localOnly: entry.localOnly,
      summary: entry.summary,
      detail: normalizeMemoryDetail(entry.detailParts.join("\n")),
    })),
    invalidScopeLines,
    unknownHeadings,
  };
}

export function parseLegacyMemoryMarkdown(content: string): ReadonlyArray<LegacyMemoryEntry> {
  return parseMemoryMarkdownDocument(content).entries.map((entry) => ({
    summary: entry.summary,
    kind: entry.kind,
  }));
}

function stripDiagnosticAndCodeNoise(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/^\s*at\s+\S+.*(?:\([^)]*:\d+(?::\d+)?\)|:\d+(?::\d+)?)\s*$/gm, " ")
    .replace(
      /^\s*(?:[A-Z]\w*Error|Error|Exception|Traceback|SyntaxError|TypeError|ReferenceError|RangeError):.*$/gm,
      " ",
    )
    .replace(/^.*\berror\s+TS\d+[:：].*$/gim, " ")
    .replace(/^\s*\S+\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs):\d+(?::\d+)?\s+.*$/gm, " ")
    .replace(/^.*\(rule:\s*[^)]+\).*$/gim, " ")
    .replace(/^\s*\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}:\d{2}\S*\s+.*$/gm, " ")
    .replace(/^\s*\[(?:TRACE|DEBUG|INFO|WARN(?:ING)?|ERROR|FATAL)\][\s:：-].*$/gim, " ")
    .replace(/^\s*(?:TRACE|DEBUG|INFO|WARN(?:ING)?|ERROR|FATAL)(?:\s*[:：]\s*|\s+-\s+).*$/gim, " ")
    .replace(/^\s*(?:TRACE|DEBUG|INFO|WARN(?:ING)?|ERROR|FATAL)\s+\S.*$/gm, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function detectCaptureSignal(userText: string, assistantText: string): boolean {
  const cleanedUser = stripDiagnosticAndCodeNoise(userText);
  if (cleanedUser.length < 4) return false;

  // Reject explicit temporary / one-off instructions unless accompanied by a standing rule override.
  if (
    (TEMPORARY_INSTRUCTION_RE.test(cleanedUser) || ONE_OFF_EDIT_COMMAND_RE.test(cleanedUser)) &&
    !STANDING_OVERRIDE_RE.test(cleanedUser)
  ) {
    return false;
  }

  // Reject generic programming Q&A questions lacking personal/project/standing-rule anchors.
  if (GENERIC_QA_USER_RE.test(cleanedUser) && !PERSONAL_OR_PROJECT_ANCHOR_RE.test(cleanedUser)) {
    return false;
  }

  // Short high-confidence explicit directives (e.g. "记住用中文", "一律用 pnpm") bypass the 18-char floor.
  if (HIGH_CONFIDENCE_EXPLICIT_CAPTURE_RE.test(cleanedUser)) {
    return true;
  }

  if (CAPTURE_SIGNAL_RE.test(cleanedUser)) {
    return cleanedUser.length >= 8;
  }

  const cleanedAssistant = stripDiagnosticAndCodeNoise(assistantText);
  if (cleanedUser.length + cleanedAssistant.length < 18) return false;
  return ASSISTANT_CONFIRM_CAPTURE_RE.test(cleanedAssistant);
}

export function detectCorrectionSignal(userText: string): boolean {
  const cleaned = stripDiagnosticAndCodeNoise(userText);
  if (cleaned.length < 4) return false;
  return CORRECTION_SIGNAL_RE.test(cleaned);
}

const CORRECTION_SCAFFOLD_RE =
  /(?:不对|错了|不是这样|不要这样|别这样|不要再|别再|搞错了|说过了|改用|换成|不是用|应该是|不要用|不要|禁止|严禁|切勿|必须|务必)|\b(?:wrong|incorrect|not\s+like\s+that|stop\s+doing|don't\s+do\s+that|instead\s+use|should\s+be|already\s+told\s+you|no,?\s+use|stop|never|always|must)\b/gi;

/**
 * Checks whether a user correction message topically targets a recently recalled memory,
 * preventing unrelated memories recalled in the same thread from taking collateral penalties.
 */
export function isCorrectionRelevantToMemory(
  userText: string,
  item: Pick<BotMemoryItem, "summary" | "detail">,
): boolean {
  const topicalText = stripDiagnosticAndCodeNoise(userText)
    .normalize("NFC")
    .replace(CORRECTION_SCAFFOLD_RE, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (topicalText.length < 2) return false;
  const terms = tokenizeMemoryQuery(topicalText);
  const unitCount =
    terms.asciiTokens.length +
    terms.cjkBigrams.length +
    terms.cjkSingleChars.length +
    terms.expandedConcepts.length;
  if (unitCount === 0) return false;

  const { relevance: lexical } = computeLexicalRelevance({
    prepared: prepareMemoryText(item),
    terms,
  });
  return lexical >= 0.22;
}

/**
 * Extracts a compact search query (<= 320 chars) from a potentially long delegated/launch prompt
 * so auto-handoff recall is not diluted by verbose checklists, tables, or fenced code blocks.
 */
export function extractHandoffSearchQuery(prompt: string, title?: string): string {
  const withoutHandoff = prompt.replace(
    /<bot_memory_handoff\b[^>]*>[\s\S]*?<\/bot_memory_handoff>/gi,
    " ",
  );
  const inlineCodeTokens: Array<string> = [];
  const seenCode = new Set<string>();
  const stripped = withoutHandoff
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`\n]{2,48})`/g, (_, code: string) => {
      const cleaned = code.trim();
      const lower = cleaned.toLowerCase();
      if (cleaned.length >= 2 && !seenCode.has(lower) && inlineCodeTokens.length < 8) {
        seenCode.add(lower);
        inlineCodeTokens.push(cleaned);
      }
      return ` ${cleaned} `;
    });

  const cleanLines = stripped
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) =>
      line
        .replace(/^\s*#{1,6}\s+/, "")
        .replace(/^\s*(?:[-*+]|\d+\.)\s+/, "")
        .replace(/^\s*>\s*/, "")
        .replace(/https?:\/\/\S+/g, " ")
        .replace(/\*\*|__/g, "")
        .replace(/\s+/g, " ")
        .trim(),
    )
    .filter((line) => line.length > 0);

  const parts: Array<string> = [];
  const trimmedTitle = title?.trim() ?? "";
  if (trimmedTitle.length > 0) {
    parts.push(trimmedTitle);
  }
  let bodyChars = parts.join(" ").length;
  for (const line of cleanLines) {
    if (trimmedTitle.length > 0 && line.toLowerCase() === trimmedTitle.toLowerCase()) continue;
    if (bodyChars >= 240) break;
    const remaining = 260 - bodyChars;
    const snippet = line.length > remaining ? truncateChars(line, remaining) : line;
    parts.push(snippet);
    bodyChars += snippet.length + 1;
  }

  let base = parts.join(" ").replace(/\s+/g, " ").trim();
  if (base.length === 0) {
    base = truncateChars(withoutHandoff.replace(/\s+/g, " ").trim(), 260);
  }
  const baseLower = base.toLowerCase();
  const missingCode = inlineCodeTokens.filter((tok) => !baseLower.includes(tok.toLowerCase()));
  if (missingCode.length > 0 && base.length < 300) {
    base = truncateChars(`${base} ${missingCode.join(" ")}`, 320);
  }
  return truncateChars(base, 320);
}

const BARE_LOCAL_THREAD_ID_RE =
  /(?<![A-Za-z0-9_:/-])((?:thread:|mcp:launch:)[A-Za-z0-9_:-]{3,}[A-Za-z0-9])/g;

/**
 * Extracts local thread IDs referenced in markdown links (`t3-thread://v1/...`, `t3-thread://v2/...`,
 * `https://app.t3.codes/threads/...`) plus bare `thread:` / `mcp:launch:` IDs, excluding `excludeThreadId`.
 */
export function extractReferencedLocalThreadIds(
  text: string,
  selfEnvId: EnvironmentId | null,
  excludeThreadId: ThreadId,
  limit = 5,
): ReadonlyArray<ThreadId> {
  const ids = new Set<ThreadId>();
  if (selfEnvId !== null) {
    for (const ref of threadLinkRefs(text, selfEnvId)) {
      if (ref.environmentId !== selfEnvId || ref.threadId === excludeThreadId) continue;
      ids.add(ref.threadId);
      if (ids.size >= limit) return [...ids];
    }
  }
  for (const match of text.matchAll(BARE_LOCAL_THREAD_ID_RE)) {
    const candidate = ThreadId.make(match[1]!);
    if (candidate === excludeThreadId) continue;
    ids.add(candidate);
    if (ids.size >= limit) break;
  }
  return [...ids];
}
