/**
 * Guided check with real phones, before a release: what the tests cannot see.
 * Needs two numbers: one to link (one you can lose) and another to write from.
 *
 *   npm run build && npm run test:phone
 */
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const MIN = 60_000;

export async function phoneCheck({ LineManager, renderQr, textOf }, { options, ask, say, scheduleInMs = 2 * MIN, timeout = 3 * MIN }) {
  const results = [];
  let manager, line;

  const connect = async () => {
    manager = new LineManager(options);
    manager.on('qr', (_l, qr) => say(`\nEscaneá con el teléfono del BOT (WhatsApp > Dispositivos vinculados):\n${renderQr(qr)}`));
    manager.on('warn', (_l, w) => say(`  aviso: ${w.code} ${w.error ?? w.reason ?? ''}`));
    line = manager.add('phone-check');
    line.on('passkey', async ({ snippet }) => {
      say(`\nLa cuenta del bot tiene passkey. En una computadora que la pueda usar, abrí https://web.whatsapp.com,\nabrí la consola (F12), pegá esto, usá la passkey y copiá el texto que aparece:\n\n${snippet}\n`);
      for (;;) try { await line.answerPasskey(await ask('Pegalo acá: ')); break; } catch (err) { say(`   ${err.message}`); }
      results.push(['OK', 'WhatsApp aceptó la passkey', '']);
    });
    line.on('passkeyCode', async ({ code }) => { if (await seen(`¿El teléfono del bot muestra ${code}?`)) await line.confirmPasskey(); });
    await manager.startAll();
    await line.waitForState('open', { timeout: 5 * MIN });
  };
  const step = async (name, fn) => {
    say(`\n== ${name}`);
    try {
      const outcome = await fn();
      results.push([outcome === 'skip' ? '-' : outcome === false ? 'MAL' : 'OK', name, outcome === false ? 'no se vio en el teléfono' : '']);
    } catch (err) {
      results.push(['MAL', name, `${err.code ?? err.name}: ${err.message}`]);
    }
    const [mark, , why] = results.at(-1);
    say(`   ${mark} ${why}`);
  };
  const seen = async (question) => /^s/i.test(await ask(`${question} (s/n) `));
  /** Starts listening before `action`, so a fast answer is not missed. */
  const waitFor = (event, matches, instruction, action, ms = timeout) => new Promise((resolve, reject) => {
    const done = (fn, value) => { clearTimeout(timer); line.off(event, listener); fn(value); };
    const listener = (x) => { if (matches(x)) done(resolve, x); };
    const timer = setTimeout(() => done(reject, new Error(`no llegó "${event}" a tiempo`)), ms);
    line.on(event, listener);
    Promise.resolve(action?.()).then(() => say(`   -> ${instruction}`), (err) => done(reject, err));
  });

  await connect();
  say(`\nConectado como ${line.me?.id}. "Tu teléfono" es el OTRO, no el del bot.`);
  const first = await waitFor('message', (m) => !!textOf(m) && !m.key.remoteJid.endsWith('@g.us'), 'Desde tu teléfono, mandale "hola" al bot en privado');
  const chat = first.key.remoteJid;
  const person = [chat, first.key.remoteJidAlt].find((j) => j?.endsWith('@s.whatsapp.net')) ?? chat;
  let sent, group, poll, scheduled, queued;

  await step('Responder y reaccionar', async () => {
    await line.react(first, '👍');
    sent = await line.reply(first, 'Hola, soy el bot');
    return seen('¿Ves el 👍 y la respuesta citada?');
  });
  await step('Fijar, editar y borrar', async () => {
    await line.pin(sent, { days: 1 });
    await line.edit(sent, 'Hola, soy el bot (editado)');
    if (!await seen('¿Quedó fijado y dice "(editado)"?')) return false;
    await line.unpin(sent);
    await line.delete(sent);
    return seen('¿Se borró?');
  });
  await step('Fotos, de ida y de vuelta', async () => {
    const msg = await waitFor('message', (m) => !!m.message?.imageMessage, 'Mandale una foto al bot');
    const image = await line.downloadMedia(msg);
    await line.send(chat, { image, caption: `La misma foto, ${image.length} bytes` });
    return seen('¿Te devolvió la foto y se ve bien?');
  });
  await step('Votar una encuesta tuya', async () => {
    const msg = await waitFor('message', (m) => !!line.poll(m), 'Mandale una encuesta al bot');
    const [option] = line.poll(msg).options;
    await line.vote(msg, option.name);
    return seen(`¿Aparece el voto del bot en "${option.name}"?`);
  });
  await step('Recibir una reacción', () => waitFor('reaction', (r) => !!r.emoji, 'Reaccioná a este mensaje', () => line.send(chat, 'Reaccioná a esto')));
  await step('Recibir una edición', () => waitFor('messageEdited', (e) => !!e.text, 'Mandá un mensaje cualquiera y editalo'));
  await step('Recibir un borrado', () => waitFor('messageDeleted', () => true, 'Borralo para todos'));
  await step('Encuesta en privado', () => waitFor('pollVote', (v) => v.options.length > 0, 'Votá', () => line.sendPoll(chat, '¿Pizza o sushi?', ['Pizza', 'Sushi'])));
  await step('Evento', () => waitFor('eventAnswer', () => true, 'Respondé si vas', () => line.sendEvent(chat, { name: 'Prueba', start: new Date(Date.now() + 1440 * MIN), location: 'Casa', remindMinutes: 60 })));

  await step('Crear un grupo', async () => {
    group = await line.createGroup('Prueba wacable', [person]);
    if (group.notAdded.length) throw new Error(`WhatsApp no te agregó (${group.notAdded[0].code}): revisá tu privacidad de grupos`);
    await line.send(group.id, { text: 'Hola a todos', mentionAll: true });
    return seen('¿Estás en el grupo y te llegó el mensaje?');
  });
  await step('Grupo: varios mensajes seguidos, y uno tuyo', async () => {
    if (!group) return 'skip';
    for (let i = 1; i <= 5; i++) await line.send(group.id, `${i} de 5`, { wait: true });
    if (!await seen('¿Llegaron los 5 al grupo, y ninguno dice "Esperando el mensaje"?')) return false;
    await waitFor('message', (m) => m.key.remoteJid === group.id && !!textOf(m), 'Escribí algo en el grupo');
  });
  await step('Mensajes temporales', async () => {
    await waitFor('messages', (up) => up.messages.some((m) => { const p = m.message?.ephemeralMessage?.message?.protocolMessage ?? m.message?.protocolMessage; return p?.type === 3 && p.ephemeralExpiration > 0; }), 'En el chat con el bot, activá los mensajes temporales (24 horas) y NO escribas nada más');
    await line.send(chat, 'Este desaparece en 24 horas', { wait: true });
    const ok = await seen('¿Llegó con el relojito, y sin un aviso de que no va a desaparecer?');
    await line.setDisappearing(chat, 'off', { wait: true });
    return ok && seen('¿El chat dice que el bot los desactivó?');
  });
  await step('Encuesta en el grupo', async () => {
    if (!group) return 'skip';
    await waitFor('pollVote', (v) => v.poll.chat === group.id && v.options.length > 0, 'Votá en el grupo', async () => { poll = await line.sendPoll(group.id, '¿Hoy o mañana?', ['Hoy', 'Mañana']); });
  });
  await step('Sacar y volver a agregar', async () => {
    if (!group) return 'skip';
    await line.removeFromGroup(group.id, [person]);
    const { notAdded } = await line.addToGroup(group.id, [person]);
    if (notAdded.length) throw new Error(`no te pudo volver a agregar (${notAdded[0].code})`);
    return seen('¿Saliste y volviste a entrar?');
  });
  await step('Estado', async () => {
    const status = await line.postStatus('Prueba de wacable', { to: [person] });
    const ok = await seen('¿Ves el estado del bot? Tenés que tenerlo agendado');
    await line.deleteStatus(status);
    return ok;
  });
  await step('Username', async () => {
    const name = (await ask('Un username que exista, o Enter para saltear: ')).trim();
    if (!name) return 'skip';
    const user = await line.findUser(name);
    say(`   ${user ? user.id : 'nadie lo tiene'}`);
    return !!user;
  });
  await step('Programar y cancelar', async () => {
    const cancelled = await line.schedule(chat, 'ERROR: esto se canceló', new Date(Date.now() + scheduleInMs));
    await line.unschedule(cancelled);
    scheduled = await line.schedule(chat, 'Programado: el bot está apagado', new Date(Date.now() + scheduleInMs));
    if (!scheduled.confirmed) throw new Error('WhatsApp no lo confirmó');
  });
  await step('El programado llega con el bot apagado', async () => {
    if (!scheduled) return 'skip';
    await manager.stopAll();
    say(`   Bot apagado. Tiene que llegarte a las ${new Date(scheduled.at).toLocaleTimeString()}. Esperá a esa hora antes de contestar.`);
    const ok = await seen('¿Llegó ese, y NO el que dice "ERROR"?');
    queued = await line.queue(chat, 'De la cola: lo guardé con el bot apagado');
    await connect();
    return ok;
  });
  await step('La cola sobrevive al reinicio, y un id repetido se ve una sola vez', async () => {
    if (!queued) return 'skip';
    for (let i = 0; i < 60 && line.queued.length; i++) await new Promise((r) => setTimeout(r, 1000));
    if (line.queued.length) throw new Error('el mensaje sigue en la cola');
    // what happens if the process dies right after sending
    await line.send(chat, 'De la cola: lo guardé con el bot apagado', { sendOptions: { messageId: queued.id } });
    return seen('¿Te llegó "De la cola…" UNA sola vez?');
  });
  await step('El recuento sobrevive al reinicio', async () => {
    if (!poll) return 'skip';
    const votes = line.poll(poll)?.options.reduce((n, o) => n + o.votes, 0);
    if (!votes) throw new Error('la encuesta del grupo perdió los votos');
  });
  await step('Recibir un mensaje programado por otro', async () => {
    if (!await seen('¿Tu WhatsApp ya permite programar mensajes?')) return 'skip';
    await waitFor('message', (m) => /programado/i.test(textOf(m) ?? ''), 'Programale al bot un mensaje que diga "programado", para dentro de un rato', undefined, 30 * MIN);
  });

  if (group) await line.leaveGroup(group.id).catch(() => {});
  await manager.stopAll();
  say(`\n${results.map(([mark, name, why]) => `${mark.padEnd(4)}${name}${why ? `: ${why}` : ''}`).join('\n')}`);
  return results;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
  const wacable = await import(pathToFileURL(path.join(root, 'dist', 'index.js')).href);
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const results = await phoneCheck(wacable, { options: { authRoot: path.join(root, 'auth') }, ask: (q) => rl.question(q), say: console.log });
  rl.close();
  process.exit(results.some(([mark]) => mark === 'MAL') ? 1 : 0);
}
