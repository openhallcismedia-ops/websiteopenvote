// --- АНТИ-СПАМ, УЧЁТ РЕЦЕНЗИЙ БЕЗ УЧЁТА МОДЕРАЦИИ И ЗАЩИТА ОТ НАКРУТКИ ---

const rateBuckets = new Map();   // key -> number[]
const countedVotes = new Set();  // `${projectLower}::guest::${guestId}` и `${projectLower}::ip::${ip}`

// Если у вас есть массив или БД, замените эти заглушки на свои реальные запросы:
// Например, если проекты и отзывы хранятся в памяти/файле/БД:
const projectsStore = global.__openhallProjects || [];
const reviewsStore = global.__openhallReviews || [];
global.__openhallProjects = projectsStore;
global.__openhallReviews = reviewsStore;

// При старте сервера помечаем все существующие отзывы (любого статуса) как уже засчитанные
for (const r of reviewsStore) {
  const pKey = String(r.project || '').trim().toLowerCase();
  if (!pKey) continue;
  if (r.guest_id) countedVotes.add(`${pKey}::guest::${String(r.guest_id).trim()}`);
  if (r.ip_address) countedVotes.add(`${pKey}::ip::${String(r.ip_address).trim()}`);
}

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

function hasCountedReview(project, guestId, ip) {
  const pKey = String(project || '').trim().toLowerCase();
  const gKey = `${pKey}::guest::${String(guestId || '').trim()}`;
  const iKey = `${pKey}::ip::${String(ip || '').trim()}`;

  if (countedVotes.has(gKey) || (ip && ip !== 'unknown' && countedVotes.has(iKey))) {
    return true;
  }

  // Проверяем по всем отзывам в хранилище, независимо от статуса (pending / approved / rejected)
  return reviewsStore.some(r => {
    const sameProj = String(r.project || '').trim().toLowerCase() === pKey;
    if (!sameProj) return false;
    const sameGuest = guestId && String(r.guest_id || '').trim() === String(guestId).trim();
    const sameIp = ip && ip !== 'unknown' && String(r.ip_address || '').trim() === String(ip).trim();
    return Boolean(sameGuest || sameIp);
  });
}

function markReviewCounted(project, guestId, ip) {
  const pKey = String(project || '').trim().toLowerCase();
  if (guestId) countedVotes.add(`${pKey}::guest::${String(guestId).trim()}`);
  if (ip && ip !== 'unknown') countedVotes.add(`${pKey}::ip::${String(ip).trim()}`);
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

// --- POST /api/review ---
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

    // Сначала проверяем, не засчитана ли уже рецензия по этому проекту (независимо от модерации)
    if (hasCountedReview(project, guestId, ip)) {
      return res.status(409).json({
        error: 'Review already counted for this project regardless of moderation status',
        alreadyCounted: true
      });
    }

    const burstCheck = checkRateLimit(`rev_burst:${ip}`, 1, 15 * 1000);
    if (!burstCheck.allowed) {
      return res.status(429).json({ error: `Too fast. Wait ${burstCheck.retryAfterSec}s` });
    }
    const hourlyCheck = checkRateLimit(`rev_hour:${ip}`, 15, 60 * 60 * 1000);
    if (!hourlyCheck.allowed) {
      return res.status(429).json({ error: 'Hourly rating limit reached' });
    }

    // Фиксируем как засчитанную сразу и навсегда (даже если позже модерация отклонит)
    markReviewCounted(project, guestId, ip);

    const newReview = {
      id: `rev_${Date.now()}_${Math.floor(Math.random() * 10000)}`,
      guest_id: guestId,
      author_name: guestName,
      project,
      score: Math.round(score * 10) / 10,
      criteria,
      verdict,
      comment,
      status: 'pending', // засчитывается сразу, но остаётся в очереди модерации
      counted: true,
      ip_address: ip,
      created_at: new Date().toISOString()
    };

    reviewsStore.unshift(newReview);

    return res.status(201).json({
      ok: true,
      counted: true,
      status: newReview.status,
      review: newReview
    });
  } catch (err) {
    return res.status(500).json({ error: 'Server error' });
  }
});

// --- POST /api/projects ---
app.post('/api/projects', async (req, res) => {
  try {
    const ip = getClientIp(req);
    const guestId = String(req.body.guestId || req.body.guest_id || '').trim();
    const guestName = String(req.body.guestName || 'Creator').trim().slice(0, 30);
    const name = String(req.body.name || '').trim().slice(0, 80);
    const description = String(req.body.description || '').trim().slice(0, 500);
    const screenshots = Array.isArray(req.body.screenshots) ? req.body.screenshots.slice(0, 3) : [];
    const screenshot = req.body.screenshot || screenshots[0] || null;

    if (!guestId || !name || description.length < 15) {
      return res.status(400).json({ error: 'Project name and description (15+ chars) required' });
    }

    if (isSpamPayload(name) || isSpamPayload(description)) {
      return res.status(400).json({ error: 'Spam content detected' });
    }

    const exists = projectsStore.some(p => String(p.name || '').trim().toLowerCase() === name.toLowerCase());
    if (exists) {
      return res.status(409).json({ error: 'A project with this name already exists' });
    }

    const burstCheck = checkRateLimit(`proj_burst:${ip}`, 1, 30 * 1000);
    if (!burstCheck.allowed) {
      return res.status(429).json({ error: `Wait ${burstCheck.retryAfterSec}s before next submission` });
    }
    const hourlyCheck = checkRateLimit(`proj_hour:${ip}`, 3, 60 * 60 * 1000);
    if (!hourlyCheck.allowed) {
      return res.status(429).json({ error: 'Hourly project submission limit reached' });
    }

    const newProject = {
      id: `proj_${Date.now()}_${Math.floor(Math.random() * 10000)}`,
      submitted_by: guestId,
      author_name: guestName,
      name,
      description,
      screenshots,
      screenshot,
      status: 'pending',
      ip_address: ip,
      created_at: new Date().toISOString()
    };

    projectsStore.unshift(newProject);
    return res.status(201).json({ ok: true, project: newProject });
  } catch (err) {
    return res.status(500).json({ error: 'Server error' });
  }
});
