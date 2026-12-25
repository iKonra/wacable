[![wacable: bots de WhatsApp que siguen conectados](https://raw.githubusercontent.com/iKonra/wacable/main/marketing/readme-es.png)](https://www.npmjs.com/package/@ikonra/wacable)

# wacable

[English](README.md) · **Español**

Un cliente de WhatsApp Web para Node.js, para bots que tienen que seguir
andando. Se reconecta solo, conserva la sesión y los mensajes sin responder
aunque el proceso se caiga, y trae un WhatsApp falso para probar tu bot sin
teléfono. Sin navegador; dos dependencias directas.

> [!WARNING]
> Cliente no oficial, **sin relación con WhatsApp ni Meta**. Puede violar los
> Términos de Servicio de WhatsApp y **te pueden bloquear el número**. Empezá
> con uno que puedas perder. No es para spam ni envíos masivos.

## Probalo en un minuto

```bash
npx @ikonra/wacable
```

Escaneá el QR, mandá "ping" a ese número desde otro teléfono y responde
"pong". Sin escribir código. Para arrancar un proyecto de verdad, con tests:

```bash
npx @ikonra/wacable init mi-bot
```

## Un bot

```bash
npm install @ikonra/wacable
```

```js
import { LineManager, renderQr, textOf } from '@ikonra/wacable';

const manager = new LineManager({ authRoot: './auth' }); // la sesión sobrevive a los reinicios

manager.on('qr', (line, qr) => console.log(renderQr(qr)));
manager.on('warn', (line, w) => console.warn(line.id, w));
manager.on('message', async (line, msg) => {
  if (textOf(msg) === 'ping') await line.reply(msg, 'pong');
});

manager.add('principal');
await manager.startAll(); // de reconectar se encarga wacable
```

Node.js 20 o más nuevo. Incluye tipos de TypeScript; también funciona con
`require()`.

## Probalo sin teléfono

```js
import { test } from 'node:test';
import { createFakeWhatsApp } from '@ikonra/wacable/testing';
import { createBot } from './bot.js'; // devuelve tu LineManager

test('responde, y sigue respondiendo después de un corte', async () => {
  const wa = createFakeWhatsApp();
  const bot = createBot(wa.options());
  await bot.startAll();

  const ana = wa.user('5491100000001', { name: 'Ana' });
  await ana.ask('ping', 'pong');

  wa.disconnect();                              // se corta la red…
  await ana.send('ping', { timeout: 10_000 });  // …y esto llega cuando el bot vuelve
  await ana.waitForReply('pong');

  await bot.stopAll();
  wa.close();
});
```

Sin QR y sin red, así que corre en CI. Tu código corre sobre el `Line` real:
lo único falso es la conexión con WhatsApp.

## De qué se ocupa

| | |
|---|---|
| **Cortes** | Clasifica cada cierre: reintenta con espera creciente, aguarda un bloqueo temporal o frena del todo. Ante un 401 prueba un inicio de sesión más antes de borrar la sesión. |
| **Caídas** | Las credenciales se escriben de forma atómica y con copia. Con `InboundJournal`, los mensajes están en disco antes de que corra tu código, y los que quedaron a medias se repiten al reiniciar. |
| **Middleware** | `manager.use()`: pasos con `next()`, un mensaje a la vez por chat, y el que falla se repite desde el journal. |
| **Mensajes durante un corte** | Le llegan a tu bot al reconectar, una sola vez y marcados `offline`; los de más de 24 h (configurable) solo se cuentan. |
| **Conexiones mudas** | Detecta y reemplaza una conexión que sigue abierta pero dejó de confirmar mensajes. |
| **Límites de envío** | Con `SendGuard`: solo respuestas, pausa entre mensajes, topes diarios, sin difusiones. Baja el riesgo de denuncias y bloqueos; no lo elimina. |
| **Mensajes que tienen que esperar** | `line.queue()` guarda el mensaje y lo envía cuando la línea está conectada y los límites lo permiten, también después de un reinicio. |
| **Varios números** | Un proceso, un `LineManager`, una carpeta de sesión y un proxy opcional por línea. |
| **Tu base de datos** | `new LineManager({ store: sqliteStore('bots.db') })`: la sesión, la cola, los límites y las encuestas en un archivo. Redis, Postgres o la tuya, con cinco funciones. |
| **Grupos** | Pregunta una vez quién está en cada uno, no antes de cada mensaje. |
| **Mensajes temporales** | Lo que manda el bot dura lo mismo que el resto del chat. |
| **Cuentas con passkey** | Se pueden vincular: `npx @ikonra/wacable` te guía. Todavía sin probar con una cuenta real. |
| **Ver qué pasa** | `TraceBus` mide cuánto tardan los mensajes en ser aceptados, entregados y leídos, con salida para Prometheus. |
| **Conversaciones como código** | `await line.chat(n).ask('¿Tu nombre?')`, `sent.waitForAck('read')`, con tiempos límite. |
| **Encuestas y eventos** | `line.sendPoll()`, y cada voto llega ya leído, con el recuento, también después de un reinicio. El bot también puede votar. |
| **Mensajes programados** | `line.schedule(chat, texto, fecha)`: WhatsApp lo publica aunque tu proceso esté apagado. |
| **Estados, grupos, usernames** | Sube y responde estados, administra grupos y saluda a quien entra, escribe a `@nombre`. Igual que encuestas, eventos y programados: probado de motor a motor, todavía no con teléfonos reales. |
| **Llamadas de voz** | Hace y atiende llamadas 1:1 con audio crudo de entrada y salida. Experimental: funcionó con teléfonos reales, en un puñado de llamadas. |

Todo está en la [guía](docs/GUIDE.md) (en inglés).

## Si venís de Baileys

Apuntá `authRoot` a la carpeta que contiene tu carpeta de sesión. **Sin QR
nuevo**: la identidad, las sesiones 1:1 y las claves de grupo se cargan como
están. Una sesión escrita por Baileys 7.3.0 forma parte de los tests.

También se puede importar una sesión del archivo SQLite de Baileys.

[Cómo migrar, los dos comparados con números, y qué extrañarías](docs/FROM-BAILEYS.md) (en inglés)

## ¿Cuál te conviene?

| | Elegilo cuando |
|---|---|
| **wacable** | Querés tener resueltos reconexión, persistencia, límites de envío y tests, y sobre todo respondés mensajes. |
| **[Baileys](https://github.com/WhiskeySockets/Baileys)** | Querés el nivel más bajo, la mayor cobertura de funciones de WhatsApp o la comunidad más grande. El motor de wacable deriva de Baileys 7.3.0. |
| **[whatsapp-web.js](https://github.com/pedroslopez/whatsapp-web.js)** | Preferís manejar el WhatsApp Web real en un navegador. |
| **WhatsApp Cloud API** | Necesitás soporte de Meta, plantillas de mensajes, o no podés arriesgar el número. Es la oficial. |

wacable es joven: 0.x, una sola persona la mantiene, y la API todavía puede
cambiar entre versiones menores. Lo que instala cada una:

| `npm install` | Paquetes | Disco |
|---|---|---|
| `@ikonra/wacable` 0.8.0 | 15 | 15 MB |
| `@whiskeysockets/baileys` 7.3.0 | 51 | 35 MB |
| `whatsapp-web.js` 1.34.8 | 194 | 87 MB, más Chrome |

<sub>Medido el 22 de diciembre de 2026 (wacable, el 25), Linux, Node 22, sin paquetes opcionales.</sub>

## ¿Podés confiarle tu sesión?

Una sesión es acceso total a una cuenta de WhatsApp, y en diciembre de 2025 se
descubrió [un fork de Baileys en npm que las robaba](https://www.theregister.com/2025/12/22/whatsapp_npm_package_message_steal/).
Así que revisá, acá y en cualquier otro paquete:

- El código publicado se puede leer: solo al esquema protobuf se le quitan los
  espacios, y no hay scripts de instalación.
- Se conecta a los servidores de WhatsApp y a los proxies y URLs que le des:
  nada más. La sesión queda en tu carpeta, o en el almacén que elijas.
- De dónde sale cada parte está en [NOTICE](NOTICE), y cómo avisar de un
  problema, en [SECURITY.md](SECURITY.md).

## Más

[Guía y API](docs/GUIDE.md) · [Ejemplos](examples) · [Roadmap](docs/ROADMAP.md) ·
[Cambios](CHANGELOG.md) · [Abrir un issue](https://github.com/iKonra/wacable/issues) (en español también)

Licencia [MIT](LICENSE). Créditos y aviso legal completo en el
[README en inglés](README.md#credits-and-license).
