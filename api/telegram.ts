const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || "";
const ALLOWED_CHAT_ID = process.env.TELEGRAM_CHAT_ID || "";
const WEBHOOK_SECRET = process.env.TELEGRAM_WEBHOOK_SECRET || "";
const GH_TOKEN = process.env.GH_TOKEN || "";
const GH_REPO = process.env.GH_REPO || "domz-1/uniease-api";
const WORKFLOW_FILE = "motion-records.yml";
const TZ_OFFSET_MS = 2 * 3600 * 1000; // Africa/Cairo UTC+2

const ARABIC_DAYS = ["الأحد", "الإثنين", "الثلاثاء", "الأربعاء", "الخميس", "الجمعة", "السبت"];

function getCairoDate(daysAgo = 0): { iso: string; label: string } {
  const d = new Date(Date.now() + TZ_OFFSET_MS);
  d.setUTCDate(d.getUTCDate() - daysAgo);
  const iso = d.toISOString().slice(0, 10);
  const dayName = ARABIC_DAYS[d.getUTCDay()];
  const prefix = daysAgo === 0 ? "اليوم" : daysAgo === 1 ? "أمس" : dayName;
  return { iso, label: `${prefix} (${iso})` };
}

function formatChannelLabel(ch: string): string {
  if (ch === "1,2") return "البوابة + باب الشقة";
  if (ch === "1") return "البوابة فقط";
  if (ch === "2") return "باب الشقة فقط";
  return `كاميرا ${ch}`;
}

function formatModeLabel(trim: string, max: string): string {
  if (max === "15") return "⚡ سريع جداً (أول 15 ثانية)";
  if (trim === "45" && max === "0") return "🎬 متوازن ذكي (قص الفراغ)";
  return "🎞 كامل بدون قص";
}

async function tgApi(method: string, payload: Record<string, unknown>) {
  const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  return res.json();
}

async function ghApi(path: string, method = "GET", body?: Record<string, unknown>) {
  const res = await fetch(`https://api.github.com/repos/${GH_REPO}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${GH_TOKEN}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 204) return { ok: true, status: 204 };
  const text = await res.text();
  try {
    return { ok: res.ok, status: res.status, data: JSON.parse(text) };
  } catch {
    return { ok: res.ok, status: res.status, data: text };
  }
}

function buildMainMenu() {
  const today = getCairoDate(0);
  const yesterday = getCairoDate(1);
  return {
    text: [
      "🎥 <b>أهلاً يا أدهم — نظام متابعة الكاميرات</b>",
      "🚪 كاميرا 1: <b>البوابة</b> | 🏠 كاميرا 2: <b>باب الشقة</b>",
      "",
      "اختار عايز تعمل إيه من الأزرار دي (أو ابعتلي أي تاريخ زي <code>2026-12-05</code>):",
    ].join("\n"),
    reply_markup: {
      inline_keyboard: [
        [
          { text: `📅 اليوم (${today.iso.slice(5)})`, callback_data: `cam:${today.iso}` },
          { text: `⏮ أمس (${yesterday.iso.slice(5)})`, callback_data: `cam:${yesterday.iso}` },
        ],
        [{ text: "🗓 اختيار يوم من آخر 7 أيام", callback_data: "dates" }],
        [
          { text: "📊 حالة التشغيل", callback_data: "status" },
          { text: "🛑 إيقاف التشغيل", callback_data: "cancel" },
        ],
      ],
    },
  };
}

function buildDatesMenu() {
  const rows: Array<Array<{ text: string; callback_data: string }>> = [];
  for (let i = 0; i < 7; i += 2) {
    const d1 = getCairoDate(i);
    const row = [{ text: `📅 ${d1.label}`, callback_data: `cam:${d1.iso}` }];
    if (i + 1 < 7) {
      const d2 = getCairoDate(i + 1);
      row.push({ text: `📅 ${d2.label}`, callback_data: `cam:${d2.iso}` });
    }
    rows.push(row);
  }
  rows.push([{ text: "🔙 القائمة الرئيسية", callback_data: "menu" }]);
  return {
    text: "🗓 <b>اختار اليوم اللي عايز تسجيلاته:</b>\n<i>(أو ابعتلي أي تاريخ بصيغة YYYY-MM-DD)</i>",
    reply_markup: { inline_keyboard: rows },
  };
}

function buildCameraMenu(dateIso: string) {
  return {
    text: `📅 <b>اليوم المختار:</b> <code>${dateIso}</code>\n\nاختار الكاميرا اللي عايز تسحب منها تسجيلات الحركة:`,
    reply_markup: {
      inline_keyboard: [
        [{ text: "📹 الكاميرتين معاً (البوابة + باب الشقة)", callback_data: `mode:${dateIso}:1,2` }],
        [
          { text: "🚪 البوابة فقط", callback_data: `mode:${dateIso}:1` },
          { text: "🏠 باب الشقة فقط", callback_data: `mode:${dateIso}:2` },
        ],
        [{ text: "🔙 رجوع لاختيار اليوم", callback_data: "dates" }],
      ],
    },
  };
}

function buildModeMenu(dateIso: string, channels: string) {
  return {
    text: [
      `📅 <b>اليوم:</b> <code>${dateIso}</code>`,
      `📹 <b>الكاميرا:</b> ${formatChannelLabel(channels)}`,
      "",
      "⚙️ <b>اختار سرعة وجودة التلخيص:</b>",
    ].join("\n"),
    reply_markup: {
      inline_keyboard: [
        [{ text: "⚡ سريع جداً (أول 15 ثانية من كل حركة)", callback_data: `run:${dateIso}:${channels}:0:15` }],
        [{ text: "🎬 متوازن ذكي (قص الفراغ فقط — موصى به)", callback_data: `run:${dateIso}:${channels}:45:0` }],
        [{ text: "🎞 كامل بدون قص (أبطأ)", callback_data: `run:${dateIso}:${channels}:0:0` }],
        [{ text: "🔙 رجوع لاختيار الكاميرا", callback_data: `cam:${dateIso}` }],
      ],
    },
  };
}

async function renderStatus() {
  const res = await ghApi(`/actions/workflows/${WORKFLOW_FILE}/runs?per_page=4`);
  const runs = (res.data?.workflow_runs || []) as Array<{
    id: number;
    status: string;
    conclusion: string | null;
    created_at: string;
    html_url: string;
  }>;

  if (runs.length === 0) {
    return {
      text: "📊 <b>حالة التشغيل:</b>\nمفيش أي عمليات تشغيل مسجلة لحد دلوقتي.",
      reply_markup: {
        inline_keyboard: [[{ text: "📋 القائمة الرئيسية", callback_data: "menu" }]],
      },
    };
  }

  const lines = runs.map((r, i) => {
    const icon =
      r.status === "in_progress"
        ? "🟢 شغال دلوقتي"
        : r.status === "queued"
          ? "🟡 في الانتظار"
          : r.conclusion === "success"
            ? "✅ نجح"
            : r.conclusion === "cancelled"
              ? "⚪ اتلغى"
              : "❌ فشل";
    const t = new Date(new Date(r.created_at).getTime() + TZ_OFFSET_MS).toISOString().replace("T", " ").slice(5, 16);
    return `${i + 1}. ${icon} — <code>${t}</code>`;
  });

  const hasActive = runs.some((r) => r.status === "in_progress" || r.status === "queued");
  const buttons: Array<Array<{ text: string; callback_data: string }>> = [
    [{ text: "🔄 تحديث الحالة", callback_data: "status" }],
  ];
  if (hasActive) {
    buttons[0].push({ text: "🛑 إيقاف الشغال", callback_data: "cancel" });
  }
  buttons.push([{ text: "📋 القائمة الرئيسية", callback_data: "menu" }]);

  return {
    text: `📊 <b>آخر عمليات سحب التسجيلات على GitHub Cloud:</b>\n\n${lines.join("\n")}`,
    reply_markup: { inline_keyboard: buttons },
  };
}

async function cancelActiveRuns(): Promise<number> {
  const res = await ghApi(`/actions/workflows/${WORKFLOW_FILE}/runs?per_page=10`);
  const runs = (res.data?.workflow_runs || []) as Array<{ id: number; status: string }>;
  const active = runs.filter((r) => r.status === "in_progress" || r.status === "queued");
  for (const r of active) {
    await ghApi(`/actions/runs/${r.id}/cancel`, "POST");
  }
  return active.length;
}

export default async function handler(req: any, res: any) {
  if (req.method !== "POST") {
    return res.status(200).json({ ok: true, service: "uniease-telegram-bot" });
  }

  if (WEBHOOK_SECRET && req.headers["x-telegram-bot-api-secret-token"] !== WEBHOOK_SECRET) {
    return res.status(401).json({ error: "Unauthorized" });
  }

  const update = req.body;
  if (!update) return res.status(200).json({ ok: true });

  // Handle Inline Keyboard button presses
  if (update.callback_query) {
    const cq = update.callback_query;
    const chatId = String(cq.message?.chat?.id || "");
    const messageId = cq.message?.message_id;
    const data = String(cq.data || "");

    if (ALLOWED_CHAT_ID && chatId !== ALLOWED_CHAT_ID) {
      await tgApi("answerCallbackQuery", { callback_query_id: cq.id, text: "غير مصرح لك.", show_alert: true });
      return res.status(200).json({ ok: true });
    }

    await tgApi("answerCallbackQuery", { callback_query_id: cq.id });

    const editOrSend = async (view: { text: string; reply_markup: unknown }, forceNew = false) => {
      if (!forceNew && messageId && !cq.message?.video) {
        const edited = await tgApi("editMessageText", {
          chat_id: chatId,
          message_id: messageId,
          text: view.text,
          parse_mode: "HTML",
          reply_markup: view.reply_markup,
        });
        if (edited?.ok) return;
      }
      await tgApi("sendMessage", {
        chat_id: chatId,
        text: view.text,
        parse_mode: "HTML",
        reply_markup: view.reply_markup,
      });
    };

    if (data === "menu") {
      await editOrSend(buildMainMenu(), Boolean(cq.message?.video));
    } else if (data === "dates") {
      await editOrSend(buildDatesMenu());
    } else if (data.startsWith("cam:")) {
      const dateIso = data.slice(4);
      await editOrSend(buildCameraMenu(dateIso));
    } else if (data.startsWith("mode:")) {
      const [, dateIso, channels] = data.split(":");
      await editOrSend(buildModeMenu(dateIso, channels));
    } else if (data.startsWith("run:") || data.startsWith("frun:")) {
      const isForce = data.startsWith("frun:");
      const [, dateIso, channels, trimTail, maxClip] = data.split(":");
      const dispatch = await ghApi(`/actions/workflows/${WORKFLOW_FILE}/dispatches`, "POST", {
        ref: "master",
        inputs: {
          target_date: dateIso,
          channels,
          stream_index: "1",
          trim_tail_sec: trimTail,
          max_clip_sec: maxClip,
          force_redownload: isForce ? "true" : "false",
        },
      });

      if (dispatch.ok) {
        await editOrSend({
          text: [
            isForce ? "♻️ <b>تم بدء إعادة تحميل اليوم بالكامل على GitHub Cloud!</b>" : "🚀 <b>تم بدء السحب على GitHub Cloud بنجاح!</b>",
            "",
            `📅 <b>اليوم:</b> <code>${dateIso}</code>`,
            `📹 <b>الكاميرا:</b> ${formatChannelLabel(channels)}`,
            `⚙️ <b>الوضع:</b> ${formatModeLabel(trimTail, maxClip)}`,
            isForce ? "🔄 تخطي السابق: <b>معطّل (إعادة تحميل الكل)</b>" : "⏭ تخطي السابق: <b>مفعّل (الجديد فقط)</b>",
            "",
            "⏳ خلال ~30 ثانية هيظهرلك شريط التقدم (Progress Bar) والفيديوهات هتوصل أول بأول بالتايم لاين القابل للضغط.",
          ].join("\n"),
          reply_markup: {
            inline_keyboard: [
              [
                { text: "📊 متابعة الحالة", callback_data: "status" },
                { text: "🛑 إيقاف التشغيل", callback_data: "cancel" },
              ],
              [{ text: "📋 القائمة الرئيسية", callback_data: "menu" }],
            ],
          },
        });
      } else {
        await editOrSend({
          text: `❌ فشل تشغيل الـ GitHub Action (كود ${dispatch.status}). جرب تاني بعد لحظة.`,
          reply_markup: { inline_keyboard: [[{ text: "📋 القائمة الرئيسية", callback_data: "menu" }]] },
        });
      }
    } else if (data === "status") {
      await editOrSend(await renderStatus());
    } else if (data === "cancel") {
      const count = await cancelActiveRuns();
      await editOrSend({
        text:
          count > 0
            ? `🛑 <b>تم إيقاف ${count} عملية تشغيل جارية على GitHub Cloud.</b>`
            : "ℹ️ مفيش أي عملية شغالة حالياً عشان نوقفها.",
        reply_markup: { inline_keyboard: [[{ text: "📋 القائمة الرئيسية", callback_data: "menu" }]] },
      });
    }

    return res.status(200).json({ ok: true });
  }

  // Handle text commands and manual date input
  if (update.message) {
    const msg = update.message;
    const chatId = String(msg.chat?.id || "");
    const text = String(msg.text || "").trim();

    if (ALLOWED_CHAT_ID && chatId !== ALLOWED_CHAT_ID) {
      return res.status(200).json({ ok: true });
    }

    const send = (view: { text: string; reply_markup?: unknown }) =>
      tgApi("sendMessage", {
        chat_id: chatId,
        text: view.text,
        parse_mode: "HTML",
        ...(view.reply_markup ? { reply_markup: view.reply_markup } : {}),
      });

    if (text === "/start" || text === "/menu" || text === "القائمة") {
      await send(buildMainMenu());
    } else if (text === "/today" || text === "اليوم") {
      await send(buildCameraMenu(getCairoDate(0).iso));
    } else if (text === "/yesterday" || text === "أمس" || text === "امبارح") {
      await send(buildCameraMenu(getCairoDate(1).iso));
    } else if (text === "/status") {
      await send(await renderStatus());
    } else if (text === "/cancel") {
      const count = await cancelActiveRuns();
      await send({
        text: count > 0 ? `🛑 تم إيقاف ${count} عملية شغالة.` : "ℹ️ مفيش عمليات شغالة حالياً.",
        reply_markup: { inline_keyboard: [[{ text: "📋 القائمة الرئيسية", callback_data: "menu" }]] },
      });
    } else if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
      await send(buildCameraMenu(text));
    } else {
      await send(buildMainMenu());
    }
  }

  return res.status(200).json({ ok: true });
}
