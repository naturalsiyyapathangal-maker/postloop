// Postloop Cloud publisher. GitHub Actions runs this every 10 minutes (see .github/workflows/publish.yml).
// It reads queue/posts.json (written by the website and the AI agents), publishes every post that is due
// through the official Instagram / Facebook / YouTube APIs, and records the outcome in queue/results.json.
// The two files have one writer each, so the website and the publisher never overwrite each other.
import fs from 'node:fs/promises';
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const POSTS = path.join(ROOT, 'queue', 'posts.json');
const RESULTS = path.join(ROOT, 'queue', 'results.json');
const DRY = process.env.DRY_RUN === '1';
const VER = process.env.META_API_VERSION || 'v26.0';
const NOW = process.env.NOW ? Date.parse(process.env.NOW) : Date.now();

function baseUrl() {
  if (process.env.PUBLIC_BASE_URL) return process.env.PUBLIC_BASE_URL.replace(/\/$/, '');
  const [owner, repo] = (process.env.GITHUB_REPOSITORY || '/').split('/');
  return `https://${owner.toLowerCase()}.github.io/${repo}`;
}
const BASE = baseUrl();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isVideo = (f) => /\.(mp4|mov|m4v|webm)$/i.test(f);
const readJson = async (f, dflt) => {
  let text;
  try { text = await fs.readFile(f, 'utf8'); } catch { return dflt; }
  return JSON.parse(text.replace(/^﻿/, '')); // a broken queue file must fail loudly, never look empty
};
const saveResults = (r) => fs.writeFile(RESULTS, JSON.stringify(r, null, 2) + '\n');

// ---------- Meta (Instagram + Facebook) ----------
async function graph(p, params = {}, method = 'POST') {
  const url = new URL(`https://graph.facebook.com/${VER}/${p}`);
  const body = new URLSearchParams(params);
  const r = method === 'GET' ? await fetch((url.search = body.toString(), url)) : await fetch(url, { method, body });
  const j = await r.json();
  if (j.error) throw new Error(`${j.error.message} (code ${j.error.code}${j.error.error_subcode ? '/' + j.error.error_subcode : ''})`);
  return j;
}
// Page id and Instagram id are found from the Page key, so only META_PAGE_TOKEN is needed.
let ids;
async function metaIds() {
  if (ids) return ids;
  const token = meta();
  let page = process.env.FB_PAGE_ID, ig = process.env.IG_USER_ID;
  if (!page) page = (await graph('me', { fields: 'id', access_token: token }, 'GET')).id;
  if (!ig) ig = (await graph(page, { fields: 'instagram_business_account', access_token: token }, 'GET')).instagram_business_account?.id;
  return (ids = { page, ig });
}
const meta = () => {
  const token = process.env.META_PAGE_TOKEN;
  if (!token) throw new Error('META_PAGE_TOKEN secret is not set');
  return token;
};

async function instagram(post, url) {
  const token = meta(), { ig } = await metaIds();
  if (!ig) throw new Error('No Instagram account is linked to the Facebook Page');
  const video = isVideo(post.media);
  const params = { caption: post.caption || '', access_token: token };
  if (post.type === 'reel') {
    if (!video) throw new Error('A reel needs a video file');
    Object.assign(params, { media_type: 'REELS', video_url: url, share_to_feed: 'true' });
  } else if (post.type === 'story') {
    Object.assign(params, { media_type: 'STORIES' }, video ? { video_url: url } : { image_url: url });
    delete params.caption; // stories have no caption
  } else {
    if (video) Object.assign(params, { media_type: 'REELS', video_url: url, share_to_feed: 'true' });
    else params.image_url = url;
  }
  const { id: container } = await graph(`${ig}/media`, params);
  for (let i = 0; i < 60; i++) { // up to ~10 minutes while Instagram processes the file
    const s = await graph(container, { fields: 'status_code,status', access_token: token }, 'GET');
    if (s.status_code === 'FINISHED' || (!video && !s.status_code)) break;
    if (s.status_code === 'ERROR' || s.status_code === 'EXPIRED') throw new Error(`Instagram processing ${s.status_code}: ${s.status || ''}`);
    if (i === 59) throw new Error('Instagram processing timed out');
    await sleep(10000);
  }
  const { id } = await graph(`${ig}/media_publish`, { creation_id: container, access_token: token });
  const { permalink } = await graph(id, { fields: 'permalink', access_token: token }, 'GET').catch(() => ({}));
  return { id, link: permalink };
}

async function fbVideo(page, token, edge, url, finish) {
  const { video_id } = await graph(`${page}/${edge}`, { upload_phase: 'start', access_token: token });
  const up = await fetch(`https://rupload.facebook.com/video-upload/${VER}/${video_id}`, {
    method: 'POST', headers: { Authorization: `OAuth ${token}`, file_url: url },
  });
  const uj = await up.json();
  if (!uj.success) throw new Error('Facebook upload failed: ' + JSON.stringify(uj).slice(0, 200));
  const done = await graph(`${page}/${edge}`, { upload_phase: 'finish', video_id, access_token: token, ...finish });
  return { video_id, done };
}

async function facebook(post, url) {
  const token = meta(), { page } = await metaIds();
  const video = isVideo(post.media);
  if (post.type === 'story') {
    if (video) {
      const { done, video_id } = await fbVideo(page, token, 'video_stories', url, {});
      return { id: done.post_id || video_id, link: `https://www.facebook.com/${page}` };
    }
    const { id: photo_id } = await graph(`${page}/photos`, { url, published: 'false', access_token: token });
    const s = await graph(`${page}/photo_stories`, { photo_id, access_token: token });
    return { id: s.post_id || photo_id, link: `https://www.facebook.com/${page}` };
  }
  if (video) {
    const { video_id } = await fbVideo(page, token, 'video_reels', url, { video_state: 'PUBLISHED', description: post.caption || '' });
    return { id: video_id, link: `https://www.facebook.com/reel/${video_id}` };
  }
  const p = await graph(`${page}/photos`, { url, message: post.caption || '', published: 'true', access_token: token });
  return { id: p.post_id || p.id, link: `https://www.facebook.com/${p.post_id || p.id}` };
}

// ---------- YouTube (Shorts) ----------
async function youtube(post, url, file) {
  const { YT_CLIENT_ID: cid, YT_CLIENT_SECRET: sec, YT_REFRESH_TOKEN: rt } = process.env;
  if (!cid || !sec || !rt) throw new Error('YouTube secrets (YT_CLIENT_ID, YT_CLIENT_SECRET, YT_REFRESH_TOKEN) are not set');
  if (!isVideo(post.media)) throw new Error('YouTube only takes videos');
  if (post.type === 'story') throw new Error('YouTube has no stories');
  const tok = await (await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', body: new URLSearchParams({ client_id: cid, client_secret: sec, refresh_token: rt, grant_type: 'refresh_token' }),
  })).json();
  if (!tok.access_token) throw new Error('YouTube login failed: ' + (tok.error_description || tok.error || 'no token'));
  const base = (post.title || (post.caption || '').split('\n')[0] || 'New video').replace(/[<>]/g, '');
  const title = /#shorts/i.test(base) ? base.slice(0, 100) : `${base.slice(0, 91)} #Shorts`;
  const tags = ((post.caption || '').match(/#[\p{L}\p{N}_]+/gu) || []).map((t) => t.slice(1)).slice(0, 15);
  const init = await fetch('https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status', {
    method: 'POST',
    headers: { Authorization: `Bearer ${tok.access_token}`, 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': 'video/*' },
    body: JSON.stringify({
      snippet: { title, description: post.caption || '', tags, categoryId: process.env.YT_CATEGORY_ID || '26' },
      status: { privacyStatus: post.privacy || 'public', selfDeclaredMadeForKids: false },
    }),
  });
  const loc = init.headers.get('location');
  if (!loc) throw new Error('YouTube upload could not start: ' + (await init.text()).slice(0, 200));
  const bytes = await fs.readFile(file);
  const up = await fetch(loc, { method: 'PUT', headers: { 'Content-Type': 'video/*', 'Content-Length': String(bytes.length) }, body: bytes });
  const j = await up.json();
  if (!j.id) throw new Error('YouTube upload failed: ' + JSON.stringify(j).slice(0, 200));
  return { id: j.id, link: `https://youtube.com/shorts/${j.id}` };
}

const PUBLISH = { instagram, facebook, youtube };

// ---------- main ----------
async function reachable(url) {
  for (let i = 0; i < 6; i++) { // GitHub Pages can take a minute or two to put a new file online
    try { const r = await fetch(url, { method: 'HEAD' }); if (r.ok) return true; } catch {}
    await sleep(30000);
  }
  return false;
}

const { posts = [] } = await readJson(POSTS, { posts: [] });
const results = await readJson(RESULTS, {});
const due = posts
  .filter((p) => p && p.id && p.media && Date.parse(p.when) <= NOW)
  .filter((p) => {
    const r = results[p.id];
    if (!r || r.status === 'waiting') return true;
    return (r.status === 'failed' || r.status === 'partial') && (p.retry || 0) > (r.retry || 0);
  })
  .sort((a, b) => Date.parse(a.when) - Date.parse(b.when));

console.log(`${due.length} post(s) due · base ${BASE}${DRY ? ' · DRY RUN' : ''}`);
for (const post of due) {
  const file = path.join(ROOT, post.media);
  const url = `${BASE}/${post.media.split('/').map(encodeURIComponent).join('/')}`;
  const r = results[post.id] || { networks: {} };
  r.networks ||= {};
  if (!existsSync(file)) {
    Object.assign(r, { status: 'failed', retry: post.retry || 0, updated: new Date().toISOString(), note: `Media file ${post.media} is missing` });
    results[post.id] = r; await saveResults(results); continue;
  }
  // A post with "until" (e.g. a festival greeting) is dropped if it could not go out in time.
  if (post.until && NOW > Date.parse(post.until) && !Object.keys(r.networks).length) {
    Object.assign(r, { status: 'expired', updated: new Date().toISOString(), note: 'Not posted: its time window passed' });
    results[post.id] = r; await saveResults(results); continue;
  }
  // Wait (instead of failing) until the Facebook key has been added.
  if (!DRY && !process.env.META_PAGE_TOKEN && (post.networks || []).some((n) => n === 'instagram' || n === 'facebook')) {
    Object.assign(r, { status: 'waiting', updated: new Date().toISOString(), note: 'Waiting for the Facebook key (META_PAGE_TOKEN) to be added' });
    results[post.id] = r; await saveResults(results); continue;
  }
  if (!DRY && !(await reachable(url))) {
    Object.assign(r, { status: 'waiting', updated: new Date().toISOString(), note: 'File not online yet; trying again next run' });
    results[post.id] = r; await saveResults(results); continue;
  }
  delete r.note;
  for (const net of post.networks || []) {
    if (r.networks[net] && !r.networks[net].error) continue; // already published there
    console.log(`→ ${post.type} ${post.id} to ${net}`);
    try {
      if (!PUBLISH[net]) throw new Error(`Unknown network ${net}`);
      const out = DRY ? { id: 'dry-run', link: '' } : await PUBLISH[net](post, url, file);
      r.networks[net] = { id: out.id, link: out.link || '', at: new Date().toISOString() };
    } catch (e) {
      console.error(`  ${net} failed: ${e.message}`);
      r.networks[net] = { error: String(e.message).slice(0, 300), at: new Date().toISOString() };
    }
    results[post.id] = r; await saveResults(results); // save after every network so a crash never double-posts
  }
  const nets = post.networks || [];
  const ok = nets.filter((n) => r.networks[n] && !r.networks[n].error).length;
  Object.assign(r, { status: ok === nets.length ? 'published' : ok ? 'partial' : 'failed', retry: post.retry || 0, updated: new Date().toISOString() });
  if (DRY) r.status = 'dry-run';
  results[post.id] = r; await saveResults(results);
}

// Tidy up: remove media of posts published more than 3 days ago (keeps the free site small).
const keep = new Set(posts.filter((p) => results[p.id]?.status !== 'published').map((p) => p.media));
for (const p of posts) {
  const r = results[p.id];
  if (!DRY && r?.status === 'published' && !r.mediaRemoved && NOW - Date.parse(p.when) > 3 * 864e5 && !keep.has(p.media)) {
    const f = path.join(ROOT, p.media);
    if (existsSync(f) && statSync(f).isFile()) await fs.unlink(f);
    r.mediaRemoved = true;
  }
}
await saveResults(results);
console.log('done');
