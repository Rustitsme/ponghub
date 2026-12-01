import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { stripTypeScriptTypes } from 'node:module';

const ownerId = 'original-owner';
const profiles = [
  { id: ownerId, telegram_id: 101, is_founder: true, status: 'approved', is_test: false },
  { id: 'other-founder', telegram_id: 102, is_founder: true, status: 'approved' },
  { id: 'club-admin', telegram_id: 103, is_founder: false, status: 'approved' },
  { id: 'test-player', telegram_id: 104, status: 'approved', is_test: true },
  { id: 'archived', telegram_id: 105, status: 'archived' },
];
const campaigns = new Map();
const sent = [];
const optedOut = new Set([102]);
const db = {
  auth: { getUser: async jwt => ({ data: { user: profiles.some(p => p.id === jwt) ? { id: jwt } : null } }) },
  from(table) {
    const filters = [];
    let pending;
    const run = () => {
      if (pending) return pending();
      const rows = {
        profiles,
        app_secrets: [{ key: 'tg_broadcast_owner', value: JSON.stringify({ user_id: ownerId, telegram_id: '101' }) }],
        telegram_broadcast_opt_outs: Array.from(optedOut, telegram_id => ({ telegram_id })),
        telegram_broadcasts: Array.from(campaigns, ([id, result]) => ({ id, result })),
      }[table];
      return { data: rows.filter(row => filters.every(filter => filter(row))), error: null };
    };
    return {
      select() { return this; },
      order() { return this; },
      limit() { return this; },
      or() { filters.push(row => !row.is_test); return this; },
      eq(key, value) { filters.push(row => row[key] === value); return this; },
      in(key, values) { filters.push(row => values.includes(row[key])); return this; },
      not(key, operator, value) {
        filters.push(row => operator === 'is' ? row[key] != null : !value.slice(1, -1).split(',').includes(row[key]));
        return this;
      },
      maybeSingle() { const { data, error } = run(); return Promise.resolve({ data: data[0] ?? null, error }); },
      single() { return this.maybeSingle(); },
      insert({ id }) {
        pending = () => {
          if (campaigns.has(id)) return { error: { code: '23505' } };
          campaigns.set(id, null);
          return { error: null };
        };
        return this;
      },
      update({ result }) {
        pending = () => {
          for (const id of campaigns.keys()) if (filters.every(filter => filter({ id }))) campaigns.set(id, result);
          return { error: null };
        };
        return this;
      },
      then(onFulfilled, onRejected) { return Promise.resolve().then(run).then(onFulfilled, onRejected); },
    };
  },
};

let handle;
const originalFetch = globalThis.fetch;
globalThis.fetch = async (url, options) => {
  if (String(url).endsWith('/sendPhoto')) {
    assert.ok(options.body instanceof FormData);
    assert.equal(options.headers, undefined);
    const photo = options.body.get('photo');
    assert.equal(photo.type, 'image/png');
    assert.equal(photo.name, 'ponghub-qr.png');
    sent.push({
      chat_id: Number(options.body.get('chat_id')),
      caption: options.body.get('caption'),
      reply_markup: JSON.parse(options.body.get('reply_markup')),
    });
  } else {
    assert.match(String(url), /\/sendMessage$/);
    sent.push(JSON.parse(options.body));
  }
  return Response.json({ ok: true });
};
globalThis.__telegramBroadcastTest = {
  db,
  Deno: { env: { get: key => key === 'TELEGRAM_BOT_TOKEN' ? 'mock-token' : 'mock' }, serve: fn => { handle = fn; } },
};
const entry = new URL('../supabase/functions/tg/index.ts', import.meta.url);
const code = (await readFile(entry, 'utf8'))
  .replace(/import \{ createClient \} from 'npm:[^']+';/, 'const {Deno, db} = globalThis.__telegramBroadcastTest; const createClient = () => db;')
  .replace("'./broadcast.js'", JSON.stringify(new URL('./broadcast.js', entry).href));
await import('data:text/javascript;base64,' + Buffer.from(stripTypeScriptTypes(code)).toString('base64'));

const invoke = (action, jwt, payload = {}) => handle(new Request('https://example.test/tg', {
  method: 'POST',
  headers: jwt ? { authorization: `Bearer ${jwt}` } : {},
  body: JSON.stringify({ action, ...payload }),
}));

test('only the pinned founder can access preview, test or send', async () => {
  for (const action of ['broadcast-access', 'broadcast-preview', 'broadcast-test', 'broadcast-send']) {
    assert.equal((await invoke(action)).status, 401);
    assert.equal((await invoke(action, 'forged-session')).status, 401);
    assert.equal((await invoke(action, 'club-admin')).status, 403);
    assert.equal((await invoke(action, 'other-founder')).status, 403);
  }
  assert.equal(sent.length, 0);
  assert.deepEqual(await (await invoke('broadcast-access', ownerId)).json(), { available: true });
  assert.deepEqual(await (await invoke('broadcast-preview', ownerId)).json(), { count: 2 });
  profiles[0].telegram_id = 999;
  assert.equal((await invoke('broadcast-access', ownerId)).status, 403);
  profiles[0].telegram_id = 101;
});

test('test targets only the owner and repeating a campaign sends once', async () => {
  assert.deepEqual(await (await invoke('broadcast-test', ownerId, { text: 'Пробное' })).json(), { delivery: 'sent' });
  assert.equal(String(sent[0].chat_id), '101');
  assert.equal(sent[0].reply_markup, undefined);
  const payload = { id: crypto.randomUUID(), text: 'Анонс' };
  const expected = { sent: 2, unavailable: 0, failed: 0, unknown: 0, skipped: 1 };
  const responses = await Promise.all([invoke('broadcast-send', ownerId, payload), invoke('broadcast-send', ownerId, payload)]);
  const results = await Promise.all(responses.map(res => res.json()));
  assert.ok(results.some(result => JSON.stringify(result) === JSON.stringify(expected)));
  assert.deepEqual(await (await invoke('broadcast-send', ownerId, payload)).json(), expected);
  assert.deepEqual(sent.slice(1).map(item => item.chat_id), [101, 103]);
  assert.ok(sent.slice(1).every(item => item.reply_markup.inline_keyboard[0][0].callback_data === 'ponghub_broadcast_stop'));
});

test('the QR arrives as one photo message with a caption and tournament button', async () => {
  const url = 'https://ponghub-club.vercel.app/#/tournament/b0eefa40-131f-47b6-a52b-0082f41e42c8?club=ac475593-045a-423b-abf0-04e580056cd1&code=PQ9852';
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAQAAAAEACAAAAAB5Gfe6AAAB+klEQVR4nO3QQREAAAiAMPuX1hh7yBJwzD43OkBrgA7QGqADtAboAK0BOkBrgA7QGqADtAboAK0BOkBrgA7QGqADtAboAK0BOkBrgA7QGqADtAboAK0BOkBrgA7QGqADtAboAK0BOkBrgA7QGqADtAboAK0BOkBrgA7QGqADtAboAK0BOkBrgA7QGqADtAboAK0BOkBrgA7QGqADtAboAK0BOkBrgA7QGqADtAboAK0BOkBrgA7QGqADtAboAK0BOkBrgA7QGqADtAboAK0BOkBrgA7QGqADtAboAK0BOkBrgA7QGqADtAboAK0BOkBrgA7QGqADtAboAK0BOkBrgA7QGqADtAboAK0BOkBrgA7QGqADtAboAK0BOkBrgA7QGqADtAboAK0BOkBrgA7QGqADtAboAK0BOkBrgA7QGqADtAboAK0BOkBrgA7QGqADtAboAK0BOkBrgA7QGqADtAboAK0BOkBrgA7QGqADtAboAK0BOkBrgA7QGqADtAboAK0BOkBrgA7QGqADtAboAK0BOkBrgA7QGqADtAboAK0BOkBrgA7QGqADtAboAK0BOkBrgA7QGqADtAboAK0BOkBrgA7QGqADtAboAK0BOkBrgA7QGqADtAboAK0BOkBrgA7QGqADtAboAK0BOkBrgA7QGqADtAboAO0Aag8O8sVuJwcAAAAASUVORK5CYII=';
  const qr = { url, png };
  const position = sent.length;
  assert.equal((await invoke('broadcast-test', 'other-founder', { text: 'Турнир', qr })).status, 403);
  assert.equal((await invoke('broadcast-test', ownerId, { text: 'Турнир', qr: { ...qr, url: 'https://example.test' } })).status, 400);
  assert.equal((await invoke('broadcast-test', ownerId, { text: 'Турнир', qr: { ...qr, png: 'AA==' } })).status, 400);
  assert.equal((await invoke('broadcast-test', ownerId, { text: 'x'.repeat(1025), qr })).status, 400);
  assert.equal(sent.length, position);
  assert.deepEqual(await (await invoke('broadcast-test', ownerId, { text: 'Пробный анонс', qr })).json(), { delivery: 'sent' });
  assert.deepEqual(sent.at(-1), {
    chat_id: 101, caption: 'Пробный анонс',
    reply_markup: { inline_keyboard: [[{ text: 'Открыть турнир', url }]] },
  });
  const result = await invoke('broadcast-send', ownerId, { id: crypto.randomUUID(), text: 'Запись открыта', qr });
  assert.equal((await result.json()).sent, 2);
  assert.deepEqual(sent.slice(-2).map(item => item.chat_id), [101, 103]);
  for (const item of sent.slice(-2)) {
    assert.equal(item.caption, 'Запись открыта');
    assert.deepEqual(item.reply_markup.inline_keyboard, [
      [{ text: 'Открыть турнир', url }],
      [{ text: 'Отключить рассылку', callback_data: 'ponghub_broadcast_stop' }],
    ]);
  }
});

test.after(() => {
  globalThis.fetch = originalFetch;
  delete globalThis.__telegramBroadcastTest;
});
