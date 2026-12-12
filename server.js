require('dotenv').config();

const express = require('express');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const fs = require('fs');
const path = require('path');

const app = express();

const PORT = Number(process.env.PORT) || 3000;
const JWT_SECRET = process.env.JWT_SECRET || 'clipflow_free_secret_key';
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
const AI_API_KEY = (process.env.AI_API_KEY || '').trim();
const DB_PATH = path.join(__dirname, 'db.json');

app.use(cors());
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// --- JSON File Store ---
function createEmptyDB() {
  return {
    users: [],
    audits: [],
    nextUserId: 1,
    nextAuditId: 1
  };
}

function readDB() {
  try {
    if (!fs.existsSync(DB_PATH)) {
      const fresh = createEmptyDB();
      fs.writeFileSync(DB_PATH, JSON.stringify(fresh, null, 2), 'utf8');
      return fresh;
    }
    const raw = fs.readFileSync(DB_PATH, 'utf8').trim();
    if (!raw) {
      const fresh = createEmptyDB();
      fs.writeFileSync(DB_PATH, JSON.stringify(fresh, null, 2), 'utf8');
      return fresh;
    }
    const parsed = JSON.parse(raw);
    return {
      users: Array.isArray(parsed.users) ? parsed.users : [],
      audits: Array.isArray(parsed.audits) ? parsed.audits : [],
      nextUserId: Number.isInteger(parsed.nextUserId) ? parsed.nextUserId : 1,
      nextAuditId: Number.isInteger(parsed.nextAuditId) ? parsed.nextAuditId : 1
    };
  } catch (err) {
    console.error('Error reading db.json, resetting to clean state:', err.message);
    const fresh = createEmptyDB();
    fs.writeFileSync(DB_PATH, JSON.stringify(fresh, null, 2), 'utf8');
    return fresh;
  }
}

function writeDB(db) {
  const tempPath = `${DB_PATH}.tmp`;
  fs.writeFileSync(tempPath, JSON.stringify(db, null, 2), 'utf8');
  fs.renameSync(tempPath, DB_PATH);
}

// --- Auth & Data Access Disclosure ---
function requireAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const parts = header.split(' ');
  if (parts.length !== 2 || parts[0] !== 'Bearer' || !parts[1]) {
    return res.status(401).json({ error: 'Authentication required. Please sign in.' });
  }

  jwt.verify(parts[1], JWT_SECRET, (err, decoded) => {
    if (err || !decoded || !decoded.id) {
      return res.status(403).json({ error: 'Session expired or invalid. Please sign in again.' });
    }
    req.authUser = decoded;
    return next();
  });
}

function getAccessDisclosure(user, auditCount) {
  return {
    rememberedCount: auditCount,
    accessedData: [
      {
        category: 'Account Email & Password Hash',
        status: 'Required',
        detail: `Authenticates ${user.email} via bcrypt hash check and issues a 7-day session token.`
      },
      {
        category: 'Audit History & Hook Memory',
        status: 'Saved in db.json',
        detail: `Stores ${auditCount} saved video title(s), niches, CTR scores, and hook analyses.`
      },
      {
        category: 'Browser Session Token',
        status: 'Local Storage',
        detail: 'Stored locally as clipflow_token in your browser until you log out.'
      }
    ]
  };
}

// --- CTR & Hook Audit Engine ---
function runHeuristicAudit(title, niche, hook) {
  let score = 54;
  const feedback = [];

  if (title.length >= 35 && title.length <= 62) {
    score += 14;
    feedback.push('Title length (35-62 chars) fits well on mobile and desktop feeds without heavy truncation.');
  } else {
    score -= 5;
    feedback.push('Aim for 35-62 characters so key words do not get cut off on smaller screens.');
  }

  const triggers = [
    'secret', 'never', 'stop', 'why', 'how i', 'tested',
    'exposed', 'truth', 'mistake', 'insane', 'ultimate', '100', '24 hours'
  ];
  const lowerTitle = title.toLowerCase();
  if (triggers.some((word) => lowerTitle.includes(word))) {
    score += 15;
    feedback.push('Includes strong curiosity or high-stakes phrasing that encourages clicks.');
  } else {
    feedback.push('Add a curiosity or outcome trigger (such as "Why", "Tested", or "Mistake") to lift clicks.');
  }

  if (/\d/.test(title)) {
    score += 8;
    feedback.push('Contains concrete numbers, which makes the video payoff easier to judge.');
  }

  if (hook && hook.trim().length >= 20) {
    score += 6;
    feedback.push('Includes an opening hook script to test early viewer retention.');
  }

  score = Math.max(25, Math.min(98, score));

  const coreTopic = title.replace(/^(how to|why|i tested|stop making|the real secret behind)\s+/i, '').trim() || title;

  return {
    ctrScore: score,
    feedback,
    hookAnalysis: hook && hook.trim()
      ? 'Your opening hook sets a direction—make sure the core promise or visual payoff lands within the first 3-5 seconds before slow background setup.'
      : 'No opening hook entered. State a clear promise or show the main result in the first 5 seconds to reduce early drop-off.',
    variations: [
      `Why Nobody Talks About ${coreTopic} (${niche})`,
      `I Tested "${title}" — Here Is What Happened`,
      `Stop Making This ${niche} Mistake With ${coreTopic}`,
      `The Truth About ${title} (${niche})`,
      `How ${coreTopic} Actually Works in ${niche}`
    ],
    thumbnailConcept: `High-contrast split frame for ${niche}: show the before/problem on one side and the clear result on the other with 2-4 bold, easy-to-read words.`
  };
}

async function runAuditEngine(title, niche, hook) {
  const fallback = runHeuristicAudit(title, niche, hook);
  if (!AI_API_KEY) {
    return fallback;
  }

  const prompt = [
    'You are a YouTube CTR and viewer retention analyst.',
    `Niche: ${niche}`,
    `Draft Title: ${title}`,
    `Opening 5-Second Hook: ${hook && hook.trim() ? hook.trim() : 'None provided'}`,
    'Respond ONLY with valid JSON matching this schema:',
    '{"ctrScore": number (20-99), "feedback": string[] (3-4 short bullets), "hookAnalysis": string (2 sentences), "variations": string[] (5 distinct title rewrites), "thumbnailConcept": string (1 clear visual idea)}'
  ].join('\n');

  try {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(GEMINI_MODEL)}:generateContent?key=${encodeURIComponent(AI_API_KEY)}`;
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: {
          responseMimeType: 'application/json',
          temperature: 0.7
        }
      })
    });

    if (!response.ok) {
      throw new Error(`Gemini HTTP ${response.status}`);
    }

    const payload = await response.json();
    const rawJson = payload &&
      payload.candidates &&
      payload.candidates[0] &&
      payload.candidates[0].content &&
      payload.candidates[0].content.parts &&
      payload.candidates[0].content.parts[0] &&
      payload.candidates[0].content.parts[0].text;

    if (!rawJson) {
      throw new Error('Missing JSON text in Gemini response');
    }

    const parsed = JSON.parse(rawJson);

    return {
      ctrScore: typeof parsed.ctrScore === 'number'
        ? Math.max(15, Math.min(99, Math.round(parsed.ctrScore)))
        : fallback.ctrScore,
      feedback: Array.isArray(parsed.feedback) && parsed.feedback.length > 0
        ? parsed.feedback.map(String)
        : fallback.feedback,
      hookAnalysis: typeof parsed.hookAnalysis === 'string' && parsed.hookAnalysis.trim()
        ? parsed.hookAnalysis.trim()
        : fallback.hookAnalysis,
      variations: Array.isArray(parsed.variations) && parsed.variations.length > 0
        ? parsed.variations.slice(0, 5).map(String)
        : fallback.variations,
      thumbnailConcept: typeof parsed.thumbnailConcept === 'string' && parsed.thumbnailConcept.trim()
        ? parsed.thumbnailConcept.trim()
        : fallback.thumbnailConcept
    };
  } catch (err) {
    console.warn('Using local heuristic fallback for /api/audit:', err.message);
    return fallback;
  }
}

// --- Health Check ---
app.get('/health', (req, res) => {
  res.json({ status: 'ok', service: 'clipflow-ai', free: true });
});

// --- Auth Routes ---
app.post('/api/auth/register', async (req, res) => {
  try {
    const email = String((req.body && req.body.email) || '').toLowerCase().trim();
    const password = String((req.body && req.body.password) || '');

    if (!email || !email.includes('@') || password.length < 6) {
      return res.status(400).json({ error: 'Please enter a valid email and a password of at least 6 characters.' });
    }

    const db = readDB();
    if (db.users.some((u) => u.email === email)) {
      return res.status(400).json({ error: 'An account with this email already exists.' });
    }

    const passwordHash = await bcrypt.hash(password, 10);
    const newUser = {
      id: db.nextUserId++,
      email,
      passwordHash,
      createdAt: new Date().toISOString()
    };

    db.users.push(newUser);
    writeDB(db);

    const token = jwt.sign({ id: newUser.id, email: newUser.email }, JWT_SECRET, { expiresIn: '7d' });
    return res.json({
      token,
      user: { id: newUser.id, email: newUser.email },
      accessDisclosure: getAccessDisclosure(newUser, 0)
    });
  } catch (err) {
    console.error('Register error:', err);
    return res.status(500).json({ error: 'Unable to create account right now.' });
  }
});

app.post('/api/auth/login', async (req, res) => {
  try {
    const email = String((req.body && req.body.email) || '').toLowerCase().trim();
    const password = String((req.body && req.body.password) || '');

    const db = readDB();
    const user = db.users.find((u) => u.email === email);
    const storedHash = user ? (user.passwordHash || user.password || '') : '';

    if (!user || !storedHash || !(await bcrypt.compare(password, storedHash))) {
      return res.status(401).json({ error: 'Invalid email or password.' });
    }

    const userAudits = db.audits.filter((a) => a.userId === user.id || a.user_id === user.id);
    const token = jwt.sign({ id: user.id, email: user.email }, JWT_SECRET, { expiresIn: '7d' });

    return res.json({
      token,
      user: { id: user.id, email: user.email },
      accessDisclosure: getAccessDisclosure(user, userAudits.length)
    });
  } catch (err) {
    console.error('Login error:', err);
    return res.status(500).json({ error: 'Unable to sign in right now.' });
  }
});

// --- Profile & Memory Routes ---
app.get('/api/me', requireAuth, (req, res) => {
  const db = readDB();
  const user = db.users.find((u) => u.id === req.authUser.id);
  if (!user) {
    return res.status(404).json({ error: 'Account not found.' });
  }

  const allAudits = db.audits.filter((a) => a.userId === user.id || a.user_id === user.id);
  const recentHistory = allAudits.slice(-15).reverse();

  return res.json({
    user: { id: user.id, email: user.email },
    history: recentHistory,
    accessDisclosure: getAccessDisclosure(user, allAudits.length)
  });
});

app.post('/api/audit', requireAuth, async (req, res) => {
  try {
    const title = String((req.body && req.body.title) || '').trim();
    const niche = String((req.body && req.body.niche) || '').trim();
    const hook = String((req.body && req.body.hook) || '');

    if (!title || !niche) {
      return res.status(400).json({ error: 'Video title and channel niche are required.' });
    }

    const db = readDB();
    const user = db.users.find((u) => u.id === req.authUser.id);
    if (!user) {
      return res.status(404).json({ error: 'Account not found.' });
    }

    const result = await runAuditEngine(title, niche, hook);

    db.audits.push({
      id: db.nextAuditId++,
      userId: user.id,
      original_title: title,
      niche,
      ctr_score: result.ctrScore,
      result_json: JSON.stringify(result),
      created_at: new Date().toISOString()
    });

    writeDB(db);

    return res.json({
      result,
      user: { id: user.id, email: user.email }
    });
  } catch (err) {
    console.error('Audit error:', err);
    return res.status(500).json({ error: 'Failed to run CTR audit.' });
  }
});

app.delete('/api/memory', requireAuth, (req, res) => {
  const db = readDB();
  const user = db.users.find((u) => u.id === req.authUser.id);
  if (!user) {
    return res.status(404).json({ error: 'Account not found.' });
  }

  db.audits = db.audits.filter((a) => a.userId !== user.id && a.user_id !== user.id);
  writeDB(db);

  return res.json({
    message: 'Saved audit history cleared.',
    accessDisclosure: getAccessDisclosure(user, 0)
  });
});

app.listen(PORT, () => {
  console.log(`ClipFlow AI running live at http://localhost:${PORT}`);
});