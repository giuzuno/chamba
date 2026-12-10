# CHAMBA — Resumen Maestro del Proyecto
*Actualizado: Sesión 11 (19 junio 2026)*

---

## ¿Qué es Chamba?
Marketplace local de servicios al estilo Uber, construido para **Salina Cruz, Oaxaca, México**. Conecta clientes que necesitan servicios (electricistas, plomeros, taxis, limpieza, etc.) con trabajadores locales que los ofrecen. El diferenciador clave es el **pago en línea con escrow** — el dinero del cliente queda retenido hasta que confirma que el trabajo quedó bien, protegiendo a ambas partes.

**Tagline:** *"Lo que necesitas, cerca de ti"* (diseñado para ser universal, no solo Salina Cruz)

**Fundador y único desarrollador:** Giuseppe Felipe Zuno (giuzuno@gmail.com)
**Soporte institucional:** chambaapp.soporte@gmail.com
**Lanzamiento objetivo:** 18 julio 2026, Android + iOS simultáneo
**Principio rector:** "Sin errores antes que a tiempo"

---

## Stack Tecnológico
- **Frontend:** React + Vite
- **Backend:** Supabase (PostgreSQL + Realtime + Edge Functions)
- **Notificaciones push:** Firebase FCM V1
- **Mapas:** Leaflet + OpenStreetMap
- **Deploy:** Vercel (auto-deploy desde GitHub main)
- **Pagos:** ~~Conekta~~ → **Stripe Connect** (migración pendiente, decisión tomada esta sesión)

---

## Credenciales y Datos Clave

| Dato | Valor |
|------|-------|
| URL producción | chamba-delta.vercel.app |
| GitHub | github.com/giuzuno/chamba (rama: main) |
| Ruta local | C:\Users\GIUSEPPE\chamba |
| Supabase proyecto | zbjcyewbscyecwqaabud.supabase.co |
| Firebase proyecto | chamba-72295 |
| Usuario test cliente | giuzuno@gmail.com (ID: cad7df18-aecc-4ecd-9ab6-a598f53c2be0) |
| Usuario test trabajador | giuseppezuno4@gmail.com / Felipe (ID: b88f5fdf-9e2a-42cd-ad98-225984988ef5) |
| Teléfono Giuseppe | 9711157451 |

**Comando de inicio de sesión:**
```bash
cd C:\Users\GIUSEPPE\chamba && npm install && npm run dev
```

**Frase de inicio con Claude:** *"Continuamos con Chamba"*

**Vercel config:**
- Install: `npm install && chmod +x node_modules/.bin/vite`
- Build: `npm run build`
- Output: `dist`

**Regla de git (CRÍTICA):** NUNCA `git add .` — siempre archivos específicos:
```bash
git add src/Archivo.jsx
git commit -m "descripción"
git push
```
Siempre correr `git status` al cerrar sesión para verificar que no haya cambios sin subir.

---

## Archivos en src/

```
AgendarCita.jsx
App.jsx / App.css
BotonPanico.jsx
BuscarTrabajadores.jsx
Calificacion.jsx
ChatTrabajo.jsx
Disputa.jsx
firebase.js
guardarNotificacion.js          ← el correcto
guardarNotificiaciones.js       ← DUPLICADO con typo, pendiente de limpiar
index.css
LogoChamba.jsx
main.jsx
MapaChamba.jsx
MetodoPago.jsx                  ← integración Conekta (a reemplazar con Stripe)
MisPublicaciones.jsx
NegociacionTrabajo.jsx
NotFound.jsx
Notificaciones.jsx
PanelAdmin.jsx
Perfil.jsx
PerfilCliente.jsx
PerfilPublico.jsx
PerfilTrabajador.jsx
Privacidad.jsx
PublicarTrabajo.jsx
PublicarViaje.jsx
ReglasChambaModal.jsx
ReportarCobro.jsx
sanitize.js
SplashScreen.jsx
supabaseClient.js
Terminos.jsx
TrackingTrabajador.jsx
useFingerprint.js
useNotificaciones.js
VerificacionChofer.jsx
VistaTrabajador.jsx
VistaTrabajador_backup.jsx      ← borrar eventualmente
```

**Edge Functions en Supabase:**
- `auto-completar-pagos`
- `cobrar-trabajo` ← a reemplazar con Stripe
- `enviar-notificacion`
- `recordatorios-cita`

---

## Flujo Completo de un Trabajo

```
1. Cliente publica trabajo
   → Selecciona categoría, describe, pone presupuesto, fecha/hora o "ahora"
   → Se guarda en tabla 'trabajos' con status: 'publicado'
   → Notificación push a todos los trabajadores de esa categoría en el radio

2. Trabajador ve el trabajo disponible
   → Puede aceptar el precio directo O negociar (máx 3 rondas)
   → Si negocia: contraoferta → cliente acepta/rechaza → máx 3 vueltas
   → Al aceptar: status → 'aceptado', se guarda trabajador_id, precio_acordado

3. Pago en escrow
   → Al aceptar el trabajo, el cliente paga (tarjeta/efectivo)
   → Dinero queda retenido hasta confirmación final

4. Día del trabajo
   → Trabajador activa GPS (tracking en tiempo real)
   → Trabajador marca "Ya llegué" (trabajador_llego: true)
   → Cliente ve botón "Confirmar llegada" → toca para confirmar (cliente_confirmo_llegada: true) ← NUEVO
   → Solo entonces se habilita el botón "Empecé el trabajo" para el trabajador
   → Trabajador inicia (trabajo_iniciado: true)

5. Finalización
   → Trabajador marca "Terminé" → sube foto obligatoria del trabajo
   → status → 'en_revision'
   → Cliente ve foto, confirma que quedó bien
   → status → 'completado', pago liberado al trabajador
   → Ambos se califican mutuamente (1-5 estrellas + comentario)

6. Resolución de problemas
   → Si cliente dice "no terminó": devuelve a en progreso
   → Si hay problema grave: disputa (requiere haber chateado primero)
   → Equipo Chamba resuelve en max 48hrs
```

**Progresión de status:**
`publicado → aceptado → en_revision → completado / cancelado / en_disputa`

**Campos clave en tabla 'trabajos':**
- `status`, `trabajador_id`, `cliente_id`
- `precio_acordado`, `presupuesto`, `ultima_oferta`, `quien_oferto`, `rondas_negociacion`
- `trabajador_en_camino`, `trabajador_lat`, `trabajador_lng`
- `trabajador_llego`, `cliente_confirmo_llegada` ← nuevo (boolean, default false)
- `trabajo_iniciado`, `foto_trabajo_url`
- `en_revision_desde`, `fecha_cita`, `hora_cita`
- `pago_status`, `conekta_order_id` ← a migrar a Stripe

---

## Sistema de Confianza y Seguridad

**Amonestaciones:**
- Cliente cancela trabajo ya aceptado → 1 amonestación
- 3 amonestaciones → cuenta suspendida automáticamente
- Trabajador también puede acumular amonestaciones

**Protecciones:**
- Foto obligatoria al marcar terminado (protege a ambas partes en disputas)
- Chat obligatorio antes de abrir disputa formal
- Tracking GPS del trabajador visible para el cliente
- Confirmación de llegada por parte del cliente antes de iniciar
- Botón de pánico (BotonPanico.jsx) para viajes
- Reporte de cobro fuera de app

**Insignias de confianza** (en perfil):
- ✅ Sin amonestaciones
- ⭐ 5+ trabajos
- 🏆 Top rated (4.5+)
- 🔥 Racha de meses activos

---

## Comisiones y Modelo de Negocio

**Comisión Chamba:** 12% sobre precio acordado (la paga el trabajador, se deduce de su pago)

**Comisión Stripe (nuevo):** 3.6% + $3 MXN + 16% IVA sobre esa comisión ≈ 4.5% total
→ Esta comisión la paga el **cliente** como "comisión de plataforma"
→ Se muestra transparentemente en el resumen antes de publicar

**Ejemplo con $500 MXN:**
- Cliente paga: $523 ($500 + $23 comisión plataforma)
- Chamba retiene: $60 (12% de $500)
- Trabajador recibe: $440

**Monto mínimo de trabajo:** $50 MXN

---

## Pagos — Migración Conekta → Stripe Connect

**¿Por qué Stripe?**
- Conekta Dispersiones a Terceros requiere $1M MXN/mes en transacciones (imposible en pre-lanzamiento)
- Stripe Connect no tiene mínimo de volumen
- Stripe maneja split de pagos automático (cliente → Chamba → trabajador)
- Funciona en México, sin restricciones de volumen

**Estado:** Decisión tomada, implementación PENDIENTE
**Cuenta Stripe:** Por crear (pendiente)
**Archivos a reescribir:** `MetodoPago.jsx`, Edge Function `cobrar-trabajo`

---

## Notificaciones Push (Firebase FCM V1)

**Flujo:** `enviarNotificacionCompleta()` en `guardarNotificacion.js`
1. Guarda en tabla `notificaciones` (historial)
2. Obtiene `fcm_token` del usuario destino de tabla `usuarios`
3. Llama Edge Function `enviar-notificacion` que dispara FCM

**Problema conocido:** Si dos cuentas se prueban en el mismo navegador Chrome con la misma cuenta de Google sincronizada, comparten el token FCM y ambos reciben todas las notificaciones. En producción con usuarios reales (cuentas distintas, dispositivos distintos) esto no ocurre.

**Realtime habilitado en:** `trabajos`, `mensajes`, `negociaciones`

---

## Categorías de Servicio Disponibles

Electricista, Plomero, Cocinera, Limpieza, Planchado, Pintor, Cerrajero, Mecánico, Téc. celulares, Fletes, Costurera, Clases, Jardinero, Lavado autos, Carpintero, Repartidor, Soldador, Diseñador gráfico, Fotógrafo, Veterinario, Téc. computadoras, Limpieza albercas, Músico, Téc. refrigeración, Barra de eventos, Topógrafo, Albañil, Taxi/Chofer, Moto taxi, Repartidor moto, Mandados, Otros

---

## Pendientes Inmediatos (antes del 18 julio)

### 🔴 Críticos — esta semana
- [ ] Correr SQL: `ALTER TABLE trabajos ADD COLUMN IF NOT EXISTS cliente_confirmo_llegada boolean DEFAULT false;`
- [ ] Subir `MisPublicaciones.jsx` (ya generado — tiene botón de confirmación de llegada para cliente)
- [ ] Modificar `VistaTrabajador.jsx`: botón "Empecé el trabajo" ahora requiere `cliente_confirmo_llegada === true`
- [ ] Crear cuenta Stripe México
- [ ] Reescribir `MetodoPago.jsx` con Stripe Connect
- [ ] Reescribir Edge Function `cobrar-trabajo` con Stripe
- [ ] Limpiar duplicado `guardarNotificiaciones.js` (con typo)

### 🟡 Importantes pre-lanzamiento
- [ ] Recordatorios de cita por cron job (1 día antes, 1 hora antes)
- [ ] Campana de notificaciones en header de VistaTrabajador
- [ ] Notificaciones de: llegada confirmada, cita agendada, calificación recibida
- [ ] Probar push con dos dispositivos completamente aislados
- [ ] Logo distorsionado en APK
- [ ] Mapa no renderiza correctamente en APK
- [ ] Registrar cuenta Apple Developer (necesita Mac de hermana de Giuseppe)
- [ ] Registrar cuenta Google Play ($25 USD)
- [ ] Capacitor para convertir a APK (Android) e IPA (iOS)

### 🟢 Trámites externos
- [ ] Respuesta de David Luna (abogado) sobre registro de marca "Chamba" en IMPI
- [ ] Registro de marca: explorar variantes (Chamba Ya, Chamba Express, Chamba Directo, etc.)
- [ ] Cuenta Stripe México (nueva)

---

## Roadmap Post-Lanzamiento (v2)

- **Chamba Food:** Restaurantes y negocios de comida con menú digital + delivery con motopartners
- **Tienditas:** Tiendas locales con inventario digital + delivery integrado
- **Florerías:** Floristerías con catálogo + delivery
- **Trust features avanzados:** Historial de disputas visible en perfil, verificación biométrica
- **Expansión:** De Salina Cruz al Istmo → nacional → LATAM

---

## Principios de Desarrollo

1. **Nunca `git add .`** — siempre archivos específicos por nombre
2. **`git status` al cerrar cada sesión** — verificar que no queden cambios sin subir
3. **Siempre correr git desde** `C:\Users\GIUSEPPE\chamba`, nunca desde dentro de `src/`
4. **Giuseppe prefiere archivos completos listos para pegar**, no diffs parciales
5. **Deploy:** `git push` a main → Vercel despliega automáticamente
6. **Tokens FCM iguales en pruebas** = mismo perfil Chrome, no es bug de código
7. **Realtime de Supabase** requiere habilitar tablas en Database → Publications
8. **`main.jsx` usa StrictMode** — puede causar doble montaje en desarrollo

---

## Cómo Retomar una Sesión

1. Escribe: **"Continuamos con Chamba"**
2. Corre en PowerShell: `cd C:\Users\GIUSEPPE\chamba && npm install && npm run dev`
3. Comparte este archivo si Claude no recuerda el contexto
4. Siempre verificar con `git status` qué hay pendiente de subir

---
*Este archivo debe actualizarse al final de cada sesión importante.*
*Guardarlo en la raíz del proyecto como `CHAMBA_CONTEXT.md`*
