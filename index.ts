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
const TRIM_TAIL_SEC = Number(process.env.UNIEASE_TRIM_TAIL_SEC || "45"); // Trim empty XVR post-record tail
const MIN_CLIP_SEC = Number(process.env.UNIEASE_MIN_CLIP_SEC || "15");
const MAX_CLIP_SEC = Number(process.env.UNIEASE_MAX_CLIP_SEC || "0"); // 0 = no cap
const MAX_CHUNK_BYTES = 40 * 1024 * 1024; // Flush & send to Telegram as soon as chunk hits ~40MB (under 50MB limit)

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
    return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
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

async function sendTelegramMessage(text: string): Promise<number | null> {
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) return null;
  const res = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: TELEGRAM_CHAT_ID,
      text,
      parse_mode: "HTML",
    }),
  });
  if (!res.ok) {
    console.warn(`Telegram sendMessage failed: ${await res.text()}`);
    return null;
  }
  const data = (await res.json()) as { ok?: boolean; result?: { message_id?: number } };
  return data.result?.message_id ?? null;
}

async function editTelegramMessage(messageId: number | null, text: string): Promise<void> {
  if (!messageId || !TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) return;
  const res = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/editMessageText`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: TELEGRAM_CHAT_ID,
      message_id: messageId,
      text,
      parse_mode: "HTML",
    }),
  });
  if (!res.ok) {
    const errText = await res.text();
    if (!errText.includes("message is not modified")) {
      console.warn(`Telegram editMessageText failed: ${errText}`);
    }
  }
}

async function sendTelegramVideo(filePath: string, caption: string): Promise<boolean> {
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) return false;
  const form = new FormData();
  form.append("chat_id", TELEGRAM_CHAT_ID);
  form.append("caption", caption.slice(0, 1024));
  form.append("parse_mode", "HTML");
  form.append("supports_streaming", "true");
  form.append("video", Bun.file(filePath));

  const res = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendVideo`, {
    method: "POST",
    body: form,
  });
  if (!res.ok) {
    console.warn(`Telegram sendVideo failed for ${filePath}: ${await res.text()}`);
    return false;
  }
  return true;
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
    const realStart = formatLocalHMS(clip.seg.startTime);
    const realEnd = formatLocalHMS(clip.seg.endTime);
    const durSec = Math.round(clip.durationSec);
    const title = `${realStart} -> ${realEnd} (${durSec}s)`;

    metaLines.push("[CHAPTER]", "TIMEBASE=1/1000", `START=${startMs}`, `END=${endMs}`, `title=${title}`);
    timelineLines.push(`${formatOffset(offsetSec)} — ${realStart} → ${realEnd} (${durSec}s)`);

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
    await sendTelegramMessage(`⚠️ مفيش أجهزة متسجلة على حساب UniEase ليوم (${dateLabel}).`);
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

  const specs: ClipSpec[] = [];
  const countsByChannel: Record<number, number> = {};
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
    countsByChannel[ch] = motionSegs.length;
    console.log(`   Camera ${ch}: ${motionSegs.length} motion clips found.`);

    motionSegs.forEach((seg, idx) => {
      const dlEnd = computeDownloadEnd(seg);
      totalRawSec += seg.endTime - seg.startTime;
      totalTrimmedSec += dlEnd - seg.startTime;
      const outFile = join(rawDir, `ch${ch}_${String(idx + 1).padStart(3, "0")}_${seg.startTime}-${dlEnd}.mp4`);
      specs.push({ channel: ch, seg, dlEnd, outFile, arg: `${ch}:${seg.startTime}:${dlEnd}:${outFile}` });
    });
  }

  console.log(
    `   Smart Trim reduced total video from ${(totalRawSec / 60).toFixed(1)}m -> ${(totalTrimmedSec / 60).toFixed(1)}m!`
  );

  if (specs.length === 0) {
    const names = CHANNELS.map(getCameraName).join(" و ");
    await sendTelegramMessage(`📹 <b>ملخص الحركة (${dateLabel})</b>\nمفيش أي حركة اتسجلت على (${names}).`);
    return;
  }

  if (!existsSync("./p2p-downloader") || !DEVICE_PASSWORD) {
    throw new Error("p2p-downloader binary or UNIEASE_DEVICE_PASSWORD is missing.");
  }

  const camSummaryLine = CHANNELS.map((ch) => `📹 ${getCameraName(ch)}: <b>${countsByChannel[ch] || 0}</b> لقطة`).join(" | ");
  const trimNote = `⚡ تم اختصار الفراغ: ${(totalRawSec / 60).toFixed(0)} دقيقة ← <b>${(totalTrimmedSec / 60).toFixed(0)} دقيقة</b>`;

  const statusMsgId = await sendTelegramMessage(
    [
      `⏳ <b>جاري تحميل وإرسال فيديوهات الحركة ليوم ${dateLabel}</b>`,
      camSummaryLine,
      trimNote,
      "",
      `<code>${renderProgressBar(0, specs.length)}</code>`,
      `📥 تم تحميل: <b>0 / ${specs.length}</b> لقطة | 📤 تم إرسال: <b>0</b> فيديو`,
    ].join("\n")
  );

  // Streaming upload queue: merges and sends chunks to Telegram in chronological order while downloads keep running!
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
        `📹 <b>كاميرا ${camName} — ملخص الحركة (جزء ${partNum})</b>`,
        `📅 اليوم: <b>${dateLabel}</b> | 🎬 ${chunk.length} لقطة | ⏱ المدة: ${formatOffset(totalSec)}`,
        "",
        "<b>⏱ التايم لاين (اضغط على التوقيت للانتقال مباشرة):</b>",
      ].join("\n");

      const fullCaption = `${header}\n${timelineLines.join("\n")}`;

      if (fullCaption.length <= 1024) {
        const sent = await sendTelegramVideo(mergedPath, fullCaption);
        if (sent) totalVideosSent++;
      } else {
        const shortCaption = [
          `📹 <b>كاميرا ${camName} — ملخص الحركة (جزء ${partNum})</b>`,
          `📅 اليوم: <b>${dateLabel}</b> | 🎬 ${chunk.length} لقطة | ⏱ المدة: ${formatOffset(totalSec)}`,
          "⬇️ التايم لاين الكامل في الرسالة اللي بعدها",
        ].join("\n");
        const sent = await sendTelegramVideo(mergedPath, shortCaption);
        if (sent) totalVideosSent++;

        let msgBuf = `⏱ <b>تايم لاين كاميرا ${camName} (${dateLabel} — جزء ${partNum}):</b>\n`;
        for (const line of timelineLines) {
          if (msgBuf.length + line.length + 2 > 3900) {
            await sendTelegramMessage(msgBuf);
            msgBuf = "";
          }
          msgBuf += line + "\n";
        }
        if (msgBuf.trim()) await sendTelegramMessage(msgBuf);
      }
      console.log(`   [STREAM-SEND] Sent كاميرا ${camName} part ${partNum} to Telegram!`);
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

        // If we switched from previous camera to a new camera, flush previous camera's remaining clips immediately!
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
              `⏳ <b>جاري تحميل وإرسال فيديوهات الحركة ليوم ${dateLabel}</b>`,
              camSummaryLine,
              trimNote,
              "",
              `<code>${bar}</code>`,
              `📥 تم تحميل: <b>${current} / ${total}</b> لقطة (نجح: ${downloadedOk})`,
              `📤 تم إرسال حتى الآن: <b>${totalVideosSent}</b> فيديو مدمج`,
              ch > 0 ? `🎥 الكاميرا الحالية: <b>${getCameraName(ch)}</b>` : "",
            ]
              .filter(Boolean)
              .join("\n")
          );
        }
      } else if (line.trim()) {
        console.log(line);
      }
    }
  }
  await dlProc.exited;

  // Flush all remaining buffered clips for every camera
  for (const ch of CHANNELS) {
    enqueueFlushChannel(ch);
  }

  await editTelegramMessage(
    statusMsgId,
    [
      `📤 <b>خلص التحميل (${downloadedOk}/${specs.length}) — جاري رفع آخر الأجزاء لتليجرام ليوم ${dateLabel}...</b>`,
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
    ].join("\n")
  );

  console.log("All cameras processed and sent to Telegram!");
}

main().catch(async (err) => {
  console.error(err);
  await sendTelegramMessage(`❌ حصل خطأ أثناء سحب تسجيلات الكاميرات:\n<code>${String(err).slice(0, 500)}</code>`);
  process.exit(1);
});
