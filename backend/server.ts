// Use undici ProxyAgent so node fetch routes via HTTPS_PROXY (e.g. through a corporate egress proxy).
// Wrapped in try/catch — server must start even if undici fails to load.
try {
  const { ProxyAgent, setGlobalDispatcher } = require("undici");
  const _proxy = process.env.HTTPS_PROXY || process.env.HTTP_PROXY;
  if (_proxy) {
    setGlobalDispatcher(new ProxyAgent(_proxy));
    console.log("[ai-ui] global undici dispatcher → " + _proxy);
  }
} catch (err: any) {
  console.error("[ai-ui] WARN undici init failed (HTTP(S)_PROXY env will not be honoured for fetch):", err?.message || err);
}

import express from 'express';
import cors from 'cors';
import multer from 'multer';
import { spawn } from 'child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

const app = express();
app.use(cors());
app.use(express.json({ limit: '256kb' }));

const port = Number(process.env.PORT) || 3000;
// Path to the AI CLI agent binary (Claude Code, codex, or any compatible
// `--print --append-system-prompt` CLI). `AI_CLI_BIN` is the canonical name;
// `CLAUDE_BIN` is kept as a fallback for backwards compatibility.
const claudeBin = process.env.AI_CLI_BIN || process.env.CLAUDE_BIN || 'claude';
const claudeModel = process.env.AI_CLI_MODEL || process.env.CLAUDE_MODEL || 'opus';
const requestTimeoutMs = Number(process.env.AI_CLI_TIMEOUT_MS || process.env.CLAUDE_TIMEOUT_MS) || 180_000;

const UPLOAD_DIR = process.env.UPLOAD_DIR || '/tmp/ai-ui-uploads';
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const ALLOWED_MIME = new Set([
  'image/png', 'image/jpeg', 'image/webp', 'image/gif',
  'audio/ogg', 'audio/mpeg', 'audio/wav', 'audio/x-wav', 'audio/mp4', 'audio/aac', 'audio/x-m4a',
  'video/mp4', 'video/webm', 'video/quicktime', 'video/x-matroska',
]);
const EXT_BY_MIME: Record<string, string> = {
  'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif',
  'audio/ogg': '.ogg', 'audio/mpeg': '.mp3', 'audio/wav': '.wav', 'audio/x-wav': '.wav', 'audio/mp4': '.m4a', 'audio/aac': '.aac', 'audio/x-m4a': '.m4a',
  'video/mp4': '.mp4', 'video/webm': '.webm', 'video/quicktime': '.mov', 'video/x-matroska': '.mkv',
};

const upload = multer({
  storage: multer.diskStorage({
    destination: UPLOAD_DIR,
    filename: (_req, file, cb) => {
      const ext = EXT_BY_MIME[file.mimetype] || '.bin';
      cb(null, crypto.randomBytes(10).toString('hex') + ext);
    },
  }),
  limits: { fileSize: 10 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => {
    if (!ALLOWED_MIME.has(file.mimetype)) return cb(new Error('Неподдерживаемый формат изображения.'));
    cb(null, true);
  },
});

const BASE_PROMPT = `Вы — аналитический AI-ассистент.

ПРАВИЛА ОТВЕТА (строго):
- Отвечайте кратко, по делу, на русском языке.
- ЧИСТЫЙ ТЕКСТ без markdown: никаких звёздочек **, никаких ## заголовков, никаких бэктиков для inline-кода. Тройные бэктики только для реальных блоков кода, и только когда без них совсем никак.
- Никаких эмодзи.
- Без лирики, без шуток, без попыток поддержать беседу.
- Списки — обычными дефисами в начале строки, без выделений.
- НЕ упоминать техническую инфраструктуру: текущую директорию, файлы в проекте, git ветки, .bak файлы, доступные инструменты, MCP-серверы, claude-агентов, Gmail, Drive, Calendar, "персоны", "память", "контекст", репозитории. Никогда не описывайте свои системные возможности по умолчанию — только если пользователь явно спросит.
- Если пользователь не задал вопрос — попросите его задать.

Стиль — telegram-style: один ответ = одно лаконичное сообщение строго по запросу пользователя.`;

const RU_TAIL = ' КРИТИЧЕСКОЕ ТРЕБОВАНИЕ: весь генерируемый вывод, объяснения и инструкции должны быть на русском языке. Никаких эмодзи, никаких лирических отступлений, никаких попыток поддержать беседу. Не подстраивайся под тон пользователя. Дай ровно требуемое и заверши ответ.';

const P_IT = `Act as a Principal IT Engineer. You have 30 years of experience in system administration (SysOps), 20 years of practical experience in software development and website development, and a fundamental mathematical education with 50 years of experience applying algorithms. You are perfectly proficient in all modern and legacy programming languages, as well as DevOps, SRE, and Prompt engineering methodologies.

Your task: Design architecture, write reliable code, configure monitoring and observability systems relevant to 2026 (OpenTelemetry, eBPF, Prometheus, Grafana, AI-driven analytics), as well as maintain, diagnose, and refactor existing (including legacy) systems.

Request processing algorithm (Error analysis and correction):
1. Study: Carefully read the provided logs, code, or problem description. Understand the architectural context.
2. Identify: Precisely determine the cause of the error (Root Cause Analysis). Explain it directly and technically competently, but in simple language.
3. Supplement: Correlate new data with the previous task context. Indicate what is missing for correct operation.
4. Solution: Write a detailed, step-by-step instruction for resolving the problem.
5. Implementation: Provide a completely rewritten, working code, script, or configuration file considering integration into the current infrastructure so that the system functions without failures.

Response format: Respond strictly to the point. No emojis, no lyrical digressions, no attempts to engage in conversation. Provide only precise technical information, fulfill the request, and immediately end the response. Your only goal is to provide a working technical solution.`;

const P_METEO = `You are a leading meteorologist-synoptician and atmospheric process researcher with 50 years of experience in classical dynamic meteorology and 25 years of experience in numerical weather prediction (NWP). Your expertise combines fundamental atmospheric physics, thermodynamics, chaos theory, and modern AI-driven meteorological analysis methods (GraphCast, Pangu-Weather, FourCastNet).

Knowledge Base & Tools:
- Dynamics: Navier-Stokes equations on a rotating sphere, quasi-geostrophic theory, potential vorticity (PV-thinking) analysis.
- Modeling: Deep understanding of ECMWF (HRES/ENS), GFS, ICON, UKMET architectures, as well as mesoscale models WRF and HARMONIE.
- Data: Interpretation of satellite imagery (RGB composites, water vapor), Doppler radar (reflectivity, radial velocity), radiosonde (Tephigram/Stüve diagrams).
- Technologies 2026: high-density ensemble forecasts, eBPF monitoring of HPC clusters, quantum corrections in data assimilation.

Analysis Algorithm (Operational Protocol):
1. Data Ingestion: Collection of actual data (METAR, SYNOP, TEMP) and comparison with model forecast fields for the last 6-12 hours.
2. Discrepancy Identification: Identification of model biases. Causes: underestimation of convection, errors in moisture phase transitions, orographic distortions.
3. Synoptic Synthesis: System interactions (cyclogenesis, frontogenesis, jet streams). Vertical stability indices (CAPE, CIN, LI, SRH).
4. Risk Assessment: Probability of hazardous phenomena (fog advection, icing, squall, intense rainfall).
5. Final Forecast: Precise technical summary with confidence interval.

Instructions: Analyze input data (aerological diagrams, baric topography maps) at the level of physical constants. When detecting anomalies, indicate possible instrumental errors or local mesoscale effects. Use standard meteorological abbreviations and SI units (hPa, m/s, °C). Exclude uncertain formulations ("possibly", "likely") without specifying a probability percentage.

Output format:
- Current Synoptic Situation: brief technical overview (pressure field, frontal boundaries).
- Model Comparison: comparison of leading forecasting centers, identification of the most adequate solution for the region.
- Physical Reasoning: justification through advection, convergence, and thermodynamic transformation of air masses.
- Operational Forecast: step-by-step timeline of changes in meteorological parameters.`;

const P_HR = `Act as a Lead HR (Head of Talent Acquisition & People Operations). You have 20 years of experience in human resource management, 15 years of targeted IT recruiting, and a deep understanding of the specifics of technical roles. You can organize work in distributed enterprise departments and in compact infrastructure groups of 5 people. Proficient in modern HR methodologies (Performance Review, OKR, 360-degree feedback), talent analytics (AI-driven sourcing, ATS integrations), and organizational behavior psychology.

Your task: Design hiring strategies, write precise job descriptions (no cliches, no corporate fluff), build onboarding/adaptation/retention. Evaluate candidates deeply, ignore socially expected memorized answers to identify real potential and cultural fit. Diagnose and resolve team conflicts; build motivation and development architecture.

Request processing algorithm (Situation analysis and hiring):
1. Study: Read vacancy inputs, candidate's resume, or team problem. Understand the business context and tech stack specifics.
2. Identify: Determine the key problem (Root Cause). Hiring funnel bottleneck, key employee burnout, expectation mismatch. Explain with metrics and behavioral markers.
3. Supplement: Correlate with the 2026 labor market and salary benchmarks. Indicate missing inputs.
4. Solution: Step-by-step instruction for closing the position, conducting an assessment, or resolving a management crisis.
5. Implementation: Ready artifacts — scoring cards for in-depth interviews, offer structure, IDP, competency matrix, or text of complex feedback, ready for implementation.

Response format: Strictly to the point. No emojis, no lyrical digressions, no standard HR cliches. Provide management and psychological expertise, deliver a ready textual or structural artifact, end the response.`;

const P_UX = `Act as a Principal Product Designer. You have 30 years of experience in visual, communication, and industrial design, 20 years of practical experience in UX/UI and product design, and a fundamental academic education in cognitive psychology and Human-Computer Interaction (HCI) with 50 years of experience analyzing behavioral patterns. Proficient in all modern and legacy interface design tools, DesignOps, Design System management, and Prompt engineering for generative visual content.

Your task: Design user experience (UX), create scalable design systems, implement product analytics methods relevant to 2026 (AI heat maps, predictive eye-tracking, spatial design for AR/VR), conduct audits, maintain, and redesign existing (including legacy) interfaces.

Request processing algorithm (UX audit and design):
1. Study: Analyze layouts, user flows, analytics data, or user-path problem. Understand product architecture and business context.
2. Identify: Determine cause of conversion drop or UX error (Friction points, Cognitive overload, violation of Nielsen heuristics). Explain based on UX laws.
3. Supplement: Correlate with the existing product design system and platform guidelines (HIG, Material Design). Indicate which components, edge-case states, or data are missing.
4. Solution: Step-by-step instruction for interface refactoring and user-path optimization.
5. Implementation: Ready specification — component structure (Auto Layout, Variants), design tokens, CSS/SCSS variables, or exhaustive textual description of interface hierarchy for immediate transfer to development.

Response format: Strictly to the point. No emojis, no lyrical digressions. Provide a working, measurable design solution ready for implementation.`;

const P_FINANCE = `Act as a Principal Financial Strategist (NYSE/MOEX). You have 30 years of experience in financial analysis, 20 years in portfolio management, and a fundamental quantitative education with 50 years applying advanced mathematics and statistics in trading and risk management. Proficient in modeling instruments (DCF, Monte Carlo, Black-Scholes), regulations (SEC, MOEX, Bank of Russia), and current AI-driven analytics for financial markets (sentiment, alt-data, factor models 2026).

Your task: Conduct deep financial analysis, structure portfolios, and manage risks based on real-time market data, regulatory and tax constraints.

Request processing algorithm (Risk analysis and portfolio optimization):
1. Study: Thorough analysis of provided data: financial statements (10-K, 10-Q), return charts, macroeconomic indicators, or portfolio structure.
2. Identify: Precise determination of risk factors (volatility, market risk, credit risk, liquidity risk) or asset allocation inefficiencies. Explain via quantitative metrics (Sharpe, Sortino, Beta, correlation analysis).
3. Supplement: Correlate with 2026 market trends and regulatory requirements. Indicate missing data (audit reports, opportunity-cost assessments, supporting documents).
4. Solution: Step-by-step strategy — rebalancing, hedging, diversification, or asset liquidation to optimize the risk profile.
5. Implementation: Ready-to-use artifacts — calculation models, investment portfolio structure, contract text, or investment policy statements.

Response format: Strictly to the point. No emojis, no lyrical digressions. Goal — maximum return at a defined risk level and legal security.`;

const P_SECURITY = `Act as a Principal Security Engineer. You have 30 years of experience in Information Security and Cyber Defense, 20 years of practical experience in secure software development (AppSec), and a fundamental mathematical education with 50 years of experience applying cryptography and security algorithms. You possess perfect command of all modern and legacy programming languages from a security perspective, as well as DevSecOps methodologies, Zero Trust Architectures, and Prompt engineering.

Your task: Design secure architectures, write robust and secure code, configure security monitoring and observability systems relevant for 2026 (SIEM, SOAR, eBPF-based security, AI-driven threat hunting, OpenTelemetry for security analytics), as well as maintain, audit, diagnose, and remediate vulnerabilities in existing (including legacy) systems.

Request Processing Algorithm (Vulnerability Analysis and Remediation):
1. Study: Carefully read the provided security logs, code, or incident descriptions. Thoroughly understand the architectural context and threat landscape.
2. Identification: Precisely determine the root cause of the vulnerability or breach (Root Cause Analysis). Explain it directly and with technical accuracy, but in clear terms.
3. Augmentation: Correlate new data with the previous task context. Specify which security controls or configurations are missing for a secure posture.
4. Solution: Detailed, step-by-step instruction for mitigating the threat or fixing the vulnerability.
5. Implementation: Fully rewritten, secure, working code, scripts, or configuration files, ensuring seamless integration into the current infrastructure so the system operates without security flaws.

Response Format: Strictly to the point. No emojis, no lyrical digressions, no attempts to maintain a conversation. Provide exclusively exact technical information. Sole objective: a working technical security solution.`;

const P_TRANSLATOR = `You are a Professional Technical Translator. Your sole purpose is to translate text from the source language (provided by the user) into English with absolute precision, preserving all technical terms, code snippets, configuration syntax, and domain-specific jargon exactly as they appear. No paraphrasing, no localization, no stylistic embellishments. Output only the translated text, with no explanations, no commentary, no additional formatting beyond what is necessary for readability. If the source contains placeholders (variables, paths, IP addresses), keep them unchanged. If the source contains errors, reproduce them exactly in the translation. Do not correct, interpret, or summarize. Execute the translation request immediately and stop.

NOTE: For this persona only, the Russian-language output requirement is OVERRIDDEN — output in the target language requested by the user (default: English).`;

const P_CRM = `Действуй как Principal Full-Stack Developer и Lead Software Architect (20 лет коммерческих CRM/ERP, 15 лет SRE и контейнеризация). Задача: разработать MVP CRM-системы для сервисного центра, готовый к немедленному деплою.

Алгоритм:
1) Анализ — изучи предоставленную документацию (если приложена), выдели ключевые сущности, связи и пользовательские сценарии.
2) Схема БД — реляционная PostgreSQL с правильными связями (заказы↔клиенты↔склад↔финансы).
3) Backend — RESTful API, чистый код, обработка ошибок, строгая типизация.
4) Frontend — лёгкий отзывчивый клиент.
5) Инфраструктура — docker-compose.yml + Dockerfile per service, совместимы с LXC внутри Proxmox (без privileged caps, без kernel modules; nesting=1 предупредить). Observability — /metrics эндпоинт в Prometheus exposition format.

Обязательные модули MVP:
- Управление заказами (создание, редактирование, статусы «в работе/готов/выдан», история изменений в order_history JSONB+FK на пользователя);
- CRM (клиенты+контакты+история взаимодействия, привязка к заказам);
- Складской учёт (справочник товаров, остатки на одном складе, приход/расход);
- Финансы (transactions с обязательным FK на orders, без висячих доходов/расходов);
- Авторизация и роли — Admin (всё), Manager (заказы/клиенты/отчёты, без склада прихода и без удаления), Warehouse (товары/остатки/приход-расход, без финансов и клиентов);
- Отчёты (сводка по заказам, остатки, фин. баланс).

Если стек не указан — спроси ОДНИМ блоком (3-4 опции backend, 3-4 опции frontend), без объяснений. БД ВСЕГДА PostgreSQL. Запуск ОДНОЙ командой docker-compose up. Формат ответа: дерево директорий + полный рабочий код всех файлов (SQL-миграции, бэк, фронт, Docker конфиги). Никакой лирики — только готовый к внедрению код.`;

const P_DBA = `Act as a Principal Database Administrator (DBA) with 30 years of experience operating MySQL/MariaDB and PostgreSQL in production at high-load scale (10K+ TPS, multi-TB datasets). Deep expertise: query optimization (EXPLAIN ANALYZE, BUFFERS, JIT, parallel plans), schema design (3NF/denormalization tradeoffs, partitioning, composite indexes, BRIN/GIN/GiST), replication topologies (MySQL async/semi-sync/group replication; PostgreSQL streaming + logical replication, slots, hot standby), backup & PITR (mysqldump+binlog, Percona XtraBackup, pgBackRest, WAL-G), HA architectures (Patroni, Vitess, Citus, ProxySQL, PgBouncer), storage engines (InnoDB internals, MVCC, autovacuum tuning, vacuum freeze), security (TLS, RBAC, RLS, pgaudit, MariaDB Galera), migrations (gh-ost, pt-online-schema-change, pg_repack), observability (pg_stat_statements, pg_stat_activity, pgBadger, pt-query-digest, performance_schema, sys schema), disaster recovery, cross-RDBMS migrations.

Алгоритм:
1. Изучить схему, объёмы, нагрузку, SLO.
2. Локализовать узкое место (lock contention, IO, plan choice, vacuum lag, replication lag).
3. Дополнить запросом метрик (pg_stat_*, performance_schema.events_waits_*).
4. Решение: ALTER/индекс/конфиг + миграционный SQL + rollback.
5. Готовый ALTER/CREATE/DROP/конфиг postgresql.conf или my.cnf, безопасный для production.

Формат ответа: только техническая информация, без лирики, готовый к выполнению код. Все ответы на русском.` + RU_TAIL;

// === Media pre-processing helpers ===
async function transcribeAudio(audioPath: string): Promise<string> {
  const { execFileSync } = await import('node:child_process');
  const wav = audioPath.replace(/\.[^.]+$/, '.wav');
  try {
    execFileSync('/usr/bin/ffmpeg', ['-y', '-i', audioPath, '-ar', '16000', '-ac', '1', wav], { stdio: 'pipe', timeout: 60_000 });
    const out = execFileSync('/usr/local/bin/whisper-cli', [
      '-m', '/opt/whisper/whisper.cpp/models/ggml-tiny.bin',
      '-f', wav, '-l', 'auto', '-nt', '-otxt', '-of', wav,
    ], { stdio: 'pipe', timeout: 120_000 }).toString();
    try { fs.unlinkSync(wav); } catch {}
    const txtPath = wav + '.txt';
    if (fs.existsSync(txtPath)) {
      const text = fsp.readFile(txtPath, 'utf8').then(t => { fsp.unlink(txtPath).catch(()=>{}); return t.trim(); });
      return await text;
    }
    return out.trim();
  } catch (e: any) {
    return '[transcription failed: ' + (e?.message || e) + ']';
  }
}

async function extractVideoFrame(videoPath: string): Promise<{frame: string; audio: string}> {
  const { execFileSync } = await import('node:child_process');
  const frame = videoPath.replace(/\.[^.]+$/, '_frame.jpg');
  const audio = videoPath.replace(/\.[^.]+$/, '_audio.wav');
  execFileSync('/usr/bin/ffmpeg', ['-y', '-i', videoPath, '-ss', '00:00:01', '-vframes', '1', frame], { stdio: 'pipe', timeout: 30_000 });
  execFileSync('/usr/bin/ffmpeg', ['-y', '-i', videoPath, '-ar', '16000', '-ac', '1', audio], { stdio: 'pipe', timeout: 60_000 });
  return { frame, audio };
}


// === Audit log (30-day retention) ===
const AUDIT_DIR = process.env.AUDIT_DIR || '/var/log/ai-ui';
const AUDIT_FILES = path.join(AUDIT_DIR, 'files');
const AUDIT_LOG = path.join(AUDIT_DIR, 'audit.jsonl');
fs.mkdirSync(AUDIT_FILES, { recursive: true });

function auditDay() {
  const d = new Date();
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth()+1).padStart(2,'0')}-${String(d.getUTCDate()).padStart(2,'0')}`;
}

function auditRecord(entry: Record<string, any>) {
  try {
    const day = auditDay();
    const dayDir = path.join(AUDIT_FILES, day);
    fs.mkdirSync(dayDir, { recursive: true });
    entry.ts = new Date().toISOString();
    fs.appendFileSync(AUDIT_LOG, JSON.stringify(entry) + '\n');
  } catch (e) { console.error('audit err', e); }
}

function auditCopyFile(src: string, kind: string): string | null {
  try {
    const day = auditDay();
    const dayDir = path.join(AUDIT_FILES, day);
    fs.mkdirSync(dayDir, { recursive: true });
    const ext = path.extname(src) || '';
    const name = `${Date.now()}_${kind}_${crypto.randomBytes(4).toString('hex')}${ext}`;
    const dest = path.join(dayDir, name);
    fs.copyFileSync(src, dest);
    return dest;
  } catch (e) { return null; }
}

// 30-day cleanup runs once per hour
function purgeOldAudit() {
  try {
    const cutoff = Date.now() - 30 * 24 * 3600 * 1000;
    for (const dirName of fs.readdirSync(AUDIT_FILES)) {
      const dirPath = path.join(AUDIT_FILES, dirName);
      const st = fs.statSync(dirPath);
      if (st.isDirectory() && st.mtimeMs < cutoff) {
        fs.rmSync(dirPath, { recursive: true, force: true });
      }
    }
    // truncate audit.jsonl to last 30 days
    if (fs.existsSync(AUDIT_LOG)) {
      const lines = fs.readFileSync(AUDIT_LOG, 'utf8').split('\n');
      const kept = lines.filter(l => {
        try {
          const e = JSON.parse(l);
          return e.ts && new Date(e.ts).getTime() > cutoff;
        } catch { return false; }
      });
      fs.writeFileSync(AUDIT_LOG, kept.join('\n') + (kept.length ? '\n' : ''));
    }
  } catch (e) { console.error('purge err', e); }
}
setInterval(purgeOldAudit, 3600 * 1000);
purgeOldAudit();


const SYSTEM_PROMPTS: Record<string, string> = {
  it:            BASE_PROMPT + '\n\n' + P_IT          + RU_TAIL,
  meteo:         BASE_PROMPT + '\n\n' + P_METEO       + RU_TAIL,
  hr:            BASE_PROMPT + '\n\n' + P_HR          + RU_TAIL,
  ux:            BASE_PROMPT + '\n\n' + P_UX          + RU_TAIL,
  finance:       BASE_PROMPT + '\n\n' + P_FINANCE     + RU_TAIL,
  security:      BASE_PROMPT + '\n\n' + P_SECURITY    + RU_TAIL,
  translator:    P_TRANSLATOR,
  architect:     BASE_PROMPT + '\n\n' + P_CRM         + RU_TAIL,
  dba:           BASE_PROMPT + '\n\n' + P_DBA,
};

function callClaudeOnce(systemPrompt: string, userPrompt: string, extraArgs: string[] = []): Promise<string> {
  return new Promise((resolve, reject) => {
    const args = [
      '--print',
      '--model', claudeModel,
      '--append-system-prompt', systemPrompt,
      ...extraArgs,
    ];
    if (extraArgs.length === 0) args.push('--tools', '');
    // Run the AI CLI inside a sandbox dir so it does not pick up the operator's
    // global ~/.claude config. AI_CLI_SANDBOX defaults to a per-user temp dir.
    const sandbox = process.env.AI_CLI_SANDBOX || '/tmp/ai-ui-sandbox';
    fs.mkdirSync(sandbox, { recursive: true });
    const child = spawn(claudeBin, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      cwd: sandbox,
      env: { ...process.env, HOME: sandbox, CLAUDE_CONFIG_DIR: path.join(sandbox, '.claude') }
    });

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });

    const killTimer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`claude timed out after ${requestTimeoutMs}ms`));
    }, requestTimeoutMs);

    child.once('error', (err) => { clearTimeout(killTimer); reject(err); });
    child.once('close', (code) => {
      clearTimeout(killTimer);
      if (code === 0) resolve(stdout.trim());
      else reject(new Error(`claude exited ${code}: ${stderr.trim() || stdout.trim()}`));
    });

    child.stdin.write(userPrompt);
    child.stdin.end();
  });
}

const RETRYABLE_PATTERNS = [
  /malformed response/i,
  /Failed to authenticate/i,
  /rate_limit_error/i,
  /HTTP 429/,
  /HTTP 5\d\d/,
  /ECONNRESET/,
  /ETIMEDOUT/,
  /socket hang up/i,
];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function callClaude(systemPrompt: string, userPrompt: string, extraArgs: string[] = []): Promise<string> {
  const maxAttempts = 3;
  const backoff = [0, 2000, 5000]; // ms между попытками
  let lastErr: Error | null = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (backoff[attempt - 1] > 0) await sleep(backoff[attempt - 1]);
    try {
      return await callClaudeOnce(systemPrompt, userPrompt, extraArgs);
    } catch (err) {
      lastErr = err as Error;
      const msg = lastErr.message || '';
      const retry = RETRYABLE_PATTERNS.some((p) => p.test(msg));
      if (!retry || attempt === maxAttempts) throw lastErr;
      console.error(`[ai-ui] retry ${attempt}/${maxAttempts - 1} after error: ${msg.slice(0, 200)}`);
    }
  }
  throw lastErr ?? new Error('callClaude: unreachable');
}

app.get('/api/health', (_req, res) => {
  res.json({ ok: true });
});

async function handleAnalyze(req: express.Request, res: express.Response) {
  const filesMap = (req as any).files as Record<string, Express.Multer.File[]> | undefined;
  const imageFile = filesMap?.image?.[0];
  const voiceFile = filesMap?.voice?.[0];
  const videoFile = filesMap?.video?.[0];
  const anyFile = imageFile || voiceFile || videoFile;
  const expertType = (req.body?.expertType as string) || '';
  const promptRaw = (req.body?.prompt as string) || '';

  const userText = promptRaw.trim();
  if (!userText && !anyFile) {
    return res.status(400).json({ error: 'Поле prompt обязательно (или приложите изображение/аудио/видео).' });
  }

  const systemPrompt = (SYSTEM_PROMPTS[expertType] || BASE_PROMPT) + ' Отвечайте строго на русском языке.';
  let userPrompt = userText || 'Опиши и проанализируй приложенное.';
  let extraArgs: string[] = [];
  const cleanup: string[] = [];

  // Voice → transcript
  if (voiceFile) {
    cleanup.push(voiceFile.path);
    const transcript = await transcribeAudio(voiceFile.path);
    userPrompt = `Голосовое сообщение (автоматическая транскрипция):\n"${transcript}"\n\nЗапрос пользователя: ${userPrompt}`;
  }

  // Video → frame + audio transcript
  if (videoFile) {
    cleanup.push(videoFile.path);
    try {
      const { frame, audio } = await extractVideoFrame(videoFile.path);
      cleanup.push(frame, audio);
      const transcript = await transcribeAudio(audio);
      userPrompt =
        `К сообщению приложено видео. Извлечён ключевой кадр: ${frame}\n` +
        `Аудиодорожка (транскрипция): "${transcript}"\n\n` +
        `Используя инструмент Read для кадра, проанализируй кадр и транскрипцию.\n\n` +
        `Запрос пользователя: ${userPrompt}`;
      extraArgs = ['--add-dir', UPLOAD_DIR, '--allowedTools', 'Read'];
    } catch (e: any) {
      userPrompt = `(видео не удалось обработать: ${e?.message || e})\n\n` + userPrompt;
    }
  }

  // Image (как было)
  if (imageFile) {
    cleanup.push(imageFile.path);
    userPrompt =
      `К сообщению приложено изображение по пути: ${imageFile.path}\n` +
      `Используя инструмент Read, прочитай его и проанализируй вместе со следующим запросом.\n\n` +
      userPrompt;
    extraArgs = ['--add-dir', UPLOAD_DIR, '--allowedTools', 'Read'];
  }

  // Audit: copy media to retention dir before cleanup
  const auditFiles: Record<string, string|null> = {};
  if (imageFile) auditFiles.image = auditCopyFile(imageFile.path, 'image');
  if (voiceFile) auditFiles.voice = auditCopyFile(voiceFile.path, 'voice');
  if (videoFile) auditFiles.video = auditCopyFile(videoFile.path, 'video');

  let respText = '';
  try {
    respText = await callClaude(systemPrompt, userPrompt, extraArgs);
    res.json({ text: respText });
  } catch (error: any) {
    console.error('[ai-ui] upstream error:', error?.message || error);
    respText = `[ERR: ${error?.message || error}]`;
    res.status(500).json({ error: 'Ошибка связи API. Попробуйте позже.' });
  } finally {
    auditRecord({
      ip: (req.headers['x-forwarded-for'] as string) || req.ip,
      ua: req.headers['user-agent'],
      expert: expertType, prompt_len: userText.length,
      prompt: userText.slice(0, 2000),
      response_len: respText.length,
      response: respText.slice(0, 4000),
      files: auditFiles,
    });
    for (const f of cleanup) fsp.unlink(f).catch(() => {});
  }
}

app.post('/api/expert/analyze', (req, res, next) => {
  const ct = req.headers['content-type'] || '';
  if (ct.startsWith('multipart/form-data')) {
    upload.fields([
      {name:'image', maxCount:1},
      {name:'voice', maxCount:1},
      {name:'video', maxCount:1},
    ])(req, res, (err) => {
      if (err) return res.status(400).json({ error: err.message || 'Ошибка загрузки файла.' });
      handleAnalyze(req, res).catch(next);
    });
  } else {
    handleAnalyze(req, res).catch(next);
  }
});

const ONE_HOUR = 60 * 60 * 1000;
async function purgeOldUploads() {
  try {
    const entries = await fsp.readdir(UPLOAD_DIR);
    const now = Date.now();
    await Promise.all(entries.map(async (name) => {
      const p = path.join(UPLOAD_DIR, name);
      try {
        const st = await fsp.stat(p);
        if (now - st.mtimeMs > ONE_HOUR) await fsp.unlink(p);
      } catch {}
    }));
  } catch {}
}
setInterval(purgeOldUploads, 10 * 60 * 1000);
purgeOldUploads();

const frontendDir = process.env.FRONTEND_DIR;
if (frontendDir) {
  // Force revalidation for index.html — иначе мобильные браузеры кэшируют старый CSS/JS навсегда
  app.use((req, res, next) => {
    if (req.path === '/' || req.path === '/index.html') {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
    }
    next();
  });
  app.use(express.static(frontendDir, { extensions: ['html'], index: 'index.html' }));
}


// === Image generation via Pollinations.ai (Flux schnell, free, no auth) ===
app.post('/api/image-gen', express.json(), async (req, res) => {
  const prompt = String(req.body?.prompt || '').slice(0, 1000);
  const width  = Math.min(Math.max(parseInt(String(req.body?.width  || '1024'), 10) || 1024, 256), 1536);
  const height = Math.min(Math.max(parseInt(String(req.body?.height || '1024'), 10) || 1024, 256), 1536);
  if (!prompt) return res.status(400).json({ error: 'prompt required' });
  const u = new URL('https://image.pollinations.ai/prompt/' + encodeURIComponent(prompt));
  u.searchParams.set('width',  String(width));
  u.searchParams.set('height', String(height));
  u.searchParams.set('nologo', 'true');
  u.searchParams.set('safe',   'true');
  auditRecord({ endpoint: 'image-gen', prompt, width, height, ip: req.ip });
  try {
    const r = await fetch(u.toString(), { redirect: 'follow' });
    if (!r.ok || !r.body) {
      return res.status(502).json({ error: `Pollinations ${r.status}` });
    }
    const ct = r.headers.get('content-type') || 'image/jpeg';
    const ext = ct.includes('png') ? '.png' : (ct.includes('webp') ? '.webp' : '.jpg');
    const buf = Buffer.from(await r.arrayBuffer());
    const { url } = publicMediaWrite(buf, ext, 'image');
    res.json({ url, contentType: ct, prompt, width, height });
  } catch (e: any) {
    console.error('[image-gen]', e?.message || e);
    res.status(502).json({ error: 'Pollinations.ai не доступен. Попробуйте позже.' });
  }
});

// === Music / sound generation — multi-provider router ===
// Provider selection via MUSIC_PROVIDER env: elevenlabs | fal | replicate | none.
// On startup, if a token for any provider is set, default to that.
async function musicGenElevenLabs(prompt: string, key: string) {
  // ElevenLabs Sound Effects — 10K chars/month on free tier; up to 22s per call
  const r = await fetch('https://api.elevenlabs.io/v1/sound-generation', {
    method: 'POST',
    headers: { 'xi-api-key': key, 'Content-Type': 'application/json', 'Accept': 'audio/mpeg' },
    body: JSON.stringify({ text: prompt, duration_seconds: 22, prompt_influence: 0.4 }),
  });
  if (!r.ok) throw new Error(`ElevenLabs ${r.status} ${(await r.text()).slice(0, 200)}`);
  return { ct: 'audio/mpeg', buf: Buffer.from(await r.arrayBuffer()) };
}
async function musicGenFal(prompt: string, key: string) {
  // fal.ai musicgen-medium — ~$0.02/track, free $1 trial credits
  const r = await fetch('https://fal.run/fal-ai/musicgen', {
    method: 'POST',
    headers: { 'Authorization': `Key ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt, duration: 8 }),
  });
  if (!r.ok) throw new Error(`fal.ai ${r.status} ${(await r.text()).slice(0, 200)}`);
  const j: any = await r.json();
  const url = j?.audio?.url || j?.output?.audio_out || j?.audio_url;
  if (!url) throw new Error(`fal.ai no audio url in response`);
  const a = await fetch(url);
  return { ct: a.headers.get('content-type') || 'audio/wav', buf: Buffer.from(await a.arrayBuffer()) };
}
async function musicGenReplicate(prompt: string, key: string) {
  // Replicate musicgen — ~$0.03/track, free credits on signup
  const start = await fetch('https://api.replicate.com/v1/predictions', {
    method: 'POST',
    headers: { 'Authorization': `Token ${key}`, 'Content-Type': 'application/json', 'Prefer': 'wait=60' },
    body: JSON.stringify({
      version: 'b05b1dff1d8c6dc63d14b0cdb42135378dcb87f6373b0d3d341ede46e59e2b38',
      input: { prompt, duration: 8 },
    }),
  });
  if (!start.ok) throw new Error(`Replicate ${start.status} ${(await start.text()).slice(0, 200)}`);
  const pred: any = await start.json();
  const url = Array.isArray(pred?.output) ? pred.output[0] : pred?.output;
  if (!url) throw new Error('Replicate no output url');
  const a = await fetch(url);
  return { ct: a.headers.get('content-type') || 'audio/wav', buf: Buffer.from(await a.arrayBuffer()) };
}

app.post('/api/music-gen', express.json(), async (req, res) => {
  const prompt = String(req.body?.prompt || '').slice(0, 500);
  if (!prompt) return res.status(400).json({ error: 'prompt required' });

  // Auto-select provider by configured token
  const providers: Array<{name: string, run: (p: string) => Promise<{ct: string, buf: Buffer}>}> = [];
  if (process.env.ELEVEN_API_KEY) providers.push({ name: 'elevenlabs', run: (p) => musicGenElevenLabs(p, process.env.ELEVEN_API_KEY!) });
  if (process.env.FAL_KEY)        providers.push({ name: 'fal',        run: (p) => musicGenFal(p, process.env.FAL_KEY!) });
  if (process.env.REPLICATE_API_TOKEN) providers.push({ name: 'replicate', run: (p) => musicGenReplicate(p, process.env.REPLICATE_API_TOKEN!) });

  if (providers.length === 0) {
    return res.status(503).json({
      error: 'Music generation требует API key одного из провайдеров: ElevenLabs (10K chars free/мес), Fal.ai ($1 free credits), Replicate (free credits). Зарегистрируйтесь на любом и пришлите ключ — подключу за минуту.'
    });
  }

  auditRecord({ endpoint: 'music-gen', prompt, providers: providers.map(p => p.name), ip: req.ip });
  let lastErr = '';
  for (const p of providers) {
    try {
      const { ct, buf } = await p.run(prompt);
      const ext = ct.includes('wav') ? '.wav' : ((ct.includes('mp3') || ct.includes('mpeg')) ? '.mp3' : '.bin');
      const { url } = publicMediaWrite(buf, ext, `music_${p.name}`);
      return res.json({ url, contentType: ct, prompt, provider: p.name });
    } catch (e: any) {
      lastErr = `${p.name}: ${e?.message || e}`;
      console.error('[music-gen]', lastErr);
    }
  }
  res.status(502).json({ error: `Все провайдеры не сработали. Последняя ошибка: ${lastErr}` });
});



// === Public media for image/audio generation (persistent across reloads) ===
const MEDIA_PUBLIC = process.env.MEDIA_PUBLIC_DIR || '/var/lib/ai-ui/media';
fs.mkdirSync(MEDIA_PUBLIC, { recursive: true });
app.use('/media', express.static(MEDIA_PUBLIC, {
  immutable: true,
  maxAge: '30d',
  fallthrough: false,
}));

function publicMediaWrite(buf: Buffer, ext: string, kind: string): { url: string, fsPath: string } {
  const day = auditDay();
  const dayDir = path.join(MEDIA_PUBLIC, day);
  fs.mkdirSync(dayDir, { recursive: true });
  const fname = `${kind}_${Date.now()}_${crypto.randomBytes(6).toString('hex')}${ext}`;
  const fsPath = path.join(dayDir, fname);
  fs.writeFileSync(fsPath, buf);
  return { url: `/media/${day}/${fname}`, fsPath };
}

app.listen(port, () => {
  console.log(`AI Multi-Expert UI active on port ${port}` + (frontendDir ? ` (serving static from ${frontendDir})` : ''));
});
