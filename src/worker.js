// PINNED KOREA — static site + /api/translate (Workers AI) + /api/board (Durable Object, SQLite)
import { DurableObject } from 'cloudflare:workers';
const CODES = { en: 'en', ko: 'ko', ja: 'ja', zh: 'zh', tw: 'tw', es: 'es', vi: 'vi', th: 'th', id: 'id', de: 'de', fr: 'fr' };
const NAMES = { en: 'English', ko: 'Korean', ja: 'Japanese', zh: 'Simplified Chinese', tw: 'Traditional Chinese (Taiwan)', es: 'Spanish', vi: 'Vietnamese', th: 'Thai', id: 'Indonesian', de: 'German', fr: 'French' };
const SPEECH = ' IMPORTANT: the input is a raw speech-recognition transcript. Punctuation is missing or unreliable and some words may be misheard (similar-sounding words, wrong particles or endings). Before translating, decide from the wording and the preceding conversation whether the speaker is asking a question, answering one, making a request, stating something, exclaiming, or only reacting with a short filler or backchannel (e.g. 네, 아, 음, 그렇군요, 어머, yeah, oh, uh-huh). Then translate with the matching sentence type: use proper question forms and ? for questions, ! for exclamations, never turn an answer into a question or a question into a statement, and render short reactions as the natural equivalent a native speaker would say. If a word looks like a mishearing, choose the reading that fits the context.';
const json = (o, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });



// ---- Korean place-name localisation (Revised Romanization fallback + Workers AI) ----
const RL = 'g kk n d tt r m b pp s ss  j jj ch k t p h'.split(' ');
const RV = 'a ae ya yae eo e yeo ye o wa wae oe yo u wo we wi yu eu ui i'.split(' ');
const RT = ['', 'k', 'k', 'k', 'n', 'n', 'n', 't', 'l', 'k', 'm', 'p', 'l', 'l', 'p', 'l', 'm', 'p', 'p', 't', 't', 'ng', 't', 't', 'k', 't', 'p', 't'];
const BRAND = [[/세븐일레븐/g, '7-Eleven'], [/이마트24/g, 'emart24'], [/미니스톱/g, 'Ministop'], [/씨유|CU/g, 'CU'], [/지에스25|GS25/g, 'GS25']];
function romanize(t) {
  let o = t;
  const keep = [];
  BRAND.forEach(([re, v], i) => { o = o.replace(re, () => { keep.push(v); return '\u0001' + (keep.length - 1) + '\u0002'; }); });
  o = o.replace(/지하/g, 'B').replace(/(\d)호선/g, 'Line $1').replace(/([가-힣]+)역/g, '$1 Stn.');
  let r = '';
  for (const ch of o) {
    const c = ch.charCodeAt(0);
    if (c >= 0xac00 && c <= 0xd7a3) {
      const n = c - 0xac00, f = n % 28, v = ((n - f) / 28) % 21, l = Math.floor(n / 588);
      r += RL[l] + RV[v] + RT[f];
    } else r += ch;
  }
  r = r.replace(/\u0001(\d+)\u0002/g, (m, i) => ' ' + keep[+i] + ' ').replace(/\s+/g, ' ').trim();
  return r.replace(/(^|[\s(])([a-z])/g, (m, a, b) => a + b.toUpperCase());
}
async function localize(env, ctx, items, lang) {
  if (lang === 'ko' || !NAMES[lang]) return items;
  items.forEach((d) => { d.o = d.n; d.n = romanize(d.n); d.a = romanize(d.a); });
  if (!env.AI) return items;
  try {
    const key = new Request('https://pk-cache.local/loc/' + lang + '/' + (await sha(items.map((d) => d.o + '|' + d.a).join('\n'))));
    const hit = await caches.default.match(key);
    let arr = hit ? await hit.json() : null;
    if (!arr) {
      const src = items.map((d) => ({ n: d.o, a: d.a }));
      const r = await env.AI.run('@cf/meta/llama-3.3-70b-instruct-fp8-fast', {
        messages: [
          { role: 'system', content: 'You localize Korean place names and addresses for a foreign tourist. Target language: ' + NAMES[lang] + '. For each item return its name (n) and address (a) written so the tourist can read and say it: brand names in their international form (CU, GS25, 7-Eleven, emart24), station names as "<Name> Station Line N" in the target language, other names transliterated by sound (Japanese in katakana, Chinese in common Chinese usage, Vietnamese in natural Vietnamese with diacritics, English/Spanish in Revised Romanization) with common words translated (e.g. restroom, police box). Keep numbers exact. Output ONLY a JSON array with the same length and order: [{"n":"...","a":"..."}].' },
          { role: 'user', content: JSON.stringify(src) },
        ],
        max_tokens: 1200, temperature: 0.1,
      });
      let resp = r && (r.response !== undefined ? r.response : r.result && r.result.response);
      if (typeof resp === 'string') { const m = resp.match(/\[[\s\S]*\]/); resp = m ? JSON.parse(m[0]) : null; }
      if (resp && !Array.isArray(resp) && typeof resp === 'object') resp = resp.items || resp.result || Object.values(resp).find(Array.isArray) || null;
      arr = Array.isArray(resp) ? resp : null;
      if (Array.isArray(arr) && arr.length === items.length) ctx.waitUntil(caches.default.put(key, new Response(JSON.stringify(arr), { headers: { 'cache-control': 'public, max-age=2592000' } })));
    }
    if (Array.isArray(arr) && arr.length === items.length) items.forEach((d, i) => { const x = arr[i] || {}; if (x.n && String(x.n).length < 80) d.n = String(x.n); if (x.a && String(x.a).length < 160) d.a = String(x.a); });
  } catch (e) { /* keep romanized */ }
  return items;
}

const clip = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim().slice(0, n);
const hasLink = (t) => /(https?:\/\/|www\.|\.(com|net|org|kr|io|co)\b)/i.test(t);
async function sha(t) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(t));
  return [...new Uint8Array(d)].map((x) => x.toString(16).padStart(2, '0')).join('').slice(0, 32);
}

async function notify(env, origin, kind, b) {
  const isPost = kind === 'post';
  const payload = {
    _subject: isPost ? '[PINNED KOREA] 새 글: ' + clip(b.place, 60) : '[PINNED KOREA] 새 답글 (글 #' + Number(b.postId) + ')',
    _template: 'box', _captcha: 'false',
    종류: isPost ? '새 글' : '새 답글',
    닉네임: clip(b.nick, 24) || 'Traveler',
    장소: isPost ? clip(b.place, 60) : '(글 #' + Number(b.postId) + ')',
    내용: clip(b.text, 600),
    시간: new Date().toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' }),
    바로가기: origin + '/#sec-board',
  };
  try {
    await fetch('https://formsubmit.co/ajax/' + env.NOTIFY_EMAIL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', origin, referer: origin + '/' },
      body: JSON.stringify(payload),
    });
  } catch (e) { /* best-effort */ }
}

const TG_LANGS = ['ko', 'en', 'ja', 'zh', 'tw', 'es', 'vi'];
const TG_REPLY = {
  ko: '안녕하세요, PINNED KOREA입니다.\n핀드 투게더 신청이 접수되었습니다. 매달 1~2팀을 선정해 이메일로 개별 연락드리며, 선정되지 않은 경우 별도 연락이 가지 않을 수 있습니다.\n신청 시 동의하신 내용(개인정보·촬영·초상권·비용·안전)은 신청 시각과 함께 기록되어 있고, 선정 후 사전 대화에서 한 번 더 확인합니다. 신청 정보는 선정되지 않으면 6개월 후 삭제됩니다.\n감사합니다.',
  en: 'Hello from PINNED KOREA.\nWe have received your Pinned Together application. We choose 1–2 travelers each month and contact them personally by email; if you are not chosen, you may not hear from us.\nYour consents (privacy, filming/portrait, costs, safety) are recorded with the time you applied, and we will confirm them again in a pre-chat if you are chosen. If you are not chosen, your application is deleted after 6 months.\nThank you!',
  ja: 'PINNED KOREAです。\nPinned Togetherのお申込みを受け付けました。毎月1〜2組を選考し、メールで個別にご連絡します。選ばれなかった場合はご連絡しないことがあります。\nお申込み時の同意内容（個人情報・撮影／肖像権・費用・安全）は申込時刻とともに記録されており、選ばれた場合は事前のやり取りで再度確認します。選ばれなかった場合、申込情報は6か月後に削除されます。\nありがとうございます。',
  zh: '你好，这里是PINNED KOREA。\n我们已收到你的Pinned Together申请。每月选出1–2组并通过邮件单独联系；未入选时可能不会另行通知。\n你在申请时同意的内容（个人信息、拍摄/肖像权、费用、安全）已连同申请时间记录在案，入选后会在事前沟通中再次确认。未入选者的申请信息将在6个月后删除。\n谢谢！',
  tw: '你好，這裡是PINNED KOREA。\n我們已收到你的Pinned Together申請。每月選出1–2組並以電子郵件單獨聯絡；未入選時可能不會另行通知。\n你在申請時同意的內容（個人資料、拍攝/肖像權、費用、安全）已連同申請時間記錄在案，入選後會在事前溝通中再次確認。未入選者的申請資料將於6個月後刪除。\n謝謝！',
  es: 'Hola, somos PINNED KOREA.\nHemos recibido tu solicitud de Pinned Together. Elegimos 1–2 viajeros cada mes y los contactamos por correo; si no resultas elegido, es posible que no te escribamos.\nTus consentimientos (privacidad, grabación/imagen, costes, seguridad) quedan registrados con la hora de la solicitud y los confirmaremos de nuevo en la charla previa si te eligen. Si no te eligen, tu solicitud se borra a los 6 meses.\n¡Gracias!',
  vi: 'Xin chào, đây là PINNED KOREA.\nChúng tôi đã nhận đăng ký Pinned Together của bạn. Mỗi tháng chúng tôi chọn 1–2 nhóm và liên hệ riêng qua email; nếu không được chọn, bạn có thể sẽ không nhận được liên hệ.\nCác nội dung bạn đã đồng ý (quyền riêng tư, quay phim/hình ảnh, chi phí, an toàn) được lưu cùng thời điểm đăng ký, và sẽ được xác nhận lại khi trò chuyện trước nếu bạn được chọn. Nếu không được chọn, thông tin đăng ký sẽ bị xóa sau 6 tháng.\nCảm ơn bạn!',
};
const TG_TYPE = { solo: '혼자', couple: '커플', 'friends-family': '친구·가족' };
async function notifyTogether(env, origin, b) {
  const rl = TG_LANGS.includes(b.replyLang) ? b.replyLang : 'en';
  const payload = {
    _subject: '[PINNED KOREA] 핀드 투게더 신청: ' + (clip(b.name, 40) || 'Traveler') + ' · ' + clip(b.place, 80),
    _template: 'box', _captcha: 'false',
    email: b.email,
    _autoresponse: TG_REPLY[rl],
    이름: clip(b.name, 40) || '(없음)',
    이메일: b.email,
    메신저: clip(b.msg, 80) || '(없음)',
    국가: clip(b.country, 60) || '(없음)',
    '안내 언어': rl,
    유형: TG_TYPE[b.type] || b.type,
    '가고 싶은 곳': clip(b.place, 80),
    '희망 시기': clip(b.when, 40) || '(없음)',
    내용: clip(b.note, 600) || '(없음)',
    '동의 버전': b.consentV,
    ['동의 전문(' + b.siteLang + ')']: clip(b.consent, 3000),
    '접수 시각': new Date().toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' }),
  };
  try {
    await fetch('https://formsubmit.co/ajax/' + env.NOTIFY_EMAIL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', origin, referer: origin + '/' },
      body: JSON.stringify(payload),
    });
  } catch (e) { /* best-effort: the application is already stored */ }
}

export class Board extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS posts(id INTEGER PRIMARY KEY AUTOINCREMENT, nick TEXT, place TEXT, body TEXT, ts INTEGER, th TEXT, likes INTEGER DEFAULT 0, reports INTEGER DEFAULT 0);
      CREATE TABLE IF NOT EXISTS replies(id INTEGER PRIMARY KEY AUTOINCREMENT, post_id INTEGER, nick TEXT, body TEXT, ts INTEGER, th TEXT, reports INTEGER DEFAULT 0);
      CREATE TABLE IF NOT EXISTS votes(post_id INTEGER, voter TEXT, PRIMARY KEY(post_id, voter));
      CREATE TABLE IF NOT EXISTS rate(voter TEXT, ts INTEGER);
      CREATE TABLE IF NOT EXISTS pins(id TEXT PRIMARY KEY, name TEXT, la REAL, lo REAL, cnt INTEGER DEFAULT 0);
      CREATE TABLE IF NOT EXISTS pinlog(d TEXT, id TEXT, PRIMARY KEY(d, id));
      CREATE TABLE IF NOT EXISTS ratings(d TEXT, id TEXT, s INTEGER, PRIMARY KEY(d, id));
      CREATE TABLE IF NOT EXISTS together(id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER, name TEXT, email TEXT, msg TEXT, country TEXT, reply_lang TEXT, site_lang TEXT, type TEXT, place TEXT, when_ TEXT, note TEXT, consent_v TEXT, consent TEXT, vh TEXT);`);
  }
  rows(q, ...a) { return this.sql.exec(q, ...a).toArray(); }
  limited(voter) {
    const now = Date.now();
    this.sql.exec('DELETE FROM rate WHERE ts < ?', now - 600000);
    const n = this.rows('SELECT COUNT(*) c FROM rate WHERE voter=?', voter)[0].c;
    if (n >= 6) return true;
    this.sql.exec('INSERT INTO rate(voter, ts) VALUES(?,?)', voter, now);
    return false;
  }
  async fetch(req) {
    const u = new URL(req.url);
    const voter = req.headers.get('x-voter') || 'anon';
    if (u.pathname === '/list') {
      const top = u.searchParams.get('sort') === 'top';
      const posts = this.rows(`SELECT id,nick,place,body,ts,likes FROM posts WHERE reports<3 ORDER BY ${top ? 'likes DESC, ts DESC' : 'ts DESC'} LIMIT 60`);
      const ids = posts.map((p) => p.id);
      const rep = ids.length ? this.rows(`SELECT id,post_id,nick,body,ts FROM replies WHERE reports<3 AND post_id IN (${ids.join(',')}) ORDER BY ts ASC`) : [];
      const mine = new Set(this.rows('SELECT post_id FROM votes WHERE voter=?', voter).map((r) => r.post_id));
      posts.forEach((p) => { p.replies = rep.filter((r) => r.post_id === p.id); p.liked = mine.has(p.id); });
      return Response.json({ posts });
    }
    if (u.pathname === '/pin') {
      const b = await req.json().catch(() => null);
      if (!b || typeof b.id !== 'string' || typeof b.d !== 'string') return Response.json({ ok: false }, { status: 400 });
      const id = b.id.slice(0, 64), d = b.d.slice(0, 40), name = String(b.n || '').slice(0, 80);
      const la = Number(b.la), lo = Number(b.lo);
      if (!id || !d || !isFinite(la) || !isFinite(lo)) return Response.json({ ok: false }, { status: 400 });
      const has = this.rows('SELECT 1 x FROM pinlog WHERE d=? AND id=?', d, id).length > 0;
      if (b.on && !has) {
        if (this.rows('SELECT COUNT(*) c FROM pinlog WHERE d=?', d)[0].c >= 300) return Response.json({ ok: false }, { status: 429 });
        this.sql.exec('INSERT INTO pinlog(d,id) VALUES(?,?)', d, id);
        this.sql.exec('INSERT INTO pins(id,name,la,lo,cnt) VALUES(?,?,?,?,1) ON CONFLICT(id) DO UPDATE SET cnt=cnt+1', id, name, la, lo);
      } else if (!b.on && has) {
        this.sql.exec('DELETE FROM pinlog WHERE d=? AND id=?', d, id);
        this.sql.exec('UPDATE pins SET cnt=MAX(cnt-1,0) WHERE id=?', id);
      }
      return Response.json({ ok: true });
    }
    if (u.pathname === '/rate') {
      const b = await req.json().catch(() => null);
      if (!b || typeof b.id !== 'string' || typeof b.d !== 'string') return Response.json({ ok: false }, { status: 400 });
      const id = b.id.slice(0, 64), d = b.d.slice(0, 40), sv = Math.round(Number(b.s));
      if (!id || !d || !(sv >= 0 && sv <= 5)) return Response.json({ ok: false }, { status: 400 });
      if (sv === 0) { this.sql.exec('DELETE FROM ratings WHERE d=? AND id=?', d, id); return Response.json({ ok: true }); }
      if (this.rows('SELECT COUNT(*) c FROM ratings WHERE d=?', d)[0].c >= 300) return Response.json({ ok: false }, { status: 429 });
      this.sql.exec('INSERT INTO ratings(d,id,s) VALUES(?,?,?) ON CONFLICT(d,id) DO UPDATE SET s=excluded.s', d, id, sv);
      const la = Number(b.la), lo = Number(b.lo);
      if (isFinite(la) && isFinite(lo)) this.sql.exec('INSERT INTO pins(id,name,la,lo,cnt) VALUES(?,?,?,?,0) ON CONFLICT(id) DO NOTHING', id, String(b.n || '').slice(0, 80), la, lo);
      return Response.json({ ok: true });
    }
    if (u.pathname === '/pintop') {
      const items = this.rows('SELECT id, name n, la, lo, cnt c FROM pins WHERE cnt>0 ORDER BY cnt DESC, rowid ASC LIMIT 10');
      const avg = {};
      this.rows('SELECT id, ROUND(AVG(s),1) a, COUNT(*) c FROM ratings GROUP BY id LIMIT 800').forEach((r) => { avg[r.id] = [r.a, r.c]; });
      items.forEach((x) => { if (avg[x.id]) x.a = avg[x.id][0]; });
      return new Response(JSON.stringify({ items, avg }), { headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'public, max-age=60' } });
    }
    if (u.pathname === '/events') {
      const v = await this.ctx.storage.get('events');
      return v ? new Response(v, { headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'public, max-age=1800' } }) : Response.json({ error: 'none' }, { status: 404 });
    }
    if (u.pathname === '/rank') {
      const v = await this.ctx.storage.get('rank');
      return v ? new Response(v, { headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'public, max-age=1800' } }) : Response.json({ error: 'none' }, { status: 404 });
    }
    if (u.pathname === '/rank-set') { await this.ctx.storage.put('rank', await req.text()); return Response.json({ ok: true }); }
    if (u.pathname === '/lastrun') { const v = await this.ctx.storage.get('lastrun'); return new Response(v || '{}', { headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } }); }
    if (u.pathname === '/lastrun-set') { await this.ctx.storage.put('lastrun', await req.text()); return Response.json({ ok: true }); }
    if (u.pathname === '/auto') {
      const v = await this.ctx.storage.get('auto');
      return v ? new Response(v, { headers: { 'content-type': 'application/json; charset=utf-8' } }) : Response.json({ error: 'none' }, { status: 404 });
    }
    if (u.pathname === '/local') {
      const v = await this.ctx.storage.get('local');
      return v ? new Response(v, { headers: { 'content-type': 'application/json; charset=utf-8' } }) : new Response('none', { status: 404 });
    }
    if (u.pathname === '/local-set') { await this.ctx.storage.put('local', await req.text()); return Response.json({ ok: true }); }
    if (u.pathname === '/auto-set') { await this.ctx.storage.put('auto', await req.text()); return Response.json({ ok: true }); }
    if (u.pathname === '/kp' || u.pathname === '/kpc') {
      const v = await this.ctx.storage.get(u.pathname.slice(1));
      return v ? new Response(v, { headers: { 'content-type': 'application/json; charset=utf-8' } }) : Response.json({ error: 'none' }, { status: 404 });
    }
    if (u.pathname === '/kp-set' || u.pathname === '/kpc-set') { await this.ctx.storage.put(u.pathname.slice(1, -4), await req.text()); return Response.json({ ok: true }); }
    if (u.pathname === '/events-set') { await this.ctx.storage.put('events', await req.text()); return Response.json({ ok: true }); }
    if (u.pathname === '/together-list') return Response.json({ rows: this.rows('SELECT * FROM together ORDER BY id DESC LIMIT 200') });
    const b = await req.json().catch(() => ({}));
    if (u.pathname === '/together') {
      if (this.limited(voter)) return Response.json({ error: 'rate' }, { status: 429 });
      const r = this.rows('INSERT INTO together(ts,name,email,msg,country,reply_lang,site_lang,type,place,when_,note,consent_v,consent,vh) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING id', Date.now(), b.name, b.email, b.msg, b.country, b.replyLang, b.siteLang, b.type, b.place, b.when, b.note, b.consentV, b.consent, voter);
      return Response.json({ id: r[0].id });
    }
    if (u.pathname === '/post') {
      const nick = clip(b.nick, 24) || 'Traveler', place = clip(b.place, 60), body = clip(b.text, 600);
      if (!place || body.length < 4) return Response.json({ error: 'short' }, { status: 400 });
      if (hasLink(body) || hasLink(place) || hasLink(nick)) return Response.json({ error: 'link' }, { status: 400 });
      if (this.limited(voter)) return Response.json({ error: 'rate' }, { status: 429 });
      const token = crypto.randomUUID();
      const r = this.rows('INSERT INTO posts(nick,place,body,ts,th) VALUES(?,?,?,?,?) RETURNING id', nick, place, body, Date.now(), await sha(token));
      return Response.json({ id: r[0].id, token });
    }
    if (u.pathname === '/reply') {
      const nick = clip(b.nick, 24) || 'Traveler', body = clip(b.text, 400), pid = Number(b.postId);
      if (!pid || body.length < 2) return Response.json({ error: 'short' }, { status: 400 });
      if (hasLink(body) || hasLink(nick)) return Response.json({ error: 'link' }, { status: 400 });
      if (!this.rows('SELECT id FROM posts WHERE id=?', pid).length) return Response.json({ error: 'nopost' }, { status: 404 });
      if (this.limited(voter)) return Response.json({ error: 'rate' }, { status: 429 });
      const token = crypto.randomUUID();
      const r = this.rows('INSERT INTO replies(post_id,nick,body,ts,th) VALUES(?,?,?,?,?) RETURNING id', pid, nick, body, Date.now(), await sha(token));
      return Response.json({ id: r[0].id, token });
    }
    if (u.pathname === '/like') {
      const pid = Number(b.postId);
      if (!this.rows('SELECT id FROM posts WHERE id=?', pid).length) return Response.json({ error: 'nopost' }, { status: 404 });
      const had = this.rows('SELECT 1 x FROM votes WHERE post_id=? AND voter=?', pid, voter).length;
      if (had) { this.sql.exec('DELETE FROM votes WHERE post_id=? AND voter=?', pid, voter); this.sql.exec('UPDATE posts SET likes=MAX(0,likes-1) WHERE id=?', pid); }
      else { this.sql.exec('INSERT INTO votes(post_id,voter) VALUES(?,?)', pid, voter); this.sql.exec('UPDATE posts SET likes=likes+1 WHERE id=?', pid); }
      return Response.json({ liked: !had, likes: this.rows('SELECT likes FROM posts WHERE id=?', pid)[0].likes });
    }
    if (u.pathname === '/delete') {
      const tbl = b.kind === 'reply' ? 'replies' : 'posts', id = Number(b.id), h = await sha(String(b.token || ''));
      const r = this.rows(`SELECT id FROM ${tbl} WHERE id=? AND th=?`, id, h);
      if (!r.length) return Response.json({ error: 'forbidden' }, { status: 403 });
      this.sql.exec(`DELETE FROM ${tbl} WHERE id=?`, id);
      if (tbl === 'posts') { this.sql.exec('DELETE FROM replies WHERE post_id=?', id); this.sql.exec('DELETE FROM votes WHERE post_id=?', id); }
      return Response.json({ ok: true });
    }
    if (u.pathname === '/report') {
      const tbl = b.kind === 'reply' ? 'replies' : 'posts';
      this.sql.exec(`UPDATE ${tbl} SET reports=reports+1 WHERE id=?`, Number(b.id));
      return Response.json({ ok: true });
    }
    return Response.json({ error: 'not found' }, { status: 404 });
  }
}

const RC = { 11: 'seoul', 26: 'busan', 27: 'daegu', 28: 'incheon', 29: 'gwangju', 30: 'daejeon', 31: 'ulsan', 36: 'chungnam', 41: 'gyeonggi', 43: 'chungbuk', 44: 'chungnam', 46: 'jeonnam', 47: 'gyeongbuk', 48: 'gyeongnam', 50: 'jeju', 51: 'gangwon', 42: 'gangwon', 52: 'jeonbuk', 45: 'jeonbuk' };
const RXY = { seoul: [37.56, 126.99], gyeonggi: [37.45, 127.45], incheon: [37.45, 126.55], gangwon: [37.75, 128.3], chungbuk: [36.75, 127.8], chungnam: [36.5, 126.85], daejeon: [36.35, 127.4], gyeongbuk: [36.55, 128.8], daegu: [35.87, 128.6], gyeongnam: [35.4, 128.2], busan: [35.14, 129.05], ulsan: [35.55, 129.3], jeonbuk: [35.75, 127.15], jeonnam: [34.95, 126.95], gwangju: [35.16, 126.85], jeju: [33.38, 126.55] };
// Read a JSON body; on failure return a short diagnostic (data.go.kr answers key problems with 200 + XML).
// data.go.kr gives an Encoding key (has %xx) and a Decoding key; accept either so it is never double-encoded.
function tourKey(env) {
  const k = String(env.TOUR_KEY || '').trim();
  if (/%[0-9A-Fa-f]{2}/.test(k)) { try { return decodeURIComponent(k); } catch (e) {} }
  return k;
}
async function readJson(r) {
  const t = await r.text();
  try { return { j: JSON.parse(t) }; } catch (e) { return { err: 'bad body: ' + t.replace(/\s+/g, ' ').slice(0, 140) }; }
}
// Pull festivals from KTO TourAPI (EngService2) and keep them in the Board DO. Needs the TOUR_KEY secret.
async function refreshEvents(env) {
  if (!env.TOUR_KEY) return { ok: false, why: 'no TOUR_KEY' };
  const d = new Date(Date.now() + 9 * 3600e3), ymd = (x) => x.toISOString().slice(0, 10).replace(/-/g, '');
  const start = ymd(d), cut = ymd(new Date(d.getTime() + 400 * 864e5));
  const out = [];
  for (let p = 1; p <= 10; p++) {
    const r = await fetch('https://apis.data.go.kr/B551011/EngService2/searchFestival2?serviceKey=' + encodeURIComponent(tourKey(env)) + '&MobileOS=ETC&MobileApp=PinnedKorea&_type=json&numOfRows=100&pageNo=' + p + '&arrange=A&eventStartDate=' + start);
    if (!r.ok) { const b = (await r.text()).replace(/\s+/g, ' ').slice(0, 160); return { ok: false, why: 'http ' + r.status + ' ' + b }; }
    const rj = await readJson(r); if (rj.err) return { ok: false, why: rj.err };
    const j = rj.j, bd = j.response && j.response.body, it = bd && bd.items && bd.items.item;
    if (!it) break;
    for (const x of it) {
      const la = parseFloat(x.mapy), lo = parseFloat(x.mapx);
      if (!(la > 0) || !(lo > 0) || x.eventenddate < start || x.eventstartdate > cut) continue;
      let reg = RC[String(x.lDongRegnCd || '')];
      if (!reg) reg = Object.keys(RXY).sort((a, b) => ((RXY[a][0] - la) ** 2 + (RXY[a][1] - lo) ** 2) - ((RXY[b][0] - la) ** 2 + (RXY[b][1] - lo) ** 2))[0];
      out.push({ id: x.contentid, t: String(x.title || '').trim(), s: x.eventstartdate, e: x.eventenddate, r: reg, la: +la.toFixed(4), lo: +lo.toFixed(4), a: String(x.addr1 || '').trim(), i: String(x.firstimage || '').replace('http://', 'https://') });
    }
    if (p * 100 >= bd.totalCount) break;
  }
  if (!out.length) return { ok: false, why: 'empty' };
  out.sort((a, b) => (a.s + a.t).localeCompare(b.s + b.t));
  const stub = env.BOARD.get(env.BOARD.idFromName('main'));
  await stub.fetch('https://board/events-set', { method: 'POST', body: JSON.stringify({ upd: d.toISOString().slice(0, 19) + '+09:00', ev: out }) });
  return { ok: true, n: out.length };
}

const SIDO = { 11: '서울', 26: '부산', 27: '대구', 28: '인천', 29: '광주', 30: '대전', 31: '울산', 36: '세종', 41: '경기', 42: '강원', 51: '강원', 43: '충북', 44: '충남', 45: '전북', 52: '전북', 46: '전남', 47: '경북', 48: '경남', 50: '제주' };
// Foreign visitors by district (KTO DataLab, mobile-network based). Data lags ~1 month, so find the latest available day first.
async function refreshRank(env) {
  if (!env.TOUR_KEY) return { ok: false, why: 'no TOUR_KEY' };
  const base = 'https://apis.data.go.kr/B551011/DataLabService/locgoRegnVisitrDDList?serviceKey=' + encodeURIComponent(tourKey(env)) + '&MobileOS=ETC&MobileApp=PinnedKorea&_type=json';
  const fmt = (d) => d.toISOString().slice(0, 10).replace(/-/g, '');
  const cnt = async (s, e, rows, page) => {
    const r = await fetch(base + '&numOfRows=' + rows + '&pageNo=' + page + '&startYmd=' + s + '&endYmd=' + e);
    if (!r.ok) { const b = (await r.text()).replace(/\s+/g, ' ').slice(0, 160); throw new Error('http ' + r.status + ' ' + b); }
    const rj = await readJson(r); if (rj.err) throw new Error(rj.err);
    return rj.j.response.body;
  };
  const now = new Date(Date.now() + 9 * 3600e3);
  let probe = null;
  for (let k = 3; k <= 70 && !probe; k += 7) { const d = new Date(now.getTime() - k * 864e5); if ((await cnt(fmt(d), fmt(d), 1, 1)).totalCount > 0) probe = d; }
  if (!probe) return { ok: false, why: 'no data' };
  let last = probe;
  for (let k = 1; k <= 6; k++) { const d = new Date(probe.getTime() + k * 864e5); if (d > now) break; if ((await cnt(fmt(d), fmt(d), 1, 1)).totalCount > 0) last = d; }
  const first = new Date(last.getTime() - 13 * 864e5), tot = {};
  for (let p = 1; p <= 20; p++) {
    const b = await cnt(fmt(first), fmt(last), 1000, p), it = b.items && b.items.item;
    if (!it) break;
    for (const x of it) if (x.touDivCd === '3') { const o = (tot[x.signguCode] = tot[x.signguCode] || { n: x.signguNm, v: 0 }); o.v += parseFloat(x.touNum) || 0; }
    if (p * 1000 >= b.totalCount) break;
  }
  const top = Object.entries(tot).sort((a, b) => b[1].v - a[1].v).slice(0, 12).map(([c, o]) => ({ c, n: (SIDO[c.slice(0, 2)] || '') + ' ' + o.n, v: Math.round(o.v / 14) }));
  if (!top.length) return { ok: false, why: 'empty' };
  const stub = env.BOARD.get(env.BOARD.idFromName('main'));
  await stub.fetch('https://board/rank-set', { method: 'POST', body: JSON.stringify({ from: fmt(first), to: fmt(last), days: 14, top }) });
  return { ok: true, to: fmt(last) };
}

// Olive Young Day is held on the 25th-27th of every month (estimate; the quarterly 올영세일 is curated by hand).
function oliveYoungDays(env) {
  const d = new Date(Date.now() + 9 * 3600e3), today = d.toISOString().slice(0, 10).replace(/-/g, ''), out = [];
  for (let k = 0; k < 4; k++) {
    const m = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + k, 1)), y = m.getUTCFullYear(), mo = String(m.getUTCMonth() + 1).padStart(2, '0');
    if (y + mo + '27' < today) continue;
    out.push({ id: 'oy' + y + mo, k: 'beauty', t: '올영데이 (' + (m.getUTCMonth() + 1) + '월)', s: y + mo + '25', e: y + mo + '27', r: 'seoul', la: 37.5636, lo: 126.9853, a: '전국 올리브영 · 매월 25~27일 기준(추정)', src: 'https://www.oliveyoung.co.kr', st: 'Olive Young (매월 25~27일 기준)', te: 'Olive Young Day (' + mo + ')', ve: 'Olive Young stores nationwide' });
  }
  return out;
}
// Seoul Open Data (열린데이터광장) culturalEventInfo. Needs the SEOUL_KEY secret.
// Events removed on request (not weekly-event material). Matched against each event's source URL.
// Events running longer than 30 days are standing exhibitions/programs, not weekly-event material.
const evDays = (x) => { const p = (v) => Date.UTC(+String(v).slice(0, 4), +String(v).slice(4, 6) - 1, +String(v).slice(6, 8)); return x.s && x.e ? (p(x.e) - p(x.s)) / 864e5 : 0; };
const EV_HIDE = ['cultcode=159462'];
async function refreshSeoul(env) {
  if (!env.SEOUL_KEY) return { ok: false, why: 'no SEOUL_KEY', ev: [] };
  const d = new Date(Date.now() + 9 * 3600e3), today = d.toISOString().slice(0, 10).replace(/-/g, ''), out = [];
  // Service "aiViewCulture" (서울시 문화행사 정보, ~20k rows incl. 자치구). 1000 rows per request, so page through everything.
  for (let from = 1, total = 1e9; from <= total && from <= 30000; from += 1000) {
    const r = await fetch('http://openapi.seoul.go.kr:8088/' + encodeURIComponent(env.SEOUL_KEY) + '/json/aiViewCulture/' + from + '/' + (from + 999) + '/');
    if (!r.ok) return { ok: false, why: 'http ' + r.status, ev: [] };
    const rj = await readJson(r); if (rj.err) return { ok: false, why: rj.err, ev: [] };
    const j = rj.j, b = j.aiViewCulture;
    if (!b) return { ok: false, why: (j.RESULT && j.RESULT.MESSAGE) || 'bad response', ev: [] };
    total = b.list_total_count || 0;
    for (const x of b.row || []) {
      const s = String(x.STRTDATE || '').slice(0, 10).replace(/-/g, ''), e = String(x.END_DATE || '').slice(0, 10).replace(/-/g, '');
      let la = parseFloat(x.LAT), lo = parseFloat(x.LOT);
      if (la > 100 && lo < 100) [la, lo] = [lo, la];
      if (!s || !e || e < today || !(la > 33 && la < 39) || !(lo > 124 && lo < 132)) continue;
      out.push({ id: 'sl' + s + String(x.TITLE).replace(/\s/g, '').slice(0, 14), k: 'fest', t: String(x.TITLE || '').trim(), s, e, r: 'seoul', la: +la.toFixed(4), lo: +lo.toFixed(4), a: String(x.PLACE || '').trim(), v: [x.GUNAME, x.PLACE].filter(Boolean).join(' · '), src: String(x.HMPG_ADDR || x.ORG_LINK || 'https://culture.seoul.go.kr'), st: '서울시 문화행사', i: String(x.MAIN_IMG || '').replace('http://', 'https://') });
    }
    if (!(total > 0)) break;
  }
  out.sort((a, b) => (a.s + a.t).localeCompare(b.s + b.t));
  const seen = new Set(), uniq = out.filter((x) => !seen.has(x.id) && seen.add(x.id));
  return { ok: uniq.length > 0, why: uniq.length ? '' : 'empty', ev: uniq.slice(0, 120) };
}
// KOPIS (performing arts) - concerts. Own cron (23:10 KST) so it gets its own subrequest budget; facility/show lookups are cached in the DO.
const kTag = (x, t) => { const m = x.match(new RegExp('<' + t + '>([\\s\\S]*?)</' + t + '>')); return m ? m[1].trim() : ''; };
async function kGet(url) {
  await new Promise((ok) => setTimeout(ok, 800)); // be gentle with KOPIS (it blocks bursts)
  const r = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0 (compatible; PinnedKorea/1.0; +https://www.pinnedkorea.com)', accept: 'application/xml,text/xml,*/*' } });
  const t = await r.text();
  if (!r.ok) throw new Error('http ' + r.status + ' ' + t.replace(/\s+/g, ' ').slice(0, 140));
  return t;
}
async function refreshKopis(env, step) {
  if (!env.KOPIS_KEY) return { ok: false, why: 'no KOPIS_KEY' };
  const key = encodeURIComponent(String(env.KOPIS_KEY).trim()), B = 'http://www.kopis.or.kr/openApi/restful/';
  const stub = env.BOARD.get(env.BOARD.idFromName('main'));
  const cr = await stub.fetch('https://board/kpc'); const cache = cr.ok ? (await cr.json().catch(() => null)) || {} : {};
  cache.fac = cache.fac || {}; cache.shw = cache.shw || {};
  const d = new Date(Date.now() + 9 * 3600e3), ymd = (x) => x.toISOString().slice(0, 10).replace(/-/g, '');
  const CAP = +env.KOPIS_CAP || 30; let ext = 0, err = '', stop = false;
  const get = async (u) => { if (ext >= CAP) { stop = true; throw new Error('cap'); } ext++; try { return await kGet(u); } catch (e) { if (/Too many subrequests/.test(String(e.message || e))) stop = true; throw e; } };
  let shows;
  if (cache.list && cache.list.d === ymd(d)) shows = cache.list.v;
  else {
    const list = new Map();
    for (let w = 0; w < 3 && !stop; w++) {
      const a = new Date(d.getTime() + w * 31 * 864e5), b = new Date(a.getTime() + 30 * 864e5);
      for (let pg = 1; pg <= 3; pg++) {
        let t; try { t = await get(B + 'pblprfr?service=' + key + '&stdate=' + ymd(a) + '&eddate=' + ymd(b) + '&cpage=' + pg + '&rows=100&shcate=CCCD'); } catch (e) { err = String(e.message || e); break; }
        const rows = t.match(/<db>[\s\S]*?<\/db>/g) || [];
        if (!rows.length && w === 0 && pg === 1 && !/NODATA|<returncode>04/.test(t)) return { ok: false, why: 'bad body: ' + t.replace(/\s+/g, ' ').slice(0, 160) };
        for (const x of rows) { const id = kTag(x, 'mt20id'); if (id && !list.has(id)) list.set(id, { id, t: kTag(x, 'prfnm'), s: kTag(x, 'prfpdfrom').replace(/\./g, ''), e: kTag(x, 'prfpdto').replace(/\./g, ''), v: kTag(x, 'fcltynm'), i: kTag(x, 'poster').replace('http://', 'https://') }); }
        if (rows.length < 100) break;
      }
    }
    if (!list.size) return { ok: false, why: err || 'empty', ext };
    // only complete lists are cached for the day (all three windows read)
    shows = [...list.values()].sort((a, b) => a.s.localeCompare(b.s));
    if (!stop) cache.list = { d: ymd(d), v: shows };
  }
  let pend = 0;
  for (const x of shows) {
    if (stop) { if (!cache.shw[x.id] || !cache.fac[(cache.shw[x.id] || {}).f]) pend++; continue; }
    if (!cache.shw[x.id]) {
      try { const t = await get(B + 'pblprfr/' + x.id + '?service=' + key); cache.shw[x.id] = { f: kTag(t, 'mt10id'), u: (t.match(/<relateurl>([^<]+)<\/relateurl>/) || [])[1] || '' }; } catch (e) { if (!stop) err = String(e.message || e); pend++; continue; }
    }
    const f = cache.shw[x.id].f;
    if (f && !cache.fac[f]) {
      try { const t = await get(B + 'prfplc/' + f + '?service=' + key); cache.fac[f] = { la: parseFloat(kTag(t, 'la')), lo: parseFloat(kTag(t, 'lo')), a: kTag(t, 'adres') }; } catch (e) { if (!stop) err = String(e.message || e); pend++; continue; }
    }
  }
  const ev = [];
  for (const x of shows) {
    const sh = cache.shw[x.id], fc = sh && cache.fac[sh.f];
    if (!fc || !(fc.la > 30) || !(fc.lo > 120)) continue;
    const reg = Object.keys(RXY).sort((a, b) => ((RXY[a][0] - fc.la) ** 2 + (RXY[a][1] - fc.lo) ** 2) - ((RXY[b][0] - fc.la) ** 2 + (RXY[b][1] - fc.lo) ** 2))[0];
    ev.push({ id: 'kp' + x.id, k: 'kpop', t: x.t, s: x.s, e: x.e, r: reg, la: +fc.la.toFixed(5), lo: +fc.lo.toFixed(5), a: fc.a, v: x.v, src: (sh.u || ('https://www.kopis.or.kr/por/db/pblprfr/pblprfrView.do?menuId=MNU_00020&mt20id=' + x.id)).replace('http://', 'https://'), st: 'KOPIS', i: x.i });
  }
  if (!pend) { // everything resolved: drop cache entries no longer needed
    const keepF = new Set(shows.map((x) => cache.shw[x.id] && cache.shw[x.id].f)), keepS = new Set(shows.map((x) => x.id));
    for (const k of Object.keys(cache.shw)) if (!keepS.has(k)) delete cache.shw[k];
    for (const k of Object.keys(cache.fac)) if (!keepF.has(k)) delete cache.fac[k];
  }
  await stub.fetch('https://board/kpc-set', { method: 'POST', body: JSON.stringify(cache) });
  const upd = d.toISOString().slice(0, 19) + '+09:00';
  if (ev.length) await stub.fetch('https://board/kp-set', { method: 'POST', body: JSON.stringify({ upd, ev: ev.slice(0, 150) }) });
  return { ok: ev.length > 0, why: ev.length ? '' : (err || 'no coordinates'), n: ev.length, list: shows.length, pending: pend, step: step || 0, ext, err };
}
async function kopisJob(env, step) {
  step = step || 0;
  let r; try { r = await refreshKopis(env, step); } catch (e) { r = { ok: false, why: String(e && e.message || e) }; }
  try {
    const stub = env.BOARD.get(env.BOARD.idFromName('main'));
    const lr = await stub.fetch('https://board/lastrun'); const cur = (await lr.json().catch(() => ({}))) || {};
    cur.res = cur.res || {}; cur.res['KOPIS 공연'] = r; cur.kopisAt = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 19) + '+09:00';
    await stub.fetch('https://board/lastrun-set', { method: 'POST', body: JSON.stringify(cur) });
  } catch (e) { /* ignore */ }
  // not finished (per-invocation subrequest limit): ask a fresh invocation to continue, up to 80 times
  if (r && r.pending > 0 && step < 80 && env.KOPIS_KEY) {
    try { await fetch('https://www.pinnedkorea.com/api/kopis-step?n=' + (step + 1), { headers: { 'x-kopis': String(env.KOPIS_KEY).trim() } }); } catch (e) { /* next cron will continue */ }
  }
  return r;
}
// 'Sejong-daero' / 'Sejong-ro' are streets in Seoul, not Sejong City, so they must not match chungnam.
// Region from the address text first; nearest province centre only as a last resort (it put Yeosu in Gyeongnam and Suwon in Seoul).
const ADDR_REG = [['gyeonggi', /Gyeonggi|^경기/], ['gangwon', /Gangwon|^강원/], ['chungbuk', /Chungcheongbuk|Chungbuk|^충청북|^충북/], ['chungnam', /Chungcheongnam|Chungnam|Sejong(?!-?daero|-?ro\b|no\b| Univ| Center)|^충청남|^충남|^세종(?:특별|시|\s)/], ['gyeongbuk', /Gyeongsangbuk|Gyeongbuk|^경상북|^경북/], ['gyeongnam', /Gyeongsangnam|Gyeongnam|^경상남|^경남/], ['jeonbuk', /Jeollabuk|Jeonbuk|^전라북|^전북/], ['jeonnam', /Jeollanam|Jeonnam|^전라남|^전남/], ['jeju', /Jeju|^제주/], ['seoul', /Seoul|^서울/], ['busan', /Busan|^부산/], ['daegu', /Daegu|^대구/], ['incheon', /Incheon|^인천/], ['gwangju', /Gwangju|^광주/], ['daejeon', /Daejeon|^대전/], ['ulsan', /Ulsan|^울산/]];
function regOf(x) {
  const a = String(x.a || '').trim(), m = ADDR_REG.find(([, re]) => re.test(a));
  if (!m) return x.r;
  if (m[0] === 'jeonnam' && x.la > 35.05 && x.la < 35.26 && x.lo > 126.64 && x.lo < 127.02) return 'gwangju';
  return m[0];
}
// Nationwide festivals, Korean edition (KorService2). Lists many local festivals the English edition lacks.
// Needs the '한국관광공사_국문 관광정보 서비스' approval on the same data.go.kr key; until then it reports the error and changes nothing.
async function refreshLocal(env) {
  if (!env.TOUR_KEY) return { ok: false, why: 'no TOUR_KEY' };
  const d = new Date(Date.now() + 9 * 3600e3), ymd = (x) => x.toISOString().slice(0, 10).replace(/-/g, '');
  const today = ymd(d), from = ymd(new Date(d.getTime() - 70 * 864e5)), cut = ymd(new Date(d.getTime() + 120 * 864e5)), out = [];
  for (let p = 1; p <= 10; p++) {
    const r = await fetch('https://apis.data.go.kr/B551011/KorService2/searchFestival2?serviceKey=' + encodeURIComponent(tourKey(env)) + '&MobileOS=ETC&MobileApp=PinnedKorea&_type=json&numOfRows=100&pageNo=' + p + '&arrange=A&eventStartDate=' + from);
    if (!r.ok) return { ok: false, why: 'http ' + r.status + ' ' + (await r.text()).replace(/\s+/g, ' ').slice(0, 160) };
    const rj = await readJson(r); if (rj.err) return { ok: false, why: rj.err };
    const bd = rj.j.response && rj.j.response.body, it = bd && bd.items && bd.items.item;
    if (!it) break;
    for (const x of it) {
      const la = parseFloat(x.mapy), lo = parseFloat(x.mapx), s = String(x.eventstartdate || ''), e = String(x.eventenddate || '');
      if (!(la > 33) || !(lo > 124) || !s || e < today || s > cut) continue;
      const o = { id: 'kr' + x.contentid, k: 'fest', t: String(x.title || '').trim(), s, e, r: 'seoul', la: +la.toFixed(4), lo: +lo.toFixed(4), a: String(x.addr1 || '').trim(), v: String(x.addr1 || '').trim(), src: '', st: '한국관광공사', i: String(x.firstimage || '').replace('http://', 'https://') };
      o.r = regOf({ ...o, r: '' }) || Object.keys(RXY).sort((a, b) => ((RXY[a][0] - la) ** 2 + (RXY[a][1] - lo) ** 2) - ((RXY[b][0] - la) ** 2 + (RXY[b][1] - lo) ** 2))[0];
      o.src = 'https://korean.visitkorea.or.kr/search/search_list.do?keyword=' + encodeURIComponent(o.t);
      if (o.r !== 'seoul') out.push(o); // Seoul has its own source
    }
    if (p * 100 >= bd.totalCount) break;
  }
  if (!out.length) return { ok: false, why: 'empty' };
  out.sort((a, b) => (a.s + a.t).localeCompare(b.s + b.t));
  const stub = env.BOARD.get(env.BOARD.idFromName('main'));
  await stub.fetch('https://board/local-set', { method: 'POST', body: JSON.stringify({ upd: d.toISOString().slice(0, 19) + '+09:00', ev: out }) });
  return { ok: true, n: out.length };
}
// Nightly job (cron 14:00 UTC = 23:00 KST): refresh all sources, then e-mail a result report.
async function nightly(env) {
  const d = new Date(Date.now() + 9 * 3600e3), res = {};
  const run = async (k, f) => { try { res[k] = await f(); } catch (e) { res[k] = { ok: false, why: String(e && e.message || e) }; } };
  await run('관광공사 행사(TourAPI)', () => refreshEvents(env));
  await run('지방 축제(국문 TourAPI)', () => refreshLocal(env));
  await run('관광공사 외국인 방문 순위', () => refreshRank(env));
  const sl = await refreshSeoul(env).catch((e) => ({ ok: false, why: String(e && e.message || e), ev: [] }));
  res['서울시 문화행사'] = { ok: sl.ok, why: sl.why, n: sl.ev.length };
  const oy = oliveYoungDays(env);
  res['올리브영 올영데이'] = { ok: true, n: oy.length };
  const upd = d.toISOString().slice(0, 19) + '+09:00';
  try {
    const stub = env.BOARD.get(env.BOARD.idFromName('main'));
    await stub.fetch('https://board/auto-set', { method: 'POST', body: JSON.stringify({ upd, ev: sl.ev.concat(oy) }) });
  } catch (e) { res['저장'] = { ok: false, why: String(e && e.message || e) }; }
  try { await env.BOARD.get(env.BOARD.idFromName('main')).fetch('https://board/lastrun-set', { method: 'POST', body: JSON.stringify({ at: upd, res }) }); } catch (e) { /* ignore */ }
  const bad = Object.keys(res).filter((k) => !res[k].ok);
  const line = (k) => k + ': ' + (res[k].ok ? '성공' + (res[k].n != null ? ' (' + res[k].n + '건)' : '') : '실패 - ' + res[k].why);
  if (env.NOTIFY_EMAIL) {
    const origin = 'https://www.pinnedkorea.com';
    try {
      await fetch('https://formsubmit.co/ajax/' + env.NOTIFY_EMAIL, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json', origin, referer: origin + '/' },
        body: JSON.stringify({ _subject: '[PINNED KOREA] 야간 업데이트 ' + (bad.length ? '일부 실패 (' + bad.length + ')' : '전체 성공') + ' · ' + upd.slice(0, 10), _template: 'box', _captcha: 'false', 실행시각: upd.replace('T', ' ').slice(0, 16) + ' KST', ...Object.fromEntries(Object.keys(res).map((k) => [k, line(k).slice(k.length + 2)])) }),
      });
    } catch (e) { /* best-effort */ }
  }
  return res;
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (url.pathname === '/api/stt') {
      if (req.method !== 'POST') return json({ error: 'POST only' }, 405);
      const origin = req.headers.get('Origin');
      if (!origin) return json({ error: 'forbidden' }, 403);
      try { if (new URL(origin).host !== url.host) return json({ error: 'forbidden' }, 403); } catch (e) { return json({ error: 'forbidden' }, 403); }
      const lg = CODES[url.searchParams.get('lang')];
      if (!lg) return json({ error: 'bad lang' }, 400);
      const buf = await req.arrayBuffer();
      if (buf.byteLength < 800 || buf.byteLength > 2500000) return json({ error: 'bad size' }, 400);
      const u8 = new Uint8Array(buf);
      let bin = '';
      for (let i = 0; i < u8.length; i += 0x8000) bin += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
      const PR = { ko: '안녕하세요. 화장실이 어디예요? 이거 얼마예요? 네, 감사합니다!', en: 'Hello. Where is the restroom? How much is this? Yes, thank you!', ja: 'こんにちは。トイレはどこですか？これはいくらですか？はい、ありがとうございます！', zh: '你好。洗手间在哪里？这个多少钱？好的，谢谢！', tw: '你好。洗手間在哪裡？這個多少錢？好的，謝謝！', es: 'Hola. ¿Dónde está el baño? ¿Cuánto cuesta esto? Sí, ¡gracias!', vi: 'Xin chào. Nhà vệ sinh ở đâu ạ? Cái này giá bao nhiêu? Vâng, cảm ơn!',
        th: 'สวัสดีครับ ห้องน้ำอยู่ที่ไหนครับ อันนี้ราคาเท่าไหร่ครับ ครับ ขอบคุณครับ', id: 'Halo. Di mana toilet? Berapa harga ini? Ya, terima kasih!', de: 'Hallo. Wo ist die Toilette? Wie viel kostet das? Ja, danke!', fr: "Bonjour. Où sont les toilettes ? Combien ça coûte ? Oui, merci !" };
      try {
        const r = await env.AI.run('@cf/openai/whisper-large-v3-turbo', { audio: btoa(bin), task: 'transcribe', language: lg === 'tw' ? 'zh' : lg, initial_prompt: PR[lg] });
        const out = String((r && r.text) || '').trim();
        return json({ text: out });
      } catch (e) { return json({ error: 'stt failed' }, 502); }
    }
    if (url.pathname === '/api/translate') {
      if (req.method !== 'POST') return json({ error: 'POST only' }, 405);
      const origin = req.headers.get('Origin');
      if (origin) { try { if (new URL(origin).host !== url.host) return json({ error: 'forbidden' }, 403); } catch (e) { return json({ error: 'forbidden' }, 403); } }
      let b;
      try { b = await req.json(); } catch (e) { return json({ error: 'bad json' }, 400); }
      const text = String((b && b.text) || '').trim().slice(0, 400);
      const from = CODES[b && b.from], to = CODES[b && b.to];
      if (!text || !from || !to) return json({ error: 'bad request' }, 400);
      if (from === to) return json({ text });
      const sp = !!(b && b.sp);
      const hist = Array.isArray(b && b.ctx) ? b.ctx.slice(-4).map((x) => (CODES[x && x.f] ? '[' + NAMES[CODES[x.f]] + '] ' + String((x && x.t) || '').slice(0, 160) : '')).filter(Boolean) : [];
      try {
        const bad = (o) => !o || ((to === 'ko' || to === 'es' || to === 'vi' || to === 'en') && /[\u4e00-\u9fff]/.test(o)) || (from === 'ko' && to !== 'ko' && /[\uac00-\ud7a3]/.test(o));
        const ask = async (strict, f = from, g = to, src = text) => {
          try {
            const r = await env.AI.run('@cf/meta/llama-3.3-70b-instruct-fp8-fast', {
              messages: [
                { role: 'system', content: 'You are a professional live interpreter helping a traveler in Korea. Translate the user message from ' + NAMES[f] + ' to ' + NAMES[g] + '. Use natural, polite, spoken language that a native speaker would actually say. Keep names, numbers and addresses exact. Output ONLY the translation, with no quotes, notes or explanations.' + (sp && f === from ? SPEECH + (hist.length ? ' Preceding conversation (oldest first):\n' + hist.join('\n') : '') : '') + (strict ? ' The output must be written entirely in ' + NAMES[g] + ' using its own script only; never include Chinese characters or words from other languages.' : '') },
                { role: 'user', content: src },
              ],
              max_tokens: 300,
              temperature: strict ? 0 : 0.2,
            });
            return String((r && (r.response || (r.result && r.result.response))) || '').trim();
          } catch (e) { return ''; }
        };
        let out = await ask(false);
        if (bad(out)) out = await ask(true);
        if (bad(out) && from !== 'en' && to !== 'en') { const mid = await ask(false, from, 'en'); if (mid) out = await ask(true, 'en', to, mid); }
        if (bad(out)) out = '';
        if (!out) {
          const m = (c) => (c === 'tw' ? 'zh' : c);
          const r2 = await env.AI.run('@cf/meta/m2m100-1.2b', { text, source_lang: m(from), target_lang: m(to) });
          out = (r2 && r2.translated_text) || '';
        }
        if (!out) return json({ error: 'empty' }, 502);
        return json({ text: out });
      } catch (e) {
        return json({ error: 'translate failed' }, 502);
      }
    }
    if (url.pathname === '/api/stores') {
      const lat = parseFloat(url.searchParams.get('lat')), lon = parseFloat(url.searchParams.get('lon'));
      if (!(lat > 32 && lat < 39) || !(lon > 124 && lon < 132)) return json({ error: 'bad' }, 400);
      if (!env.KAKAO_KEY) return json({ ok: false, reason: 'nokey' });
      try {
        const out = [];
        for (const pg of [1, 2]) {
          const r = await fetch('https://dapi.kakao.com/v2/local/search/category.json?category_group_code=CS2&radius=1500&sort=distance&size=15&page=' + pg + '&x=' + lon.toFixed(5) + '&y=' + lat.toFixed(5), { headers: { Authorization: 'KakaoAK ' + env.KAKAO_KEY }, cf: { cacheTtl: 86400, cacheEverything: true } });
          if (!r.ok) return json({ ok: false, reason: 'upstream' }, 502);
          const j = await r.json();
          for (const d of j.documents || []) out.push({ id: d.id, n: d.place_name, x: +d.x, y: +d.y, a: d.road_address_name || d.address_name || '', p: d.phone || '', e: romanize(d.place_name) });
          if (!j.meta || j.meta.is_end) break;
        }
        return new Response(JSON.stringify({ ok: true, items: out }), { headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=86400' } });
      } catch (err) { return json({ ok: false, reason: 'fail' }, 502); }
    }
    if (url.pathname === '/api/geocode') {
      const q = (url.searchParams.get('q') || '').trim().slice(0, 120);
      if (q.length < 2) return json({ error: 'bad' }, 400);
      if (!env.KAKAO_KEY) return json({ ok: false, reason: 'nokey' });
      try {
        const H = { headers: { Authorization: 'KakaoAK ' + env.KAKAO_KEY }, cf: { cacheTtl: 86400, cacheEverything: true } };
        let r = await fetch('https://dapi.kakao.com/v2/local/search/address.json?size=1&query=' + encodeURIComponent(q), H);
        if (!r.ok) return json({ ok: false, reason: 'upstream' }, 502);
        let d = ((await r.json()).documents || [])[0], name = '';
        if (d) name = (d.road_address && d.road_address.address_name) || d.address_name || q;
        if (!d) {
          r = await fetch('https://dapi.kakao.com/v2/local/search/keyword.json?size=1&query=' + encodeURIComponent(q), H);
          if (r.ok) { d = ((await r.json()).documents || [])[0]; if (d) name = d.place_name + ' · ' + (d.road_address_name || d.address_name || ''); }
        }
        if (!d) return json({ ok: true, none: true });
        return json({ ok: true, lat: +d.y, lon: +d.x, name });
      } catch (err) { return json({ ok: false, reason: 'fail' }, 502); }
    }
    if (url.pathname === '/api/near') {
      const lat = parseFloat(url.searchParams.get('lat')), lon = parseFloat(url.searchParams.get('lon')), k = url.searchParams.get('k') || '', lg = url.searchParams.get('l') || 'ko';
      const Q = { cs: ['c', 'CS2'], subway: ['c', 'SW8'], cafe: ['c', 'CE7'], wc: ['k', '화장실'], taxi: ['k', '택시승강장'], bus: ['k', '버스정류장'] }[k];
      if (!Q || !(lat > 32 && lat < 39) || !(lon > 124 && lon < 132)) return json({ error: 'bad' }, 400);
      if (!env.KAKAO_KEY) return json({ ok: false, reason: 'nokey' });
      try {
        const base = Q[0] === 'c' ? 'https://dapi.kakao.com/v2/local/search/category.json?category_group_code=' + Q[1] : 'https://dapi.kakao.com/v2/local/search/keyword.json?query=' + encodeURIComponent(Q[1]);
        const r = await fetch(base + '&radius=' + (k === 'subway' || k === 'taxi' ? 3000 : 1500) + '&sort=distance&size=15&x=' + lon.toFixed(4) + '&y=' + lat.toFixed(4), { headers: { Authorization: 'KakaoAK ' + env.KAKAO_KEY }, cf: { cacheTtl: 3600, cacheEverything: true } });
        if (!r.ok) return json({ ok: false, reason: 'upstream' }, 502);
        const j = await r.json();
        const items = (j.documents || []).filter((d) => k !== 'wc' || /화장실/.test(d.place_name + ' ' + d.category_name)).slice(0, k === 'wc' ? 10 : 8).map((d) => ({ id: d.id, n: d.place_name, x: +d.x, y: +d.y, a: d.road_address_name || d.address_name || '', m: +d.distance || 0, p: d.phone || '', u: String(d.place_url || '').replace(/^http:/, 'https:') }));
        await localize(env, ctx, items, lg);
        return new Response(JSON.stringify({ ok: true, items }), { headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=600' } });
      } catch (err) { return json({ ok: false, reason: 'fail' }, 502); }
    }
    if (url.pathname === '/api/weather') {
      const f = (k) => parseFloat(url.searchParams.get(k));
      const lat = f('lat'), lon = f('lon'), s = url.searchParams.get('s') || '', e = url.searchParams.get('e') || '';
      if (!(lat > 32 && lat < 39) || !(lon > 124 && lon < 132) || !/^\d{4}-\d\d-\d\d$/.test(s) || !/^\d{4}-\d\d-\d\d$/.test(e)) return json({ error: 'bad' }, 400);
      try {
        const r = await fetch('https://api.met.no/weatherapi/locationforecast/2.0/compact?lat=' + lat.toFixed(2) + '&lon=' + lon.toFixed(2), { headers: { 'user-agent': 'PinnedKorea/1.0 (+https://pinnedkorea.autoboxtv.workers.dev)' }, cf: { cacheTtl: 3600, cacheEverything: true } });
        if (!r.ok) return json({ error: 'upstream' }, 502);
        const j = await r.json();
        const ts = (j.properties && j.properties.timeseries) || [];
        const day = {};
        for (const t of ts) {
          const d = new Date(new Date(t.time).getTime() + 9 * 3600e3), key = d.toISOString().slice(0, 10);
          if (key < s || key > e) continue;
          const o = (day[key] = day[key] || { mx: -99, mn: 99, p: 0, sn: 0 });
          const T = t.data.instant.details.air_temperature;
          if (T > o.mx) o.mx = T; if (T < o.mn) o.mn = T;
          const n6 = t.data.next_6_hours;
          if (n6 && new Date(t.time).getUTCHours() % 6 === 0) {
            o.p += (n6.details && n6.details.precipitation_amount) || 0;
            if (/snow|sleet/.test(n6.summary.symbol_code || '')) o.sn += 1;
          }
        }
        const keys = Object.keys(day).sort();
        if (!keys.length) return json({ error: 'range' }, 502);
        return new Response(JSON.stringify({ time: keys, temperature_2m_max: keys.map((k) => day[k].mx), temperature_2m_min: keys.map((k) => day[k].mn), precipitation_sum: keys.map((k) => day[k].p), snowfall_sum: keys.map((k) => (day[k].sn ? 1 : 0)), src: 'MET Norway' }), { headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=1800' } });
      } catch (err) { return json({ error: 'fail' }, 502); }
    }
    // Korean address for the "show to taxi driver" screen. KTO Korean service keyword search, matched by distance to the pin. Best effort: returns {a:''} on any failure.
    if (url.pathname === '/api/kraddr') {
      const q = (url.searchParams.get('q') || '').trim().slice(0, 60), la = +url.searchParams.get('la'), lo = +url.searchParams.get('lo');
      const hdr = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'public, max-age=86400' };
      if (!q || !isFinite(la) || !isFinite(lo) || !env.TOUR_KEY) return new Response('{"a":""}', { headers: hdr });
      const ck = new Request('https://pk-cache.internal/kraddr?q=' + encodeURIComponent(q) + '&la=' + la.toFixed(3) + '&lo=' + lo.toFixed(3));
      try { const hit = await caches.default.match(ck); if (hit) return hit; } catch (e) {}
      let a = '', ok = false;
      try {
        const r = await fetch('https://apis.data.go.kr/B551011/KorService2/searchKeyword2?serviceKey=' + encodeURIComponent(tourKey(env)) + '&MobileOS=ETC&MobileApp=PinnedKorea&_type=json&numOfRows=10&pageNo=1&arrange=A&keyword=' + encodeURIComponent(q));
        const j = await r.json();
        let it = j && j.response && j.response.body && j.response.body.items && j.response.body.items.item;
        if (it && !Array.isArray(it)) it = [it];
        ok = !!it;
        let bd = 0.3;
        for (const x of (it || [])) {
          const y = +x.mapy, z = +x.mapx; if (!isFinite(y) || !isFinite(z) || !x.addr1) continue;
          const dy = (y - la) * 111, dx = (z - lo) * 111 * Math.cos(la * Math.PI / 180), d = Math.sqrt(dx * dx + dy * dy);
          if (d < bd) { bd = d; a = String(x.addr1).trim() + (x.addr2 ? ' ' + String(x.addr2).trim() : ''); }
        }
      } catch (e) { ok = false; }
      const res = new Response(JSON.stringify({ a }), { headers: Object.assign({}, hdr, { 'cache-control': 'public, max-age=' + (a ? 2592000 : (ok ? 86400 : 600)) }) });
      try { ctx.waitUntil(caches.default.put(ck, res.clone())); } catch (e) {}
      return res;
    }
    if (url.pathname === '/api/pin' && req.method === 'POST') {
      return env.BOARD.get(env.BOARD.idFromName('main')).fetch('https://board/pin', { method: 'POST', body: await req.text() });
    }
    if (url.pathname === '/api/rate' && req.method === 'POST') {
      return env.BOARD.get(env.BOARD.idFromName('main')).fetch('https://board/rate', { method: 'POST', body: await req.text() });
    }
    if (url.pathname === '/api/geo') {
      return new Response(JSON.stringify({ c: (req.cf && req.cf.country) || '' }), { headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
    }
    if (url.pathname === '/api/pintop') {
      return env.BOARD.get(env.BOARD.idFromName('main')).fetch('https://board/pintop');
    }
    if (url.pathname === '/api/rank') {
      const stub = env.BOARD.get(env.BOARD.idFromName('main'));
      const r = await stub.fetch('https://board/rank');
      if (r.ok) return r;
      return env.ASSETS.fetch(new Request(url.origin + '/rank.json'));
    }
    if (url.pathname === '/api/kopis-step') {
      if (!env.KOPIS_KEY || req.headers.get('x-kopis') !== String(env.KOPIS_KEY).trim()) return new Response('no', { status: 403 });
      ctx.waitUntil(kopisJob(env, Math.min(80, +url.searchParams.get('n') || 1)));
      return new Response('ok');
    }
    if (url.pathname === '/api/last-run') return env.BOARD.get(env.BOARD.idFromName('main')).fetch('https://board/lastrun');
    if (url.pathname === '/api/events') {
      const stub = env.BOARD.get(env.BOARD.idFromName('main'));
      let base = null;
      const r = await stub.fetch('https://board/events');
      if (r.ok) base = await r.json().catch(() => null);
      if (!base) base = await (await env.ASSETS.fetch(new Request(url.origin + '/events.json'))).json();
      const ra = await stub.fetch('https://board/auto');
      if (ra.ok) {
        const a = await ra.json().catch(() => null);
        if (a && a.ev) base = { upd: String(a.upd) > String(base.upd || '') ? a.upd : base.upd, ev: (base.ev || []).concat(a.ev) };
      }
      const rk = await stub.fetch('https://board/kp');
      if (rk.ok) {
        const k = await rk.json().catch(() => null);
        if (k && k.ev) base = { upd: String(k.upd) > String(base.upd || '') ? k.upd : base.upd, ev: (base.ev || []).concat(k.ev) };
      }
      const rl = await stub.fetch('https://board/local');
      if (rl.ok) {
        const l = await rl.json().catch(() => null), have = base.ev || [];
        if (l && l.ev) base = { upd: base.upd, ev: have.concat(l.ev.filter((x) => !have.some((h) => (h.k || 'fest') === 'fest' && h.s <= x.e && x.s <= h.e && Math.hypot((h.la - x.la) * 111, (h.lo - x.lo) * 89) < 1.5))) };
      }
      (base.ev || []).forEach((x) => { if (!String(x.id).startsWith('sl')) x.r = regOf(x) || x.r; });
      base = { upd: base.upd, ev: (base.ev || []).filter((x) => !EV_HIDE.some((h) => String(x.src || '').includes(h)) && (evDays(x) <= 30 || ((x.k || 'fest') === 'fest' && evDays(x) <= 70))) };
      return new Response(JSON.stringify(base), { headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'public, max-age=300' } });
    }
    if (url.pathname === '/api/events-refresh' && req.method === 'POST' && env.REFRESH_TOKEN && req.headers.get('x-token') === env.REFRESH_TOKEN) {
      return json({ nightly: await nightly(env) });
    }
    if (url.pathname === '/api/together') {
      const stub = env.BOARD.get(env.BOARD.idFromName('main'));
      if (req.method === 'GET') {
        if (!env.REFRESH_TOKEN || req.headers.get('x-token') !== env.REFRESH_TOKEN) return json({ error: 'forbidden' }, 403);
        const r = await stub.fetch('https://board/together-list');
        return new Response(r.body, { status: r.status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
      }
      if (req.method !== 'POST') return json({ error: 'method' }, 405);
      const origin = req.headers.get('Origin');
      if (!origin) return json({ error: 'forbidden' }, 403);
      try { if (new URL(origin).host !== url.host) return json({ error: 'forbidden' }, 403); } catch (e) { return json({ error: 'forbidden' }, 403); }
      const raw = await req.text();
      if (raw.length > 12000) return json({ error: 'big' }, 413);
      let x = {}; try { x = JSON.parse(raw); } catch (e) {}
      if (x.hp) return json({ ok: true });
      const b = {
        name: clip(x.name, 40), email: clip(x.email, 120), msg: clip(x.msg, 80), country: clip(x.country, 60),
        replyLang: TG_LANGS.includes(x.replyLang) ? x.replyLang : 'en', siteLang: TG_LANGS.includes(x.siteLang) ? x.siteLang : 'en',
        type: TG_TYPE[x.type] ? x.type : 'solo', place: clip(x.place, 80), when: clip(x.when, 40), note: clip(x.note, 600),
        consentV: clip(x.consentV, 30), consent: clip(x.consent, 3000),
      };
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(b.email) || b.place.length < 2 || b.consent.length < 80) return json({ error: 'invalid' }, 400);
      const ip = req.headers.get('CF-Connecting-IP') || 'local';
      const r = await stub.fetch('https://board/together', { method: 'POST', headers: { 'x-voter': await sha('pk|' + ip), 'content-type': 'application/json' }, body: JSON.stringify(b) });
      if (r.ok && env.NOTIFY_EMAIL) ctx.waitUntil(notifyTogether(env, url.origin, b));
      return new Response(r.body, { status: r.status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
    }
    if (url.pathname.startsWith('/api/board')) {
      const origin = req.headers.get('Origin');
      if (req.method !== 'GET') {
        if (!origin) return json({ error: 'forbidden' }, 403);
        try { if (new URL(origin).host !== url.host) return json({ error: 'forbidden' }, 403); } catch (e) { return json({ error: 'forbidden' }, 403); }
      }
      const ip = req.headers.get('CF-Connecting-IP') || 'local';
      const voter = await sha('pk|' + ip);
      const stub = env.BOARD.get(env.BOARD.idFromName('main'));
      const sub = url.pathname.replace('/api/board', '') || '/list';
      const raw = req.method === 'GET' ? undefined : await req.text();
      const r = await stub.fetch('https://board' + sub + url.search, { method: req.method === 'GET' ? 'GET' : 'POST', headers: { 'x-voter': voter, 'content-type': 'application/json' }, body: raw });
      if (r.ok && (sub === '/post' || sub === '/reply') && env.NOTIFY_EMAIL) {
        let b = {}; try { b = JSON.parse(raw); } catch (e) {}
        ctx.waitUntil(notify(env, url.origin, sub === '/post' ? 'post' : 'reply', b));
      }
      return new Response(r.body, { status: r.status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
    }
    return env.ASSETS.fetch(req);
  },
  async scheduled(event, env, ctx) { ctx.waitUntil(event.cron === '0 14 * * *' ? nightly(env) : kopisJob(env)); },
};
