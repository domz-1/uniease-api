import { createHash } from "node:crypto";
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const GLOBAL_BASE_URL = process.env.UNIEASE_BASE_URL || "https://global.ezcloud.uniview.com";
const EMAIL = process.env.UNIEASE_EMAIL;
const PASSWORD = process.env.UNIEASE_PASSWORD;
const DEVICE_PASSWORD = process.env.UNIEASE_DEVICE_PASSWORD || "";
const OUTPUT_DIR = process.env.OUTPUT_DIR || "./downloads";
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID;
const CHANNELS = (process.env.UNIEASE_CHANNELS || "1,2")
  .split(",")
  .map((c) => Number(c.trim()))
  .filter((c) => Number.isFinite(c) && c > 0);
const TARGET_DATE_INPUT = (process.env.UNIEASE_TARGET_DATE || "").trim();
const TZ_OFFSET_HOURS = Number(process.env.UNIEASE_TZ_OFFSET_HOURS || "2"); // Africa/Cairo = UTC+2
const TRIM_TAIL_SEC = Number(process.env.UNIEASE_TRIM_TAIL_SEC || "45");
const MIN_CLIP_SEC = Number(process.env.UNIEASE_MIN_CLIP_SEC || "15");
const MAX_CLIP_SEC = Number(process.env.UNIEASE_MAX_CLIP_SEC || "0");
const FORCE_REDOWNLOAD = (process.env.UNIEASE_FORCE_REDOWNLOAD || "false").toLowerCase() === "true";
const STATE_GIST_ID = process.env.STATE_GIST_ID || "";
const STATE_GIST_TOKEN = process.env.STATE_GIST_TOKEN || "";
const MAX_CHUNK_BYTES = 40 * 1024 * 1024; // Safely below Telegram's 50MB Bot API limit

const CAMERA_NAMES: Record<number, string> = {
  1: "البوابة",
  2: "باب الشقة",
};

function getCameraName(ch: number): string {
  return CAMERA_NAMES[ch] || `كاميرا ${ch}`;
}

if (!EMAIL || !PASSWORD) {
  console.error("Missing UNIEASE_EMAIL or UNIEASE_PASSWORD environment variables.");
  process.exit(1);
}

interface LoginResponse {
  code: number;
  message: string;
  data?: {
    accessToken?: string;
    serverAddress?: string;
    userName?: string;
  };
}

interface CloudDevice {
  sn: string;
  n: string;
  n2?: string;
  t?: string;
  os?: string;
  cos?: number;
}

interface RecordSegment {
  recordType: number;
  srcType: number;
  startTime: number;
  endTime: number;
}

interface ClipSpec {
  channel: number;
  seg: RecordSegment;
  dlEnd: number;
  outFile: string;
  arg: string;
}

interface ClipItem {
  channel: number;
  seg: RecordSegment;
  filePath: string;
  sizeBytes: number;
  durationSec: number;
}

type InlineKeyboard = { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> };

const MENU_BUTTON: InlineKeyboard = {
  inline_keyboard: [[{ text: "📋 القائمة الرئيسية / طلب يوم آخر", callback_data: "menu" }]],
};

const RUNNING_BUTTONS: InlineKeyboard = {
  inline_keyboard: [[{ text: "🛑 إيقاف التحميل", callback_data: "cancel" }]],
};

interface SentState {
  clips: Record<string, number>;
}

function makeClipKey(ch: number, seg: RecordSegment): string {
  return `${ch}:${seg.startTime}:${seg.endTime}`;
}

async function loadSentState(): Promise<SentState> {
  if (!STATE_GIST_ID || !STATE_GIST_TOKEN) return { clips: {} };
  try {
    const res = await fetch(`https://api.github.com/gists/${STATE_GIST_ID}`, {
      headers: {
        Authorization: `Bearer ${STATE_GIST_TOKEN}`,
        Accept: "application/vnd.github+json",
      },
    });
    if (!res.ok) return { clips: {} };
    const data = (await res.json()) as { files?: { "sent_clips.json"?: { content?: string } } };
    const raw = data.files?.["sent_clips.json"]?.content;
    if (!raw) return { clips: {} };
    const parsed = JSON.parse(raw) as SentState;
    return { clips: parsed?.clips || {} };
  } catch (err) {
    console.warn("Could not load sent state from Gist:", err);
    return { clips: {} };
  }
}

async function saveSentState(state: SentState): Promise<void> {
  if (!STATE_GIST_ID || !STATE_GIST_TOKEN) return;
  try {
    // Prune entries older than 30 days to keep state compact
    const cutoff = Math.floor(Date.now() / 1000) - 30 * 86400;
    const pruned: Record<string, number> = {};
    for (const [k, ts] of Object.entries(state.clips)) {
      if (ts >= cutoff) pruned[k] = ts;
    }
    state.clips = pruned;

    await fetch(`https://api.github.com/gists/${STATE_GIST_ID}`, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${STATE_GIST_TOKEN}`,
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        files: {
          "sent_clips.json": {
            content: JSON.stringify(state),
          },
        },
      }),
    });
  } catch (err) {
    console.warn("Could not save sent state to Gist:", err);
  }
}

function computeDownloadEnd(seg: RecordSegment): number {
  const rawDur = Math.max(1, seg.endTime - seg.startTime);
  let effectiveDur = TRIM_TAIL_SEC > 0 ? Math.max(MIN_CLIP_SEC, rawDur - TRIM_TAIL_SEC) : rawDur;
  if (MAX_CLIP_SEC > 0) {
    effectiveDur = Math.min(effectiveDur, MAX_CLIP_SEC);
  }
  return Math.min(seg.endTime, seg.startTime + effectiveDur);
}

function getTargetDateWindow(): { dateLabel: string; startTime: number; endTime: number } {
  const offsetMs = TZ_OFFSET_HOURS * 3600 * 1000;
  let dateLabel = TARGET_DATE_INPUT;

  if (!dateLabel) {
    const nowLocal = new Date(Date.now() + offsetMs);
    nowLocal.setUTCDate(nowLocal.getUTCDate() - 1);
    dateLabel = nowLocal.toISOString().slice(0, 10);
  }

  const [y, m, d] = dateLabel.split("-").map(Number);
  const startUtcMs = Date.UTC(y, m - 1, d, 0, 0, 0) - offsetMs;
  const endUtcMs = Date.UTC(y, m - 1, d, 23, 59, 59) - offsetMs;

  return {
    dateLabel,
    startTime: Math.floor(startUtcMs / 1000),
    endTime: Math.floor(endUtcMs / 1000),
  };
}

function formatLocal12h(unixSec: number): string {
  const local = new Date(unixSec * 1000 + TZ_OFFSET_HOURS * 3600 * 1000);
  const h24 = local.getUTCHours();
  const m = String(local.getUTCMinutes()).padStart(2, "0");
  const period = h24 >= 12 ? "م" : "ص";
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${String(h12).padStart(2, "0")}:${m} ${period}`;
}

function formatLocalHMS(unixSec: number): string {
  const local = new Date(unixSec * 1000 + TZ_OFFSET_HOURS * 3600 * 1000);
  return local.toISOString().slice(11, 19);
}

function formatOffset(secFloat: number): string {
  const total = Math.max(0, Math.floor(secFloat));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  }
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function renderProgressBar(done: number, total: number, width = 16): string {
  const safeTotal = Math.max(1, total);
  const ratio = Math.min(1, Math.max(0, done / safeTotal));
  const filled = Math.round(ratio * width);
  const empty = width - filled;
  const pct = Math.round(ratio * 100);
  return `[${"█".repeat(filled)}${"░".repeat(empty)}] ${pct}%`;
}

async function apiPost<T>(baseUrl: string, path: string, body: Record<string, unknown>, token?: string): Promise<T> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (token) headers["Authorization"] = token;

  const res = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    throw new Error(`API ${path} failed (${res.status}): ${await res.text()}`);
  }
  return res.json() as Promise<T>;
}

async function sendTelegramMessage(
  text: string,
  opts?: { replyToMessageId?: number | null; replyMarkup?: InlineKeyboard }
): Promise<number | null> {
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) return null;
  const payload: Record<string, unknown> = {
    chat_id: TELEGRAM_CHAT_ID,
    text,
    parse_mode: "HTML",
  };
  if (opts?.replyToMessageId) payload.reply_to_message_id = opts.replyToMessageId;
  if (opts?.replyMarkup) payload.reply_markup = opts.replyMarkup;

  const res = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    console.warn(`Telegram sendMessage failed: ${await res.text()}`);
    return null;
  }
  const data = (await res.json()) as { ok?: boolean; result?: { message_id?: number } };
  return data.result?.message_id ?? null;
}

async function editTelegramMessage(
  messageId: number | null,
  text: string,
  replyMarkup?: InlineKeyboard
): Promise<void> {
  if (!messageId || !TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) return;
  const payload: Record<string, unknown> = {
    chat_id: TELEGRAM_CHAT_ID,
    message_id: messageId,
    text,
    parse_mode: "HTML",
  };
  if (replyMarkup) payload.reply_markup = replyMarkup;

  const res = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/editMessageText`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const errText = await res.text();
    if (!errText.includes("message is not modified")) {
      console.warn(`Telegram editMessageText failed: ${errText}`);
    }
  }
}

async function sendTelegramVideo(
  filePath: string,
  caption: string,
  durationSec: number,
  replyMarkup?: InlineKeyboard
): Promise<number | null> {
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) return null;
  const form = new FormData();
  form.append("chat_id", TELEGRAM_CHAT_ID);
  form.append("caption", caption.slice(0, 1024));
  form.append("parse_mode", "HTML");
  form.append("supports_streaming", "true");
  form.append("duration", String(Math.max(1, Math.round(durationSec))));
  if (replyMarkup) {
    form.append("reply_markup", JSON.stringify(replyMarkup));
  }
  form.append("video", Bun.file(filePath));

  const res = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendVideo`, {
    method: "POST",
    body: form,
  });
  if (!res.ok) {
    console.warn(`Telegram sendVideo failed for ${filePath}: ${await res.text()}`);
    return null;
  }
  const data = (await res.json()) as { ok?: boolean; result?: { message_id?: number } };
  return data.result?.message_id ?? null;
}

async function probeDuration(filePath: string, fallbackSec: number): Promise<number> {
  const proc = Bun.spawn(
    ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", filePath],
    { stdout: "pipe", stderr: "ignore" }
  );
  const out = await new Response(proc.stdout).text();
  await proc.exited;
  const parsed = Number.parseFloat(out.trim());
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallbackSec;
}

async function mergeChunkWithChapters(
  chunk: ClipItem[],
  workDir: string,
  mergedPath: string
): Promise<{ ok: boolean; timelineLines: string[]; totalSec: number }> {
  const concatPath = join(workDir, `concat_${Date.now()}_${Math.random().toString(36).slice(2)}.txt`);
  const metaPath = join(workDir, `chapters_${Date.now()}_${Math.random().toString(36).slice(2)}.txt`);

  const concatContent = chunk.map((c) => `file '${resolve(c.filePath).replace(/'/g, "'\\''")}'`).join("\n") + "\n";
  writeFileSync(concatPath, concatContent, "utf8");

  let offsetSec = 0;
  const metaLines: string[] = [";FFMETADATA1"];
  const timelineLines: string[] = [];

  for (const clip of chunk) {
    const startMs = Math.floor(offsetSec * 1000);
    const endMs = Math.floor((offsetSec + clip.durationSec) * 1000);
    const realStart24 = formatLocalHMS(clip.seg.startTime);
    const realEnd24 = formatLocalHMS(clip.seg.endTime);
    const realStart12 = formatLocal12h(clip.seg.startTime);
    const durSec = Math.round(clip.durationSec);
    const title = `${realStart24} -> ${realEnd24} (${durSec}s)`;

    metaLines.push("[CHAPTER]", "TIMEBASE=1/1000", `START=${startMs}`, `END=${endMs}`, `title=${title}`);
    // Telegram Quick-Jump requires plain MM:SS (or H:MM:SS) separated by space, NOT inside <code> tags!
    timelineLines.push(`${formatOffset(offsetSec)} ▫️ ${realStart12} (${durSec}ث)`);

    offsetSec += clip.durationSec;
  }

  writeFileSync(metaPath, metaLines.join("\n") + "\n", "utf8");

  const proc = Bun.spawn(
    [
      "ffmpeg",
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-f",
      "concat",
      "-safe",
      "0",
      "-i",
      concatPath,
      "-i",
      metaPath,
      "-map_metadata",
      "1",
      "-c",
      "copy",
      "-movflags",
      "+faststart",
      mergedPath,
    ],
    { stdout: "inherit", stderr: "inherit" }
  );
  const rc = await proc.exited;
  return { ok: rc === 0 && existsSync(mergedPath) && statSync(mergedPath).size > 1024, timelineLines, totalSec: offsetSec };
}

async function main() {
  const passwordMd5 = createHash("md5").update(PASSWORD!).digest("hex");
  const { dateLabel, startTime, endTime } = getTargetDateWindow();

  console.log(
    `=== UniEase Fast Daily Motion Sync | Date: ${dateLabel} (UTC+${TZ_OFFSET_HOURS}) | Channels: ${CHANNELS.join(", ")} | TrimTail: ${TRIM_TAIL_SEC}s | MaxClip: ${MAX_CLIP_SEC}s ===`
  );

  console.log("1. Logging in to UniEase / EZCloud...");
  const authRes = await apiPost<LoginResponse>(
    GLOBAL_BASE_URL,
    "/openapi/user/account/token/get",
    { username: EMAIL, password: passwordMd5 }
  );

  const token = authRes.data?.accessToken;
  const serverAddress = authRes.data?.serverAddress || "ap.ezcloud.uniview.com";
  const regionalBaseUrl = `https://${serverAddress}`;
  if (!token) throw new Error(`Login failed: ${JSON.stringify(authRes)}`);

  console.log(`2. Fetching device list from ${regionalBaseUrl}/v4/m...`);
  const basicAuth = Buffer.from(`${EMAIL}:${passwordMd5}`).toString("base64");
  const devRes = await fetch(`${regionalBaseUrl}/v4/m`, {
    headers: { Authorization: `Basic ${basicAuth}` },
  });
  const devJson = (await devRes.json()) as { result: number; description: string; data?: CloudDevice[] };
  const devices = devJson.data || [];
  if (devices.length === 0) {
    await sendTelegramMessage(`⚠️ مفيش أجهزة متسجلة على حساب UniEase ليوم (${dateLabel}).`, { replyMarkup: MENU_BUTTON });
    return;
  }

  const device = devices[0];
  const deviceSerial = device.n.includes("_") ? device.n.split("_")[0] : device.sn.slice(0, 20);
  console.log(`Found device (${device.t || "XVR"}).`);

  const dayDir = join(OUTPUT_DIR, dateLabel);
  const rawDir = join(dayDir, "raw");
  const mergedDir = join(dayDir, "merged");
  mkdirSync(rawDir, { recursive: true });
  mkdirSync(mergedDir, { recursive: true });

  const sentState = await loadSentState();
  const specs: ClipSpec[] = [];
  const countsByChannel: Record<number, number> = {};
  let totalFoundAll = 0;
  let totalSkipped = 0;
  let totalRawSec = 0;
  let totalTrimmedSec = 0;

  for (const ch of CHANNELS) {
    console.log(`3. Querying motion records for Camera ${ch} (${getCameraName(ch)}) on ${dateLabel}...`);
    const recRes = await apiPost<{ code: number; data?: { recordList?: RecordSegment[] } }>(
      regionalBaseUrl,
      "/openapi/device/record/time/query",
      { deviceSerial, channelNo: ch, startTime, endTime },
      token
    );
    const motionSegs = (recRes.data?.recordList || []).filter((r) => r.recordType === 2);
    totalFoundAll += motionSegs.length;

    const newSegs = FORCE_REDOWNLOAD
      ? motionSegs
      : motionSegs.filter((seg) => !sentState.clips[makeClipKey(ch, seg)]);

    const skippedCh = motionSegs.length - newSegs.length;
    totalSkipped += skippedCh;
    countsByChannel[ch] = newSegs.length;
    console.log(`   Camera ${ch}: ${motionSegs.length} found, ${skippedCh} already sent (skipped), ${newSegs.length} new.`);

    newSegs.forEach((seg, idx) => {
      const dlEnd = computeDownloadEnd(seg);
      totalRawSec += seg.endTime - seg.startTime;
      totalTrimmedSec += dlEnd - seg.startTime;
      const outFile = join(rawDir, `ch${ch}_${String(idx + 1).padStart(3, "0")}_${seg.startTime}-${dlEnd}.mp4`);
      specs.push({ channel: ch, seg, dlEnd, outFile, arg: `${ch}:${seg.startTime}:${dlEnd}:${outFile}` });
    });
  }

  console.log(`   Smart Trim reduced total video from ${(totalRawSec / 60).toFixed(1)}m -> ${(totalTrimmedSec / 60).toFixed(1)}m!`);

  if (specs.length === 0) {
    const names = CHANNELS.map(getCameraName).join(" و ");
    if (totalSkipped > 0) {
      await sendTelegramMessage(
        [
          `✅ <b>كل تسجيلات يوم ${dateLabel} وصلتك بالفعل!</b>`,
          `📹 الكاميرات: ${names}`,
          `⏭ تم تخطي <b>${totalSkipped}</b> لقطة سبق إرسالها — مفيش أي حركة جديدة لحد دلوقتي.`,
        ].join("\n"),
        {
          replyMarkup: {
            inline_keyboard: [
              [
                {
                  text: "♻️ إعادة تحميل اليوم بالكامل (بدون تخطي)",
                  callback_data: `frun:${dateLabel}:${CHANNELS.join(",")}:${TRIM_TAIL_SEC}:${MAX_CLIP_SEC}`,
                },
              ],
              [{ text: "📋 القائمة الرئيسية", callback_data: "menu" }],
            ],
          },
        }
      );
    } else {
      await sendTelegramMessage(`📹 <b>ملخص الحركة (${dateLabel})</b>\nمفيش أي حركة اتسجلت على (${names}).`, {
        replyMarkup: MENU_BUTTON,
      });
    }
    return;
  }

  if (!existsSync("./p2p-downloader") || !DEVICE_PASSWORD) {
    throw new Error("p2p-downloader binary or UNIEASE_DEVICE_PASSWORD is missing.");
  }

  const camSummaryLine = CHANNELS.map((ch) => `📹 ${getCameraName(ch)}: <b>${countsByChannel[ch] || 0}</b> لقطة جديدة`).join(" | ");
  const skipLine = totalSkipped > 0 ? `⏭ تم تخطي <b>${totalSkipped}</b> لقطة اتبعتت قبل كده` : "";
  const trimNote = `⚡ اختصار الفراغ: ${(totalRawSec / 60).toFixed(0)} دقيقة ← <b>${(totalTrimmedSec / 60).toFixed(0)} دقيقة</b>`;

  const statusMsgId = await sendTelegramMessage(
    [
      `⏳ <b>جاري تحميل وإرسال تسجيلات يوم ${dateLabel}</b>`,
      camSummaryLine,
      skipLine,
      trimNote,
      "",
      `<code>${renderProgressBar(0, specs.length)}</code>`,
      `📥 تم تحميل: <b>0 / ${specs.length}</b> لقطة | 📤 مرسل: <b>0</b> فيديو`,
    ]
      .filter(Boolean)
      .join("\n"),
    { replyMarkup: RUNNING_BUTTONS }
  );

  let uploadChain: Promise<void> = Promise.resolve();
  let totalVideosSent = 0;
  const partCounterByChannel: Record<number, number> = {};
  const pendingByChannel: Record<number, { clips: ClipItem[]; bytes: number }> = {};

  function enqueueFlushChannel(ch: number) {
    const bucket = pendingByChannel[ch];
    if (!bucket || bucket.clips.length === 0) return;

    const chunk = bucket.clips.slice();
    bucket.clips = [];
    bucket.bytes = 0;

    partCounterByChannel[ch] = (partCounterByChannel[ch] || 0) + 1;
    const partNum = partCounterByChannel[ch];
    const camName = getCameraName(ch);

    uploadChain = uploadChain.then(async () => {
      const mergedPath = join(mergedDir, `camera${ch}_${dateLabel}_part${partNum}.mp4`);
      console.log(`   [STREAM-MERGE] Merging كاميرا ${camName} (جزء ${partNum}, ${chunk.length} clips)...`);
      const { ok, timelineLines, totalSec } = await mergeChunkWithChapters(chunk, rawDir, mergedPath);
      if (!ok) {
        console.warn(`   [STREAM-MERGE] Failed merging Camera ${ch} part ${partNum}`);
        return;
      }

      const header = [
        `📹 <b>كاميرا ${camName} — جزء ${partNum}</b>`,
        `📅 ${dateLabel} | 🎬 ${chunk.length} لقطة | ⏱ ${formatOffset(totalSec)}`,
        `👇 اضغط على أي توقيت للانتقال مباشرة:`,
        "",
      ].join("\n");

      // Pack as many clickable Quick-Jump timestamps as possible directly inside the video caption (<= 1024 chars)
      let caption = header;
      const overflowLines: string[] = [];
      for (const line of timelineLines) {
        if (overflowLines.length === 0 && caption.length + line.length + 1 <= 1020) {
          caption += line + "\n";
        } else {
          overflowLines.push(line);
        }
      }

      const videoMsgId = await sendTelegramVideo(mergedPath, caption.trim(), totalSec, MENU_BUTTON);
      if (videoMsgId) {
        totalVideosSent++;
        // Record all clips in this chunk as sent in private Gist immediately!
        const nowUnix = Math.floor(Date.now() / 1000);
        for (const clip of chunk) {
          sentState.clips[makeClipKey(clip.channel, clip.seg)] = nowUnix;
        }
        await saveSentState(sentState);

        // If there are overflow lines, send them as a DIRECT REPLY to the video so Telegram STILL makes timestamps clickable!
        if (overflowLines.length > 0) {
          let msgBuf = `⏱ <b>تكملة تايم لاين ${camName} (جزء ${partNum}):</b>\n`;
          for (const line of overflowLines) {
            if (msgBuf.length + line.length + 2 > 3900) {
              await sendTelegramMessage(msgBuf.trim(), { replyToMessageId: videoMsgId });
              msgBuf = "";
            }
            msgBuf += line + "\n";
          }
          if (msgBuf.trim()) {
            await sendTelegramMessage(msgBuf.trim(), { replyToMessageId: videoMsgId });
          }
        }
        console.log(`   [STREAM-SEND] Sent كاميرا ${camName} part ${partNum} (msg_id=${videoMsgId})!`);
      }
    });
  }

  console.log(`4. Downloading ${specs.length} trimmed motion clips via Uniview P2P SDK (streaming to Telegram)...`);
  const dlProc = Bun.spawn(
    [
      "./p2p-downloader",
      serverAddress,
      EMAIL!,
      PASSWORD!,
      device.n,
      DEVICE_PASSWORD,
      ...specs.map((s) => s.arg),
    ],
    {
      env: {
        ...process.env,
        LD_LIBRARY_PATH: `./sdk/lib:${process.env.LD_LIBRARY_PATH || ""}`,
      },
      stdout: "pipe",
      stderr: "inherit",
    }
  );

  let lastEditAt = 0;
  let downloadedOk = 0;
  let activeChannel = 0;
  const reader = dlProc.stdout.getReader();
  const decoder = new TextDecoder();
  let lineBuffer = "";

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    lineBuffer += decoder.decode(value, { stream: true });
    const lines = lineBuffer.split("\n");
    lineBuffer = lines.pop() || "";

    for (const line of lines) {
      if (line.startsWith("PROGRESS:")) {
        const parts = line.split(":");
        const current = Number(parts[1] || "0");
        const total = Number(parts[2] || specs.length);
        const ch = Number(parts[3] || "0");
        const status = parts[4]?.trim();
        const spec = specs[current - 1];

        if (activeChannel !== 0 && activeChannel !== ch) {
          enqueueFlushChannel(activeChannel);
        }
        activeChannel = ch;

        if (status === "ok" && spec && existsSync(spec.outFile) && statSync(spec.outFile).size > 1024) {
          downloadedOk++;
          const sizeBytes = statSync(spec.outFile).size;
          const dur = await probeDuration(spec.outFile, spec.dlEnd - spec.seg.startTime);

          if (!pendingByChannel[ch]) pendingByChannel[ch] = { clips: [], bytes: 0 };
          if (pendingByChannel[ch].clips.length > 0 && pendingByChannel[ch].bytes + sizeBytes > MAX_CHUNK_BYTES) {
            enqueueFlushChannel(ch);
          }
          pendingByChannel[ch].clips.push({
            channel: ch,
            seg: spec.seg,
            filePath: spec.outFile,
            sizeBytes,
            durationSec: dur,
          });
          pendingByChannel[ch].bytes += sizeBytes;
        }

        const bar = renderProgressBar(current, total);
        console.log(`   ${bar} (${current}/${total}) | كاميرا ${getCameraName(ch)} [${status}] | مرسل: ${totalVideosSent}`);

        const now = Date.now();
        if (current === total || now - lastEditAt >= 3500) {
          lastEditAt = now;
          await editTelegramMessage(
            statusMsgId,
            [
              `⏳ <b>جاري تحميل وإرسال تسجيلات يوم ${dateLabel}</b>`,
              camSummaryLine,
              trimNote,
              "",
              `<code>${bar}</code>`,
              `📥 تم تحميل: <b>${current} / ${total}</b> لقطة (نجح: ${downloadedOk})`,
              `📤 تم إرسال حتى الآن: <b>${totalVideosSent}</b> فيديو مدمج`,
              ch > 0 ? `🎥 الكاميرا الحالية: <b>${getCameraName(ch)}</b>` : "",
            ]
              .filter(Boolean)
              .join("\n"),
            RUNNING_BUTTONS
          );
        }
      } else if (line.trim()) {
        console.log(line);
      }
    }
  }
  await dlProc.exited;

  for (const ch of CHANNELS) {
    enqueueFlushChannel(ch);
  }

  await editTelegramMessage(
    statusMsgId,
    [
      `📤 <b>خلص التحميل (${downloadedOk}/${specs.length}) — جاري رفع آخر الأجزاء ليوم ${dateLabel}...</b>`,
      camSummaryLine,
      `<code>${renderProgressBar(specs.length, specs.length)}</code>`,
    ].join("\n")
  );

  await uploadChain;

  await editTelegramMessage(
    statusMsgId,
    [
      `✅ <b>تم إرسال كل تسجيلات الحركة ليوم ${dateLabel} بنجاح!</b>`,
      camSummaryLine,
      trimNote,
      `📥 لقطات تم تحميلها: <b>${downloadedOk} / ${specs.length}</b>`,
      `📤 إجمالي الفيديوهات المدمجة المرسلة: <b>${totalVideosSent}</b>`,
    ].join("\n"),
    MENU_BUTTON
  );

  console.log("All cameras processed and sent to Telegram!");
}

main().catch(async (err) => {
  console.error(err);
  await sendTelegramMessage(`❌ حصل خطأ أثناء سحب تسجيلات الكاميرات:\n<code>${String(err).slice(0, 500)}</code>`, {
    replyMarkup: MENU_BUTTON,
  });
  process.exit(1);
});
