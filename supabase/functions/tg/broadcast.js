const excluded = '(archived,deleted,rejected)';
const pageSize = 200;
const stop = 'ponghub_broadcast_stop';

export async function broadcastOwner(db, readSecret, authenticatedId) {
  if (!authenticatedId) return null;
  const raw = await readSecret('tg_broadcast_owner');
  if (!raw) return null;
  let pin;
  try { pin = JSON.parse(raw); } catch { return null; }
  if (pin?.user_id !== authenticatedId || !/^[1-9][0-9]*$/.test(pin.telegram_id ?? '')) return null;
  const { data: profile, error } = await db.from('profiles').select('telegram_id')
    .eq('id', authenticatedId).eq('is_founder', true).not('status', 'in', excluded).maybeSingle();
  if (error) throw error;
  return String(profile?.telegram_id) === pin.telegram_id ? pin : null;
}

async function recipients(db) {
  const ids = [];
  let after;
  for (;;) {
    let query = db.from('profiles').select('id,telegram_id').not('telegram_id', 'is', null)
      .not('status', 'in', excluded).or('is_test.is.null,is_test.eq.false').order('id').limit(pageSize);
    if (after) query = query.gt('id', after);
    const { data, error } = await query;
    if (error) throw error;
    ids.push(...data.map(row => row.telegram_id));
    if (data.length < pageSize) return ids;
    after = data.at(-1).id;
  }
}

async function allowedRecipients(db, ids) {
  if (!ids.length) return ids;
  const { data, error } = await db.from('telegram_broadcast_opt_outs').select('telegram_id').in('telegram_id', ids);
  if (error) throw error;
  const blocked = new Set(data.map(row => String(row.telegram_id)));
  return ids.filter(id => !blocked.has(String(id)));
}

function parseTournamentQr(attachment) {
  const { png, url } = attachment;
  if (typeof png !== 'string' || png.length > 360_000 || typeof url !== 'string' || url.length > 500) return null;
  let bytes, link;
  try {
    bytes = Uint8Array.from(atob(png), char => char.charCodeAt(0));
    link = new URL(url);
  } catch { return null; }
  const routeMatch = /^#\/tournament\/[0-9a-f-]{36}\?club=[0-9a-f-]{36}(?:&code=[a-z0-9%-]+)?$/i;
  if (!['https://ponghub-club.vercel.app', 'https://ponghub-bay.vercel.app'].includes(link.origin) ||
      link.username || link.password || link.pathname !== '/' || link.search || !routeMatch.test(link.hash)) return null;
  const signature = [137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82];
  if (bytes.length < 45 || signature.some((byte, i) => bytes[i] !== byte)) return null;
  const header = new DataView(bytes.buffer);
  const width = header.getUint32(16);
  if (width !== header.getUint32(20) || width < 256 || width > 1600) return null;
  return { image: new Blob([bytes], { type: 'image/png' }), url: link.href };
}

async function deliver(tg, id, text, withOptOut, qr) {
  const keyboard = [];
  if (qr) keyboard.push([{ text: 'Открыть турнир', url: qr.url }]);
  if (withOptOut) keyboard.push([{ text: 'Отключить рассылку', callback_data: stop }]);
  const markup = keyboard.length ? { inline_keyboard: keyboard } : null;
  let method = 'sendMessage';
  let payload = { chat_id: id, text, ...(markup ? { reply_markup: markup } : {}) };
  if (qr) {
    method = 'sendPhoto';
    payload = new FormData();
    payload.set('chat_id', String(id));
    payload.set('caption', text);
    payload.set('photo', qr.image, 'ponghub-qr.png');
    payload.set('reply_markup', JSON.stringify(markup));
  }
  try {
    let result;
    for (let attempt = 0; attempt < 2; attempt++) {
      result = await tg(method, payload, AbortSignal.timeout(qr ? 8500 : 4500));
      if (result?.ok) return 'sent';
      const delay = result?.parameters?.retry_after;
      if (result?.error_code !== 429 || !Number.isInteger(delay) || delay < 1 || delay > 3 || attempt > 0) break;
      await new Promise(resolve => setTimeout(resolve, delay * 1000));
    }
    return result?.error_code === 403 ? 'unavailable' : 'failed';
  } catch {
    // Telegram may already have accepted a request when its response was lost.
    return 'unknown';
  }
}

export async function stopBroadcasts(db, tg, callback) {
  if (callback?.data !== stop) return false;
  const chat = callback?.message?.chat;
  if (chat?.type !== 'private' || !callback?.from?.id || chat.id !== callback.from.id) return true;
  const { error } = await db.from('telegram_broadcast_opt_outs').upsert({ telegram_id: chat.id }, { ignoreDuplicates: true });
  await tg('answerCallbackQuery', {
    callback_query_id: callback.id,
    text: error ? 'Не удалось отключить рассылку. Повторите ещё раз.' : 'Рассылка PongHub отключена. Вход через Telegram доступен.',
    show_alert: true,
  });
  return true;
}

export async function broadcast(db, tg, owner, body) {
  if (body.action === 'broadcast-access') return { available: true };
  if (body.action === 'broadcast-preview') {
    const ids = await recipients(db);
    let count = 0;
    for (let i = 0; i < ids.length; i += pageSize) count += (await allowedRecipients(db, ids.slice(i, i + pageSize))).length;
    return { count };
  }
  const qr = body.qr && typeof body.qr === 'object' ? parseTournamentQr(body.qr) : null;
  if (body.qr != null && !qr) return { error: 'QR-код турнира не распознан. Выберите турнир ещё раз.', status: 400 };
  const limit = qr ? 1024 : 3000;
  const text = typeof body.text === 'string' ? body.text.trim() : '';
  if (!text || text.length > limit) return { error: `Введите сообщение до ${limit} символов.`, status: 400 };
  if (body.action === 'broadcast-test') return { delivery: await deliver(tg, owner.telegram_id, text, false, qr) };

  const id = body.id;
  if (typeof id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) {
    return { error: 'Неверный номер рассылки.', status: 400 };
  }
  const ids = await recipients(db);
  const { error: claimError } = await db.from('telegram_broadcasts').insert({ id });
  if (claimError?.code === '23505') {
    const { data, error } = await db.from('telegram_broadcasts').select('result').eq('id', id).single();
    if (error) throw error;
    return data.result || { processing: true };
  }
  if (claimError) throw claimError;

  const counts = { sent: 0, unavailable: 0, failed: 0, unknown: 0, skipped: 0 };
  for (let i = 0; i < ids.length; i += 5) {
    const group = ids.slice(i, i + 5);
    let allowed;
    try { allowed = await allowedRecipients(db, group); } catch {
      counts.failed += group.length;
      continue;
    }
    counts.skipped += group.length - allowed.length;
    const start = Date.now();
    const results = await Promise.all(allowed.map(recipient => deliver(tg, recipient, text, true, qr)));
    for (const result of results) counts[result]++;
    if (i + 5 < ids.length) await new Promise(resolve => setTimeout(resolve, Math.max(0, 300 - (Date.now() - start))));
  }
  const { error } = await db.from('telegram_broadcasts').update({ result: counts }).eq('id', id);
  if (error) throw error;
  return counts;
}
