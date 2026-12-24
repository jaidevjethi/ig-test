/**
 * CareInflow scheduled publisher. Runs inside GitHub Actions in the public
 * staging repo (jaidevjethi/ig-test): early each day (then it waits for the post's
 * minute), hourly as a backstop, and on demand.
 *
 * careinflow/queue/<ID>/post.json  { id, kind, publishAt (UTC ISO), caption, alt, images[], comment? }
 *                                  comment: posted as the first comment once the post is live (pinned by hand)
 * careinflow/queue/<ID>/01.jpg …   the slides; served to Instagram from raw.githubusercontent.com
 *                                  a slide may be a film (01.mp4). `stills` in post.json names pictures of the
 *                                  same slides: they go out instead after two failed tries (`tries`).
 *                                  kind "film": one film of 9:16 on its own. Instagram makes it a Reel, shown in the feed as
 *                                  well; `cover` names the picture for the grid, `stills` one picture of 4:5 as the fallback.
 * careinflow/check/<ID>/           the same as a queue folder, but only ever read by CHECK_ID: for trying things out
 * careinflow/published/<ID>.json   written after a successful publish; the queue folder is then removed
 *
 * Env: INSTAGRAM_TOKEN (Actions secret), DRY_RUN ("true" = check token and list only),
 *      FORCE_ID (publish this one post now, whatever its date),
 *      CHECK_ID (let Instagram prepare this one post and stop there: nothing is published).
 * The token is only ever sent in request bodies, never in a URL or a log line.
 *
 * Never twice: a run that waited in the concurrency queue may start from an old
 * commit, so the queue is pulled before anything is read, and every post is
 * checked against the account's latest captions before it is made. A post that
 * is already live is recorded as published and not posted again.
 */
import { readFileSync, readdirSync, existsSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(fileURLToPath(import.meta.url));
const GRAPH = 'https://graph.facebook.com/v20.0';
const TOKEN = process.env.INSTAGRAM_TOKEN;
const DRY = String(process.env.DRY_RUN ?? 'false') === 'true';
const FORCE = (process.env.FORCE_ID ?? '').trim();
const CHECK = (process.env.CHECK_ID ?? '').trim();
const REPO = process.env.GITHUB_REPOSITORY ?? 'jaidevjethi/ig-test';
const BRANCH = process.env.GITHUB_REF_NAME ?? 'main';
const config = JSON.parse(readFileSync(join(ROOT, 'config.json'), 'utf8'));
const IG = config.igUserId;
const MAX_PER_RUN = 2;
// Wait mode: if the next post is due within this many minutes, sleep until it is due.
const WAIT_MAX_MIN = Number(process.env.WAIT_MAX_MIN ?? 0);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

async function graph(method, path, params = {}) {
  const body = new URLSearchParams({ ...params, access_token: TOKEN });
  const res = method === 'GET'
    ? await fetch(`${GRAPH}/${path}?${new URLSearchParams(params)}`, { headers: { Authorization: `Bearer ${TOKEN}` } })
    : await fetch(`${GRAPH}/${path}`, { method, body });
  const json = await res.json().catch(() => ({}));
  if (json.error) {
    const e = new Error(`Graph ${json.error.code}/${json.error.error_subcode ?? '-'}: ${json.error.message}`);
    e.code = json.error.code;
    throw e;
  }
  return json;
}

/** Wait until a media container has finished processing. Films take longer than pictures. */
async function ready(containerId, minutes = 3) {
  for (let i = 0; i < minutes * 12; i++) {
    const { status_code, status } = await graph('GET', containerId, { fields: 'status_code,status' });
    if (status_code === 'FINISHED') return;
    if (status_code === 'ERROR' || status_code === 'EXPIRED') throw new Error(`container ${containerId} ${status_code}: ${status ?? ''}`);
    await sleep(5000);
  }
  throw new Error(`container ${containerId} not ready after ${minutes} minutes`);
}
const isFilm = (f) => /\.mp4$/i.test(f);

/** Create a container; if Instagram rejects alt_text, try once more without it. */
async function container(params) {
  try {
    return (await graph('POST', `${IG}/media`, params)).id;
  } catch (e) {
    if (params.alt_text && e.code === 100) {
      log('  alt_text not accepted here; retrying without it (add alt text in the app)');
      const { alt_text, ...rest } = params;
      return (await graph('POST', `${IG}/media`, rest)).id;
    }
    throw e;
  }
}

const raw = (post, file) => `https://raw.githubusercontent.com/${REPO}/${BRANCH}/careinflow/${post.dir ?? 'queue'}/${post.id}/${file}`;

/** Raw GitHub URLs can lag a push by a few seconds; wait until each one serves the file. GitHub calls a film "octet-stream". */
async function servable(url) {
  for (let i = 0; i < 24; i++) {
    const r = await fetch(url, { method: 'HEAD' }).catch(() => null);
    if (r && r.ok && (isFilm(url) ? /^(video\/|application\/octet-stream)/ : /^image\//).test(r.headers.get('content-type') ?? '')) return;
    await sleep(5000);
  }
  throw new Error(`file not reachable after 2 minutes: ${url}`);
}

/** Everything up to the button: Instagram fetches the slides and puts the post together. Nobody sees it yet. */
async function build(post) {
  const files = post.tries >= 2 && post.stills?.length ? post.stills : post.images;
  if (files !== post.images) log('  the films failed twice: using the pictures of the same slides');
  for (const f of post.cover ? [...files, post.cover] : files) await servable(raw(post, f));
  let creationId;
  if (post.kind === 'carousel') {
    const children = [];
    for (const f of files) children.push(await container(isFilm(f) ? { media_type: 'VIDEO', video_url: raw(post, f), is_carousel_item: 'true' } : { image_url: raw(post, f), is_carousel_item: 'true', alt_text: post.alt }));
    for (const [i, c] of children.entries()) {
      await ready(c, isFilm(files[i]) ? 10 : 3);
      log(`  slide ${i + 1}/${files.length} ready`);
    }
    creationId = await container({ media_type: 'CAROUSEL', children: children.join(','), caption: post.caption });
  } else if (post.kind === 'film' && isFilm(files[0])) {
    creationId = await container({ media_type: 'REELS', video_url: raw(post, files[0]), ...(post.cover ? { cover_url: raw(post, post.cover) } : {}), share_to_feed: 'true', caption: post.caption });
  } else {
    creationId = await container({ image_url: raw(post, files[0]), caption: post.caption, alt_text: post.alt });
  }
  await ready(creationId, 10);
  return creationId;
}

async function publish(post) {
  const creationId = await build(post);
  const { id: mediaId } = await graph('POST', `${IG}/media_publish`, { creation_id: creationId });
  const { permalink } = await graph('GET', mediaId, { fields: 'permalink' });
  return { mediaId, permalink };
}

/**
 * The first comment: a contact line the owner pins in the app (the API cannot pin).
 * The post is already live, so a failure here is logged, never retried as a publish.
 */
async function firstComment(mediaId, message) {
  if (!message) return {};
  for (let i = 0; i < 3; i++) {
    try {
      const { id } = await graph('POST', `${mediaId}/comments`, { message });
      log(`  comment posted (${id}); pin it in the app`);
      return { commentId: id };
    } catch (e) {
      const why = String(e.message).replaceAll(TOKEN, '<token>');
      if (i === 2) {
        log(`  ! comment not posted: ${why} (add it by hand and pin it)`);
        return { commentError: why };
      }
      await sleep(10000);
    }
  }
}

/** Captions compare by their words, not their whitespace: Instagram may normalise line breaks. */
const words = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
let recent = null;

/** The live post that already carries this caption, if any (the account's latest 12 are checked). */
async function alreadyLive(post) {
  recent ??= (await graph('GET', `${IG}/media`, { fields: 'caption,permalink,timestamp', limit: '12' })).data ?? [];
  const mine = words(post.caption);
  return recent.find((m) => {
    const theirs = words(m.caption);
    return theirs === mine || (mine.length > 160 && theirs.slice(0, 160) === mine.slice(0, 160));
  });
}

async function main() {
  if (!TOKEN) throw new Error('INSTAGRAM_TOKEN is not set');
  const me = await graph('GET', IG, { fields: 'username' });
  if (me.username !== config.expectUsername) throw new Error(`token is for @${me.username}, expected @${config.expectUsername}; refusing to post`);
  log(`token ok for @${me.username}`);

  // A run that queued behind another starts from the commit it was created at; read the branch as it is now.
  try {
    execSync(`git pull --ff-only --quiet origin ${BRANCH}`, { cwd: ROOT, stdio: 'pipe' });
  } catch (e) {
    log(`could not pull ${BRANCH} at start (${String(e.message).split('\n')[0]}); the duplicate check still applies`);
  }

  const queueDir = join(ROOT, 'queue');
  const doneDir = join(ROOT, 'published');
  mkdirSync(doneDir, { recursive: true });
  const load = () => {
    const queued = existsSync(queueDir) ? readdirSync(queueDir).filter((d) => existsSync(join(queueDir, d, 'post.json'))) : [];
    return queued.map((d) => JSON.parse(readFileSync(join(queueDir, d, 'post.json'), 'utf8'))).sort((a, b) => a.publishAt.localeCompare(b.publishAt));
  };
  let posts = load();
  if (CHECK) {
    const trial = join(ROOT, 'check', CHECK, 'post.json');
    const post = posts.find((p) => p.id === CHECK) ?? (existsSync(trial) ? { ...JSON.parse(readFileSync(trial, 'utf8')), dir: 'check' } : null);
    if (!post) throw new Error(`${CHECK} is not in the queue`);
    const live = await alreadyLive(post);
    log(`checking ${CHECK} with Instagram (${post.images.length} slides, caption ${post.caption.length} letters, comment ${post.comment?.length ?? 0})${live ? ': ALREADY LIVE' : ''}`);
    await build(post);
    return log(`  ✓ Instagram accepts ${CHECK}. Nothing was published.`);
  }
  let now = Date.now();
  // GitHub starts scheduled runs late and irregularly; an early run waits for the exact minute.
  const next = posts.find((p) => !existsSync(join(doneDir, `${p.id}.json`)) && Date.parse(p.publishAt) > now);
  const overdue = posts.some((p) => !existsSync(join(doneDir, `${p.id}.json`)) && Date.parse(p.publishAt) <= now);
  if (!FORCE && !DRY && !overdue && next && WAIT_MAX_MIN > 0) {
    const ms = Date.parse(next.publishAt) - now;
    if (ms <= WAIT_MAX_MIN * 60000) {
      log(`waiting ${Math.round(ms / 60000)} min for ${next.id} at ${next.publishAt}`);
      await sleep(ms + 2000);
      now = Date.now();
      // The checkout is hours old by now: a post edited, re-timed or withdrawn meanwhile must win.
      try {
        execSync(`git pull --ff-only --quiet origin ${BRANCH}`, { cwd: ROOT, stdio: 'pipe' });
        posts = load();
        log('queue refreshed after waiting');
      } catch (e) {
        throw new Error(`could not refresh the queue after waiting; publishing nothing (${String(e.message).split('\n')[0]})`);
      }
    }
  }
  const due = posts.filter((p) => (FORCE ? p.id === FORCE : Date.parse(p.publishAt) <= now) && !existsSync(join(doneDir, `${p.id}.json`)));
  log(`${posts.length} queued, ${due.length} due${FORCE ? ` (forced: ${FORCE})` : ''}`);
  for (const p of posts) log(`  ${p.id}  ${p.publishAt}  ${p.kind}  ${p.images.length} image(s)${p.comment ? '  + comment' : ''}`);
  if (FORCE && !due.length) throw new Error(`${FORCE} is not in the queue (or already published)`);
  if (DRY) {
    for (const p of due) {
      const live = await alreadyLive(p);
      log(`  due: ${p.id}${live ? ` (already on Instagram: ${live.permalink}; would be recorded, not posted)` : ''}`);
    }
    return log('dry run: nothing published');
  }

  let failures = 0;
  for (const post of due.slice(0, MAX_PER_RUN)) {
    // If this check cannot run, publish nothing: the hourly backstop retries, a duplicate cannot be undone.
    const live = await alreadyLive(post);
    if (live) {
      writeFileSync(join(doneDir, `${post.id}.json`), JSON.stringify({ id: post.id, mediaId: live.id, permalink: live.permalink, publishedAt: new Date(String(live.timestamp).replace(/([+-]\d\d)(\d\d)$/, '$1:$2')).toISOString(), scheduledFor: post.publishAt, note: 'found already live; not posted again' }, null, 2) + '\n');
      rmSync(join(queueDir, post.id), { recursive: true, force: true });
      log(`  = ${post.id} is already on Instagram (${live.permalink}); recorded, not posted again`);
      continue;
    }
    log(`publishing ${post.id}`);
    try {
      const r = await publish(post);
      const publishedAt = new Date().toISOString();
      // Record the post before anything else can fail: a live post must never be retried.
      writeFileSync(join(doneDir, `${post.id}.json`), JSON.stringify({ id: post.id, ...r, publishedAt, scheduledFor: post.publishAt }, null, 2) + '\n');
      const c = await firstComment(r.mediaId, post.comment);
      if (post.comment) writeFileSync(join(doneDir, `${post.id}.json`), JSON.stringify({ id: post.id, ...r, publishedAt, scheduledFor: post.publishAt, ...c }, null, 2) + '\n');
      rmSync(join(queueDir, post.id), { recursive: true, force: true });
      log(`  ✓ ${r.permalink}`);
    } catch (e) {
      failures++;
      // counted in the queue, so that the next hourly run knows (the workflow commits this file)
      writeFileSync(join(queueDir, post.id, 'post.json'), JSON.stringify({ ...post, tries: (post.tries ?? 0) + 1 }, null, 2) + '\n');
      log(`  ✗ ${post.id}: ${String(e.message).replaceAll(TOKEN, '<token>')}`);
    }
  }
  if (failures) process.exitCode = 1;
}

main().catch((e) => {
  console.error(String(e.message).replaceAll(TOKEN ?? '\u0000', '<token>'));
  process.exit(1);
});
