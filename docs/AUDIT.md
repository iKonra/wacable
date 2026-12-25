# Auditoría técnica de wacable — diciembre 2026

Alcance: cambios sobre `2ebdd37`. Se revisó línea por
línea el código propio (`src/` salvo `src/engine`, ≈5 500 líneas TypeScript), los
puntos de integración con el motor (`src/engine/Signal/repository.js`,
`Utils/noise-handler.js`, `Utils/crypto.js`, `Socket/socket.js` en el manejo de
cierres) y la configuración de build, tests y CI. **El resto de `src/engine`
(≈138 000 líneas de JavaScript compilado derivado de Baileys, más un esquema
protobuf de 4,4 MB) no se auditó línea por línea**; las conclusiones sobre él
son estructurales.

Cada defecto marcado como "corregido" se reprodujo primero con un test que
fallaba contra el código original.

---

## A. Estado general

**Lo que está bien hecho, y por qué importa**

- **Frontera `Transport` clara.** `Line`/`LineManager` no tocan el motor; los tests
  los manejan con un transporte en memoria. Es la decisión de arquitectura más
  valiosa del proyecto: permite testear reconexiones, journal y envío sin red.
- **Lógica pura con reloj inyectable** (`core/close`, `backoff`, `keepalive`,
  `ack-watch`, `offline-drain`): testeable de forma determinista.
- **`src/signal` es código serio.** X3DH y Double Ratchet correctos; cruzado en
  ambos sentidos contra `libsignal` (referencia) y XEdDSA contra una
  implementación en Rust; descifrado sobre copia; MAC en tiempo constante;
  verificación de la firma del signed pre-key; registros que no imprimen claves.
  Analicé además la atribución de `MessageCounterError` ("duplicado"): es
  correcta, porque solo puede surgir en la sesión que ya tiene la cadena de esa
  clave de ratchet (aleatoria de 32 bytes).
- **Credenciales con escritura atómica, fsync, backup y recuperación explícita**
  (`credsSource`), en lugar de crear una identidad nueva en silencio.
- **TraceBus de costo cero cuando no se usa**, con métricas útiles (p50/p95/p99).

**Evaluación honesta**

wacable es hoy una **capa de producción propia y bien diseñada (≈4 % del código)
sobre un motor ajeno sin tipos ni tests (≈96 %)**. La capa propia es de calidad
superior a la media; el riesgo de producción está concentrado en lo que no es
propio y en tres defectos de la capa propia que eran graves (ver B).

---

## B. Problemas críticos

| # | Problema | Severidad | Estado |
|---|---|---|---|
| B1 | MITM en el handshake Noise | **P0 seguridad** | Corregido |
| B2 | Falsos baneos y borrado de sesión por errores HTTP del proxy | **P0 funcional** | Corregido |
| B3 | Crecimiento ilimitado de las sesiones Signal | **P1 rendimiento / disponibilidad** | Corregido |
| B4 | `start()` después de `stop()` no hacía nada | **P1 funcional** | Corregido |
| B5 | Riesgo legal/estratégico: módulos diseñados para evadir detección | **Estratégico** | No modificado (ver abajo) |

### B1. El certificado Noise no estaba vinculado a la clave estática del servidor

`noise-handler.js` verificaba las firmas de la cadena (raíz → intermedio → hoja)
y el serial del emisor, pero **nunca comprobaba que la hoja certificara la clave
estática que el servidor usó en el handshake**. La cadena es pública (se envía a
cada cliente), así que un atacante en la ruta de red puede reenviarla junto a una
clave estática propia: todas las firmas validan y el handshake se completa con el
atacante. El arreglo de `Curve.verify` del 0.2.0 no cerraba este agujero.

- **Corrección:** la hoja debe tener `issuerSerial == intermedio.serial` y
  `key == clave estática descifrada` (comparación en tiempo constante).
- **Prueba:** `test/noise.test.ts` simula el lado servidor de Noise XX y reenvía
  la cadena genuina (capturada de un handshake real, `test/fixtures/`) con una
  clave estática aleatoria. **Contra el código original el handshake se completa
  (test en rojo); con el arreglo se rechaza.** El smoke test en vivo sigue
  pasando, lo que confirma que en los servidores reales la hoja certifica la
  clave estática.
- **No agregado a propósito:** validación de vigencia (`notBefore`/`notAfter`).
  Un reloj local desfasado dejaría la línea sin conectar; conviene decidirlo
  con datos (la hoja actual vence el 2027-01-11, rotan cada ~4 meses).
- Riesgo del cambio: bajo (validado en vivo); si WhatsApp cambiara el formato
  de la cadena, el síntoma sería un error explícito en el handshake.

### B2. Un 403/401 de un proxy marcaba la línea como baneada o borraba la sesión

El motor convierte un error HTTP en el upgrade del WebSocket (`Unexpected server
response: 403`) en un error con `statusCode: 403`. `classifyClose` no distinguía
el origen: **un 403 de un proxy, un CDN o un portal cautivo dejaba la línea en
`banned` para siempre**, y un 401 iniciaba la verificación de logout, que con un
segundo 401 **borraba una sesión válida** (requiere re-vincular el teléfono). El
README incluso promete que un cierre sin código del servidor nunca es un baneo.

- **Corrección:** `describeClose` marca `source: 'websocket'`; esos cierres son
  siempre `transient` y cuentan como falla del proxy cuando hay proxy.
- **Cambio de API:** `CloseInfo.source` admite un valor nuevo (`'websocket'`).
  Aditivo; solo afecta a quien haga un `switch` exhaustivo sobre `source`.
  Documentado en CHANGELOG y README.

### B3. Cada vuelta del ratchet agregaba una cadena que nunca se borraba

Medido con dos partes alternando mensajes (sonda en esta auditoría):

| Turnos | Antes: cadenas / bytes | Después |
|---|---|---|
| 250 | 127 / 14 KB | 6 / 1,4 KB |
| 1 000 | 502 / 53 KB | 6 / 1,4 KB |

Además, **cada descifrado clona el registro completo** (serializar +
deserializar), así que el costo de CPU crecía con la antigüedad de la
conversación, en el event loop. Con cientos de contactos y meses de uso, esto
degrada latencia y disco.

- **Corrección:** los mismos límites que libsignal de Signal: 5 cadenas
  receptoras por sesión y 2 000 claves salteadas por cadena (se descartan las más
  antiguas). Formato en disco sin cambios; la interoperabilidad con `libsignal`
  sigue verificada por los tests existentes.
- **Contrapartida (documentada):** un mensaje que llega más de 5 vueltas de
  ratchet tarde, o detrás de 2 000 más nuevos de su cadena, ya no se descifra;
  es el comportamiento de los clientes oficiales.

### B4. `stop()` + `start()`

`_connect()` retorna si el estado es `stopped`, y `start()` no lo cambiaba: la
API documentada ("se puede reanudar con `start()`") no funcionaba. Corregido; una
línea `banned` sigue sin reiniciarse.

### B5. Riesgo estratégico: la librería se posiciona como herramienta de evasión

Varios módulos declaran explícitamente que su objetivo es que WhatsApp no
detecte un cliente automatizado:

- `identity/fingerprint.ts`: navegador/SO "coherente" por número para parecer un
  equipo real; `transport/native.ts` parchea globalmente `ClientPayload` para
  declarar el idioma del país.
- `core/version.ts`: lee la versión de `web.whatsapp.com` con un User-Agent de
  Chrome falso.
- README y `SendGuard`: "reconexiones que no parecen un bot", "enviar como una
  persona", indicador de "escribiendo…" proporcional al texto, arranque escalonado
  para no parecer "una granja de bots".

**No modifiqué ni amplié estas partes** (el pedido excluye explícitamente
mecanismos para evadir detección). Mi recomendación como asesor, con sus límites:

- *Por qué es un problema:* es exactamente el conjunto de funciones que hace
  atractiva la librería para spam masivo, y es lo que la plataforma considera
  evasión. Para un proyecto que aspira a ser "infraestructura", es el mayor
  riesgo reputacional y legal (Meta ha litigado contra herramientas de este tipo),
  mayor que cualquier bug técnico de esta lista.
- *Qué conservaría:* las reglas que **reducen** abuso y respetan límites
  (solo responder a quien escribió, topes por minuto/día, bloqueo de difusión,
  detener el envío tras rechazos del servidor como el 463). Reencuadradas como
  cumplimiento, son una ventaja legítima.
- *Qué retiraría o dejaría neutro por defecto:* la suplantación de identidad de
  navegador/idioma, el User-Agent falso y el marketing de "no parecer un bot".
- *Limitación:* cualquier cliente no oficial viola los Términos de WhatsApp; esto
  reduce el riesgo, no lo elimina. La decisión es de negocio y es tuya.

---

## C. Problemas importantes (no corregidos en esta iteración)

### Arquitectura y mantenibilidad

1. **El motor no es propio ni está verificado.** 138 000 líneas de JS compilado,
   fuera del typecheck (`allowJs`/`checkJs` desactivados) y sin un solo test
   unitario (solo el smoke en vivo). B1 vivía ahí. Recomendación: priorizar la
   reescritura por **riesgo** (Noise → codec binario → socket/queries), no por
   rendimiento como plantea el roadmap; mientras tanto, `// @ts-check` + tests
   de codec con vectores capturados y fuzzing del decodificador binario.
2. **Errores sin jerarquía común.** Conviven `WacableError` (protocolo),
   `Error & { code }` ad hoc (`LINE_OFFLINE`), `NaturalnessError`, errores de
   `SendGuard`, `TimeoutError`/`AckError` y `SignalError`. Propuesta: una base
   `WacableError` con `code` de tipo unión estable y `cause`, sin romper los
   nombres actuales (subclases).
3. **Cancelación parcial.** `AbortSignal` existe solo en la API de automatización;
   `line.send()` (con su espera de "escribiendo") y `stop()` no cancelan
   operaciones en curso.
4. **Tests con tipado débil:** `tsconfig.test.json` desactiva `strictNullChecks` y
   `noImplicitAny`. Sin linter, sin medición de cobertura en CI.
5. `queueJob` de Signal usa un mapa global del proceso: líneas distintas que
   hablan con el mismo contacto se serializan entre sí (solo contención).

### Persistencia

6. **Journal:** `appendFileSync` por mensaje y compactación síncrona de hasta
   5 000 entradas **bloquean el event loop**; sin `fsync`, sobrevive a la caída
   del proceso pero no a un corte de energía (el README dice "on disk"); un único
   archivo compartido: **si dos procesos usan el mismo directorio (deploy
   solapado, que el propio README menciona), la compactación de uno borra las
   entradas del otro**. Los cuerpos se guardan en claro salvo que se pase
   `encrypt`. Las entradas vivas sin `done()` en 30 s se re-emiten en cada
   reconexión sin contar intentos.
7. **Claves Signal sin `fsync`** y sin `fsync` del directorio tras el `rename` de
   `creds.json`: atómico ante caída del proceso, no garantizado ante corte de
   energía. `removeTmpLeftovers` borra los `.tmp` de cualquier proceso.
8. **`loadSession` del motor atrapa cualquier error y devuelve `null`**: una sesión
   corrupta se convierte en "sin sesión" y se re-negocia en silencio. Debería
   registrarse.
9. **Duplicados entrantes:** el journal detecta un mensaje ya procesado, pero
   `Line` igual emite `message`; los handlers deben ser idempotentes y eso no está
   documentado.

### Seguridad (menores)

10. `isTrustedIdentity` siempre devuelve `true` (decisión heredada, TOFU con
    reemplazo silencioso al cambiar la identidad): `UntrustedIdentityKeyError`
    nunca se dispara en producción. Documentar o exponer un hook.
11. La firma XEdDSA opera la clave privada con `BigInt` (no tiempo constante).
    Riesgo bajo: se firma rara vez y en local.
12. Las trazas NDJSON contienen JIDs, números y nombres: datos personales.
13. `npm audit`: 1 vulnerabilidad baja (esbuild, servidor de desarrollo en
    Windows, solo devDependency). Sin impacto en el paquete publicado.

### Distribución

14. Falta `SECURITY.md` (política de reporte), CI no corre `npm audit` ni
    `test:live` (este último debería ser manual/programado), el bundle pesa
    ≈4,3 MB por formato por el esquema protobuf completo.

---

## D. Oportunidades de diferenciación

1. **Simulador local (`wacable/sim`)** ya planeado: es la diferencia real frente a
   otras librerías. Permite tests de bots en CI sin teléfono ni riesgo de cuenta.
2. **Record & replay desde el TraceBus** como tests de regresión de protocolo
   (los vectores capturados sirven también para testear el codec).
3. **`AuthStore` enchufable con transacciones reales** (SQLite primero): resuelve
   de raíz los puntos 6–8 y el multi-proceso.
4. **Errores tipados + OpenTelemetry** sobre el TraceBus.
5. **Reencuadre como cliente "cumplidor"** (ver B5): límites, opt-in y auditoría de
   envíos como producto, no evasión.

---

## E. Roadmap

**P0 — crítico**
- [x] Vincular el certificado Noise a la clave estática (B1).
- [x] No interpretar errores HTTP del WebSocket como veredictos (B2).
- [ ] Decidir el posicionamiento de B5 antes de publicar en npm.

**P1 — importante**
- [x] Acotar sesiones Signal (B3); [x] `stop()`/`start()` (B4).
- [x] Journal: un archivo por proceso con adopción de huérfanos; escritura con
      descriptor abierto y confirmaciones en lote; compactación en segundo plano;
      contar reintentos de entradas vivas.
- [x] Registrar sesiones corruptas en lugar de descartarlas en silencio.
- [x] Tests del codec binario con vectores fijos, round-trip y fuzzing (encontró
      y corrigió dos bugs: atributos numéricos y longitudes de 32 bits negativas).
- [ ] Vectores de Noise capturados; `@ts-check` en `src/engine`.
- [x] `SECURITY.md`.

**P2 — mejora significativa**
- [ ] Jerarquía de errores tipados; `AbortSignal` en `send()` y `stop()`.
- [ ] `AuthStore` enchufable (SQLite) con transacciones.
- [ ] Deduplicación opcional de entrantes en `Line`.
- [ ] Tests con tipado estricto; cobertura en CI.

**P3 — optimización futura**
- [ ] Subconjunto mínimo de `WAProto` generado en build.
- [ ] `fsync` opcional (modo durable) para journal ([x] hecho: `durable: true`) y claves.
- [ ] Deduplicar fetch concurrente en `VersionStore`.

---

## F. Implementación

| Cambio | Archivos | Riesgo |
|---|---|---|
| Vinculación hoja ↔ clave estática y hoja ↔ intermedio en Noise | `src/engine/Utils/noise-handler.js` | Bajo (validado en vivo) |
| `source: 'websocket'`; clasificación y detección de proxy según origen | `src/core/close.ts`, `src/line/line.ts` | Bajo; cambio aditivo de tipo público |
| `start()` reanuda una línea detenida | `src/line/line.ts` | Bajo |
| Límites de cadenas y claves salteadas (exportados como `signal.MAX_*`) | `src/signal/session.ts`, `record.ts`, `index.ts` | Medio-bajo: formato intacto, interop verificada |
| `ask()` libera el listener del `AbortSignal` externo; `timeout` infinito/enorme ya no vence al instante; `timeout` inválido lanza `TypeError` | `src/line/automation.ts` | Bajo |
| Nombres de archivo de claves: `\` escapado y contención en la carpeta | `src/auth/file-auth-state.ts` | Bajo. Defensa en profundidad para Windows; en Linux no había explotación posible |
| Atribución precisa del motor y de sender keys; CHANGELOG | `README.md`, `docs/ROADMAP.md`, `CHANGELOG.md` | Nulo |

No se agregaron dependencias. No se eliminaron funcionalidades. Sin cambios
incompatibles en la API, salvo el valor nuevo de `CloseInfo.source`.

### Atribución: ¿coinciden las afirmaciones con el código?

- **Signal 1:1:** sí, es implementación propia (verificado leyendo el código y los
  tests de interoperabilidad). `libsignal` (GPL) solo es devDependency de tests y
  no se distribuye.
- **"El motor de protocolo es código propio de wacable":** **no era exacto.** Es
  Baileys 7.0.1 modificado. NOTICE y LICENSE lo atribuían correctamente, pero el
  README lo presentaba como propio en el encabezado. Corregido.
- **"Group sender keys en TypeScript":** **falso.** Son el JS de Baileys
  (`src/engine/Signal/Group`) usando las primitivas propias. Corregido. (Desde la
  0.8.0 sí es código propio: `src/signal/group.ts`.)
- `@noble/curves` (MIT) se incluye en el bundle y figura en NOTICE: correcto.

---

## G. Validación

Resultados reales de esta sesión (Node 22.23.5, Linux):

| Verificación | Antes | Después |
|---|---|---|
| `npm run typecheck` | OK | OK |
| `npm test` | 79/79 (14 archivos) | **102/102 (16 archivos)** |
| `npm run build` (ESM + CJS + d.ts) | OK | OK; `require()` e `import` del `dist/` probados |
| `npm run test:live` (handshake real con identidad descartable, recibe QR, no vincula nada) | OK | OK (con la nueva validación Noise) |

**Tests que fallaron antes de cada corrección** (evidencia de que detectan el
defecto): 7 de `test/regressions.test.ts` (B2 ×4, B4, fuga de listener, timeout
infinito) y el de MITM de `test/noise.test.ts` (ejecutado contra el
`noise-handler.js` original). Los tests de límites Signal usan constantes
nuevas; el crecimiento previo se midió con la sonda descrita en B3.

**Tests nuevos que pasaron también antes** (cobertura de escenarios pedidos, no
regresiones): reinicio con línea del journal cortada por un crash, entregas
duplicadas, mismo id en dos líneas, crash entre escritura temporal y `rename`,
50 escrituras concurrentes de una clave, eventos tardíos de una conexión
reemplazada, 20 líneas cayendo a la vez.

**Limitaciones (lo que no verifiqué):**

- No auditado línea por línea: el resto de `src/engine`.
- Sin pruebas en Windows (la defensa de rutas es específica de Windows).
- Sin pruebas de corte de energía (`fsync`), sin fuzzing, sin pruebas de carga
  ni de memoria de larga duración (soak).
- El fixture del certificado vence el 2027-01-11; los tests no validan vigencia,
  así que siguen funcionando, pero si se agrega esa validación habrá que
  regenerarlo.
- La vulnerabilidad baja de `esbuild` (devDependency) no se actualizó.
