/**
 * Freelancer.com Bid Alerts
 * ------------------------------------------------------------
 * Author: Ali Fakhar (OpsAnchor) - https://opsanchorhq.com
 *
 * Every 2 hours:
 *   1. Pulls new active projects on Freelancer.com in your skills
 *   2. Skips clients with no reviews or an employer rating below 4.0
 *   3. Asks Gemini whether the project fits you and drafts a bid
 *   4. Emails you a ranked digest: project, client rating, link and draft bid
 *
 * Setup (once):
 *   - Edit CONFIG and PITCH below
 *   - Project Settings > Script Properties, add:
 *       FREELANCER_TOKEN = your Freelancer OAuth access token
 *       GEMINI_API_KEY   = your Gemini API key (aistudio.google.com)
 *   - Run testSetup()      -> checks both keys and your skill list
 *   - Run testRun()        -> sends you ONE sample alert
 *   - Run installTrigger() -> starts the 2-hour schedule
 */

// ===================== SETTINGS =====================
const CONFIG = {
  EMAIL_TO: 'you@example.com',   // comma-separated; every address gets each alert
  FREELANCER_NAME: 'Ali',        // used to sign the draft bids
  MIN_CLIENT_RATING: 4.0,        // 4 or 5 stars only
  SKIP_CLIENTS_WITHOUT_REVIEWS: true,
  // Tried in order; backups are used when Google says a model is busy.
  GEMINI_MODELS: ['gemini-flash-latest', 'gemini-flash-lite-latest', 'gemini-2.5-flash'],
  PROJECTS_PER_RUN: 100,         // recent projects scanned each run (about 2 hours of postings)
  MAX_AI_CALLS_PER_RUN: 20,      // extras roll over to the next run

  // ---- Noise filters (applied before the AI, so they also save Gemini calls) ----
  SKIP_CURRENCIES: ['INR'],      // skip projects priced in these currencies
  MIN_FIT_SCORE: 7,              // AI fit score 1-10; only 7+ reach your inbox

  // ---- Email style ----
  DIGEST: true,                  // true = one summary email per run; false = one email per project

  // ---- Gemini pacing (free tier allows only a few requests per minute) ----
  GEMINI_PAUSE_MS: 7000,         // wait between AI calls
  RUN_TIME_LIMIT_MS: 270000,     // stop AI work after 4.5 min (Apps Script's limit is 6); rest waits for next run
  GEMINI_MAX_TRIES: 3,           // runs a project is retried when Gemini is busy, then dropped

  // Freelancer.com job (skill) names to watch
  SKILLS: [
    'Project Management', 'Excel', 'Virtual Assistant', 'CRM', 'Microsoft Office',
    'Bookkeeping', 'Email Handling', 'Process Automation', 'Google Sheets',
    'Automation', 'Zapier', 'Make.com', 'n8n'
  ],
};

// Facts the bid writer may use. Gemini is told to use ONLY these, so keep them accurate.
// This is my profile; if you reuse the script, replace it with your own.
const PITCH = `Virtual assistant and workflow automation specialist.
- Long-term remote assistant for a small business since 2019: email management, scheduling, customer records, data entry, team coordination, follow-ups.
- Builds automations with Make.com, Zapier, n8n and Google Apps Script, e.g. turning online orders and purchase orders into jobs automatically with no manual entry.
- Builds self-updating Excel and Google Sheets dashboards.
- Hands-on Simpro experience (jobs, quotes, catalogue, pricing). Mention Simpro ONLY if the project involves job management, trades, construction or field service.
- Works the client's business hours.`;

// ====================================================

const API = 'https://www.freelancer.com/api';

/** Main job: the trigger runs this every 2 hours. */
function checkNewProjects() {
  run_({ maxEmails: Infinity, ignoreSeen: false });
}

/** Sends one sample alert right now so you can see the format. */
function testRun() {
  run_({ maxEmails: 1, ignoreSeen: true });
}

function run_(opts) {
  const started = Date.now();
  const props = PropertiesService.getScriptProperties();
  const seen = new Set(JSON.parse(props.getProperty('SEEN_IDS') || '[]'));
  const retry = JSON.parse(props.getProperty('AI_RETRY') || '{}'); // project id -> failed AI attempts
  const firstRun = !props.getProperty('SEEN_IDS') && !opts.ignoreSeen;

  const jobIds = getJobIds_();
  const data = fetchProjects_(jobIds);
  const projects = data.projects || [];
  const users = data.users || {};

  const stats = { currency: 0, rating: 0, notFit: 0, aiBusy: 0, deferred: 0 };
  const matches = [];
  let aiCalls = 0;

  for (const p of projects) {
    const id = String(p.id);
    if (!opts.ignoreSeen && seen.has(id) && !(id in retry)) continue;
    seen.add(id);
    if (firstRun) continue; // first run just remembers what's already posted

    // 1) Client rating (only when Freelancer exposes it)
    const rep = getEmployerRep_(users[String(p.owner_id)]);
    rep.known = !!p.owner_id;
    if (rep.known && ((CONFIG.SKIP_CLIENTS_WITHOUT_REVIEWS && rep.reviews === 0) ||
                      rep.rating < CONFIG.MIN_CLIENT_RATING)) { stats.rating++; delete retry[id]; continue; }

    // 2) Currency filter
    const cur = String((p.currency && p.currency.code) || '').toUpperCase();
    if (CONFIG.SKIP_CURRENCIES.indexOf(cur) >= 0) { stats.currency++; delete retry[id]; continue; }
    const bids = (p.bid_stats && p.bid_stats.bid_count) || 0;

    // 3) AI fit check + draft, paced for Gemini's free tier
    if (aiCalls >= CONFIG.MAX_AI_CALLS_PER_RUN || Date.now() - started > CONFIG.RUN_TIME_LIMIT_MS) {
      retry[id] = retry[id] || 0; stats.deferred++; continue; // try next run
    }
    if (aiCalls > 0) Utilities.sleep(CONFIG.GEMINI_PAUSE_MS);
    aiCalls++;
    const ai = askGemini_(p);
    if (!ai) {
      retry[id] = (retry[id] || 0) + 1;
      if (retry[id] >= CONFIG.GEMINI_MAX_TRIES) delete retry[id];
      stats.aiBusy++;
      continue; // no draft = no email; it will be retried next run
    }
    delete retry[id];
    if (ai.match === false || Number(ai.score || 0) < CONFIG.MIN_FIT_SCORE) { stats.notFit++; continue; }

    matches.push({ p: p, rep: rep, ai: ai, bids: bids });
    if (matches.length >= opts.maxEmails) break;
  }

  // Send, best fit first
  matches.sort((a, b) => Number(b.ai.score || 0) - Number(a.ai.score || 0));
  if (matches.length) {
    if (CONFIG.DIGEST && matches.length > 1) sendDigest_(matches);
    else matches.forEach(m => sendAlert_(m.p, m.rep, m.ai, m.bids));
  }

  // Save state (keep it small; drop retries for projects that fell out of the feed)
  const inFeed = new Set(projects.map(p => String(p.id)));
  Object.keys(retry).forEach(k => { if (!inFeed.has(k)) delete retry[k]; });
  props.setProperty('SEEN_IDS', JSON.stringify(Array.from(seen).slice(-1500)));
  props.setProperty('AI_RETRY', JSON.stringify(retry));

  console.log(`Scanned ${projects.length} | sent ${matches.length} | AI checks ${aiCalls} | skipped: ` +
    `currency ${stats.currency}, low/no rating ${stats.rating}, ` +
    `weak fit ${stats.notFit} | Gemini busy ${stats.aiBusy} (retry next run) | waiting for next run ${stats.deferred}` +
    (firstRun ? ' | first run: saved existing projects, no emails' : ''));
}

// ---------- Freelancer API ----------

function flGet_(path) {
  const token = PropertiesService.getScriptProperties().getProperty('FREELANCER_TOKEN');
  if (!token) throw new Error('Missing FREELANCER_TOKEN in Script Properties.');
  const res = UrlFetchApp.fetch(API + path, {
    headers: { 'freelancer-oauth-v1': token },
    muteHttpExceptions: true,
  });
  const body = JSON.parse(res.getContentText() || '{}');
  if (res.getResponseCode() !== 200 || body.status !== 'success') {
    throw new Error('Freelancer API error ' + res.getResponseCode() + ': ' + res.getContentText().slice(0, 300));
  }
  return body.result;
}

/** Turns your skill names into Freelancer job IDs (cached for 6 hours). */
function getJobIds_() {
  const cache = CacheService.getScriptCache();
  const cached = cache.get('JOB_IDS');
  if (cached) return JSON.parse(cached);

  const all = flGet_('/projects/0.1/jobs/');
  const list = Array.isArray(all) ? all : (all.jobs || []);
  const wanted = CONFIG.SKILLS.map(s => s.toLowerCase());
  const ids = list.filter(j => wanted.includes(String(j.name).toLowerCase())).map(j => j.id);
  if (!ids.length) throw new Error('None of your skills matched Freelancer job names.');
  cache.put('JOB_IDS', JSON.stringify(ids), 21600); // 6 hours (cache max)
  return ids;
}

function fetchProjects_(jobIds) {
  const q = [
    'limit=' + CONFIG.PROJECTS_PER_RUN,
    'full_description=true',
    'job_details=true',
    'user_details=true',
    'user_employer_reputation=true',
  ].concat(jobIds.map(id => 'jobs[]=' + id)).join('&');
  const data = flGet_('/projects/0.1/projects/active/?' + q);
  data.users = data.users || {};

  // If client details didn't come with the projects, fetch them separately in batches of 50.
  const missing = Array.from(new Set((data.projects || [])
    .map(p => p.owner_id)
    .filter(id => id && !(data.users[String(id)] && data.users[String(id)].employer_reputation))));
  for (let i = 0; i < missing.length; i += 50) {
    const batch = missing.slice(i, i + 50);
    const uq = ['employer_reputation=true', 'location_details=true']
      .concat(batch.map(id => 'users[]=' + id)).join('&');
    try {
      const res = flGet_('/users/0.1/users/?' + uq);
      const u = (res && res.users) || res || {};
      Object.keys(u).forEach(k => { data.users[k] = u[k]; });
    } catch (e) {
      console.warn('Could not load client details: ' + e);
    }
  }
  return data;
}

function getEmployerRep_(user) {
  const h = user && user.employer_reputation && user.employer_reputation.entire_history;
  return {
    rating: h && h.overall ? Number(h.overall) : 0,
    reviews: h && h.reviews ? Number(h.reviews) : 0,
    name: user ? (user.display_name || user.username || '') : '',
    country: user && user.location && user.location.country ? user.location.country.name : '',
  };
}

// ---------- Gemini ----------

function askGemini_(p) {
  const key = PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY');
  if (!key) throw new Error('Missing GEMINI_API_KEY in Script Properties.');
  const name = CONFIG.FREELANCER_NAME;

  const prompt = `You help a freelancer decide whether to bid on a Freelancer.com project and write the bid.

FREELANCER PROFILE:
${PITCH}

PROJECT:
Title: ${p.title}
Type: ${p.type}
Budget: ${budgetText_(p)}
Skills tagged: ${(p.jobs || []).map(j => j.name).join(', ')}
Description:
${(p.description || p.preview_description || '').slice(0, 4000)}

TASKS:
1. "match": true only if the freelancer's profile genuinely covers the core work. False for unrelated work (e.g. web/app development, graphic design, writing, typing/transcription, telecalling, voice work, academic assignments) or anything suspicious.
2. "score": 1-10 for how worthwhile this bid is for this freelancer: skill fit and clear scope (do NOT lower the score for a small budget). 8-10 = strong fit, 5-7 = partial, 1-4 = poor.
3. "reason": one short sentence explaining the score.
4. "bid": if match is false, use "". If match is true, write a ready-to-paste bid in the first person as ${name}, following ALL of these rules:

   FACTS: use only facts from the FREELANCER PROFILE above. Never invent experience, industries, numbers, tools, clients, rates or availability.
   If the project asks a question the profile does not answer (hourly rate, hours per day, age, location, etc.), write a placeholder in square brackets such as [your hourly rate] so the freelancer fills it in. Never guess.

   STRUCTURE (80 to 150 words, 3 short paragraphs separated by blank lines):
   - Paragraph 1: restate what the client needs in plain words, then give the ONE profile fact that best matches it.
   - Paragraph 2: a concrete plan of 1 to 3 steps specific to THIS project. For repetitive work, add one sentence that ${name} can automate it so the client pays for fewer hours. For ongoing VA work, you may end with an offer to start with a small trial task.
   - Paragraph 3: ask ONE specific question about the project.
   - Sign off with "${name}" on its own line.
   - If the description asks bidders to include a keyword or answer questions, do that first.

   STYLE:
   - Plain, friendly, confident English. Short sentences. Sound like a real person, not a template.
   - Never use these words or phrases: leverage, seamless, seamlessly, meticulous, meticulously, delve, robust, streamline, cutting-edge, elevate, utilize, synergy, "I am interested in", "kindly consider", "I have read the project details", "look no further", "I am the perfect fit", "rest assured", "Dear Sir".
   - No bullet points, no emojis, no headings, no markdown, no price unless the project asks for one.
   - Don't mention AI tools unless the project mentions them.

Reply only with JSON: {"match": boolean, "score": number, "reason": string, "bid": string}`;

  // Try each model, with a short wait-and-retry when Google says it's busy.
  for (const model of CONFIG.GEMINI_MODELS) {
    for (let attempt = 1; attempt <= 2; attempt++) {
      const url = 'https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent';
      let res;
      try {
        res = UrlFetchApp.fetch(url, {
          method: 'post',
          contentType: 'application/json',
          headers: { 'x-goog-api-key': key },
          payload: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: { responseMimeType: 'application/json', temperature: 0.6 },
          }),
          muteHttpExceptions: true,
        });
      } catch (e) {
        console.warn('Gemini ' + model + ' network error: ' + e);
        Utilities.sleep(5000);
        continue;
      }
      const code = res.getResponseCode();
      if (code === 200) {
        try {
          const text = JSON.parse(res.getContentText()).candidates[0].content.parts[0].text;
          return JSON.parse(text);
        } catch (e) {
          console.warn('Could not read Gemini reply from ' + model + ': ' + e);
          break; // try the next model
        }
      }
      console.warn('Gemini ' + model + ' error ' + code + ' (try ' + attempt + '): ' + res.getContentText().slice(0, 150));
      if (code === 429 || code === 503 || code === 500) { Utilities.sleep(attempt * 10000); continue; }
      if (code === 404) break;     // model name not available: next model
      return null;                 // 400/403 = key problem; don't keep trying
    }
  }
  return null;
}

// ---------- Email ----------

function sendAlert_(p, rep, ai, bids) {
  const link = 'https://www.freelancer.com/projects/' + p.seo_url;
  const stars = rep.known
    ? rep.rating.toFixed(1) + ' ★ (' + rep.reviews + ' reviews)'
    : 'Check on the project page before bidding (only bid if 4–5 ★)';
  const bid = ai && ai.bid ? ai.bid : '(Draft unavailable: Gemini did not respond. Check the Apps Script logs.)';
  const reason = ai && ai.reason ? ai.reason : '';

  const html =
    `<div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.5;max-width:640px">
      <h2 style="margin:0 0 8px">${esc_(p.title)}</h2>
      <p style="margin:0 0 12px">
        <b>Budget:</b> ${esc_(budgetText_(p))} (${esc_(p.type || '')})<br>
        <b>Client rating:</b> ${esc_(stars)}${rep.country ? ' · ' + esc_(rep.country) : ''}<br>
        <b>Skills:</b> ${esc_((p.jobs || []).map(j => j.name).join(', '))}<br>
        <b>Bids so far:</b> ${esc_(String(bids || 0))}<br>
        ${ai && ai.score ? '<b>Fit score:</b> ' + esc_(String(ai.score)) + '/10<br>' : ''}
        ${reason ? '<b>Why it fits:</b> ' + esc_(reason) + '<br>' : ''}
      </p>
      <p><a href="${link}" style="background:#1d6fdc;color:#fff;padding:8px 14px;border-radius:6px;text-decoration:none">Open project on Freelancer.com</a></p>
      <h3 style="margin:18px 0 6px">Draft bid</h3>
      <div style="white-space:pre-wrap;background:#f5f7fa;border-radius:6px;padding:12px">${esc_(bid)}</div>
      <h3 style="margin:18px 0 6px">Project description</h3>
      <div style="white-space:pre-wrap;color:#444">${esc_((p.description || p.preview_description || '').slice(0, 2500))}</div>
    </div>`;

  MailApp.sendEmail({
    to: CONFIG.EMAIL_TO,
    subject: '[Bid ' + (ai && ai.score ? ai.score + '/10' : '') + '] ' + p.title + ' — ' + budgetText_(p),
    htmlBody: html,
    body: p.title + '\n' + link + '\n\nDraft bid:\n' + bid,
  });
}

/** One summary email listing every match from this run, best fit first. */
function sendDigest_(matches) {
  const blocks = matches.map((m, i) => {
    const p = m.p, link = 'https://www.freelancer.com/projects/' + p.seo_url;
    const stars = m.rep.known ? m.rep.rating.toFixed(1) + ' ★ (' + m.rep.reviews + ' reviews)'
                              : 'check on project page (bid only if 4–5 ★)';
    return `<div style="border:1px solid #e3e6ea;border-radius:8px;padding:14px;margin:0 0 16px">
      <div style="font-size:12px;color:#666">#${i + 1} · Fit ${esc_(String(m.ai.score))}/10 · ${esc_(String(m.bids))} bids so far</div>
      <h3 style="margin:4px 0 6px">${esc_(p.title)}</h3>
      <div><b>Budget:</b> ${esc_(budgetText_(p))} (${esc_(p.type || '')}) · <b>Client:</b> ${esc_(stars)}</div>
      <div style="margin:4px 0 10px"><b>Why:</b> ${esc_(m.ai.reason || '')}</div>
      <a href="${link}" style="background:#1d6fdc;color:#fff;padding:7px 12px;border-radius:6px;text-decoration:none">Open project</a>
      <div style="white-space:pre-wrap;background:#f5f7fa;border-radius:6px;padding:12px;margin-top:10px">${esc_(m.ai.bid || '')}</div>
    </div>`;
  }).join('');

  MailApp.sendEmail({
    to: CONFIG.EMAIL_TO,
    subject: '[Freelancer] ' + matches.length + ' new projects worth bidding on (top fit ' + matches[0].ai.score + '/10)',
    htmlBody: `<div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.5;max-width:680px">
      <p style="color:#555">Best fit first. Check each client's stars on the project page before bidding.</p>${blocks}</div>`,
    body: matches.map(m => m.p.title + '\nhttps://www.freelancer.com/projects/' + m.p.seo_url + '\n\n' + (m.ai.bid || '')).join('\n\n-----\n\n'),
  });
}

function budgetText_(p) {
  const b = p.budget || {};
  const cur = (p.currency && (p.currency.sign || p.currency.code)) || '$';
  const code = (p.currency && p.currency.code) || '';
  if (b.minimum && b.maximum) return `${cur}${b.minimum} – ${cur}${b.maximum} ${code}`.trim();
  if (b.minimum) return `${cur}${b.minimum}+ ${code}`.trim();
  return 'Not stated';
}

function esc_(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// ---------- Setup helpers ----------

/** Checks your keys and shows which skills matched Freelancer job names. */
function testSetup() {
  const all = flGet_('/projects/0.1/jobs/');
  const list = Array.isArray(all) ? all : (all.jobs || []);
  const names = new Set(list.map(j => String(j.name).toLowerCase()));
  const matched = CONFIG.SKILLS.filter(s => names.has(s.toLowerCase()));
  const missing = CONFIG.SKILLS.filter(s => !names.has(s.toLowerCase()));
  console.log('Freelancer token OK. Matched skills: ' + matched.join(', '));
  if (missing.length) console.log('Not found as Freelancer job names (ignored): ' + missing.join(', '));

  const ai = askGemini_({ title: 'Automate invoice entry from Gmail to Google Sheets', type: 'fixed',
    budget: { minimum: 100, maximum: 250 }, currency: { sign: '$', code: 'USD' },
    jobs: [{ name: 'Zapier' }, { name: 'Google Sheets' }],
    description: 'Need someone to set up a Zapier or Make automation that reads invoice emails and logs them in a Google Sheet.' });
  console.log(ai ? 'Gemini OK. Sample reply: ' + JSON.stringify(ai).slice(0, 300)
                 : 'Gemini FAILED. If the error above is 503 (busy), try again later; otherwise check GEMINI_API_KEY.');
}

/** Starts the 2-hour schedule (removes old copies first). */
function installTrigger() {
  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === 'checkNewProjects')
    .forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('checkNewProjects').timeBased().everyHours(2).create();
  console.log('Scheduled: checkNewProjects every 2 hours.');
}

/** Stops the schedule. */
function removeTrigger() {
  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === 'checkNewProjects')
    .forEach(t => ScriptApp.deleteTrigger(t));
  console.log('Schedule removed.');
}
