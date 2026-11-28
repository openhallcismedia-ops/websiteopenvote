// --- АНТИ-СПАМ И ЗАЩИТА ОТ НАКРУТКИ (вставить в server.js / index.js на Render) ---

const rateBuckets = new Map(); // ключ -> массив timestamp'ов
const voteRegistry = new Set(); // `${projectLower}::guest::${guestId}` и `${projectLower}::ip::${ip}`

function getClientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.length > 0) {
    return forwarded.split(',')[0].trim();
  }
  return req.socket?.remoteAddress || 'unknown';
}

function checkRateLimit(key, maxRequests, windowMs) {
  const now = Date.now();
  const timestamps = (rateBuckets.get(key) || []).filter(ts => now - ts < windowMs);
  if (timestamps.length >= maxRequests) {
    const retryAfterSec = Math.ceil((windowMs - (now - timestamps[0])) / 1000);
    return { allowed: false, retryAfterSec };
  }
  timestamps.push(now);
  rateBuckets.set(key, timestamps);
  return { allowed: true, retryAfterSec: 0 };
}

function isSpamPayload(text) {
  const clean = String(text || '').trim();
  if (!clean) return false;
  if (/(.)\1{6,}/i.test(clean)) return true;
  const words = clean.split(/\s+/).filter(Boolean);
  if (words.length >= 4 && new Set(words.map(w => w.toLowerCase())).size === 1) {
    return true;
  }
  if (/(free\s*(crypto|money|tokens|airdrop)|dm\s+me|whatsapp\s+group|t\.me\/|http:\/\/|https:\/\/)/i.test(clean)) {
    return true;
  }
  return false;
}

// Периодическая очистка старых записей rate limit (раз в 15 минут)
setInterval(() => {
  const now = Date.now();
  for (const [key, list] of rateBuckets.entries()) {
    const fresh = list.filter(ts => now - ts < 3600000);
    if (fresh.length === 0) rateBuckets.delete(key);
    else rateBuckets.set(key, fresh);
  }
}, 15 * 60 * 1000);

// --- ПРИМЕР ИНТЕГРАЦИИ В POST /api/review ---
app.post('/api/review', async (req, res) => {
  try {
    const ip = getClientIp(req);
    const guestId = String(req.body.guestId || req.body.guest_id || '').trim();
    const guestName = String(req.body.guestName || 'Guest').trim().slice(0, 30);
    const project = String(req.body.project || '').trim();
    const score = Number(req.body.score);
    const verdict = String(req.body.verdict || '').trim().slice(0, 40);
    const comment = String(req.body.comment || '').trim().slice(0, 280);
    const criteria = req.body.criteria || null;

    if (!guestId || !project || !Number.isFinite(score) || score < 1 || score > 10) {
      return res.status(400).json({ error: 'Invalid rating payload' });
    }

    if (isSpamPayload(comment) || isSpamPayload(guestName)) {
      return res.status(400).json({ error: 'Spam content detected' });
    }

    // 1. Защита от частых запросов: не чаще 1 раза в 15 сек и не более 15 в час
    const burstCheck = checkRateLimit(`rev_burst:${ip}`, 1, 15 * 1000);
    if (!burstCheck.allowed) {
      return res.status(429).json({ error: `Too fast. Wait ${burstCheck.retryAfterSec}s` });
    }
    const hourlyCheck = checkRateLimit(`rev_hour:${ip}`, 15, 60 * 60 * 1000);
    if (!hourlyCheck.allowed) {
      return res.status(429).json({ error: 'Hourly rating limit reached' });
    }

    // 2. Защита от накрутки одного проекта с одного guestId или IP
    const projKey = project.toLowerCase();
    const guestVoteKey = `${projKey}::guest::${guestId}`;
    const ipVoteKey = `${projKey}::ip::${ip}`;

    if (voteRegistry.has(guestVoteKey) || voteRegistry.has(ipVoteKey)) {
      return res.status(409).json({ error: 'You have already rated this project' });
    }

    // Если у вас подключена БД (PostgreSQL / Mongo / SQLite), дополнительно проверьте в таблице reviews:
    // const existing = await db.query('SELECT 1 FROM reviews WHERE project = $1 AND (guest_id = $2 OR ip_address = $3)', [project, guestId, ip]);
    // if (existing.rows.length > 0) return res.status(409).json({ error: 'Already rated' });

    voteRegistry.add(guestVoteKey);
    voteRegistry.add(ipVoteKey);

    // Сохранение отзыва в вашу БД / массив (обязательно сохраняйте criteria и guest_id)
    const newReview = {
      guest_id: guestId,
      author_name: guestName,
      project,
      score: Math.round(score * 10) / 10,
      criteria,
      verdict,
      comment,
      ip_address: ip,
      created_at: new Date().toISOString()
    };

    // await saveReviewToDb(newReview);
    return res.status(201).json({ ok: true, review: newReview });
  } catch (err) {
    return res.status(500).json({ error: 'Server error' });
  }
});

// --- ПРИМЕР ИНТЕГРАЦИИ В POST /api/projects ---
app.post('/api/projects', async (req, res) => {
  try {
    const ip = getClientIp(req);
    const guestId = String(req.body.guestId || req.body.guest_id || '').trim();
    const guestName = String(req.body.guestName || 'Creator').trim().slice(0, 30);
    const name = String(req.body.name || '').trim().slice(0, 80);
    const description = String(req.body.description || '').trim().slice(0, 500);

    if (!guestId || !name || description.length < 15) {
      return res.status(400).json({ error: 'Project name and description (15+ chars) required' });
    }

    if (isSpamPayload(name) || isSpamPayload(description)) {
      return res.status(400).json({ error: 'Spam content detected' });
    }

    // Максимум 3 новых проекта в час с одного IP и не чаще 1 раза в 30 секунд
    const burstCheck = checkRateLimit(`proj_burst:${ip}`, 1, 30 * 1000);
    if (!burstCheck.allowed) {
      return res.status(429).json({ error: `Wait ${burstCheck.retryAfterSec}s before next submission` });
    }
    const hourlyCheck = checkRateLimit(`proj_hour:${ip}`, 3, 60 * 60 * 1000);
    if (!hourlyCheck.allowed) {
      return res.status(429).json({ error: 'Hourly project submission limit reached' });
    }

    // Далее ваша текущая логика проверки дубликата названия (409) и сохранения проекта
    // ...
  } catch (err) {
    return res.status(500).json({ error: 'Server error' });
  }
});
