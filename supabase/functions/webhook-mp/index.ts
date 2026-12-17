import { serve } from 'https://deno.land/std@0.168.0/http/server.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

// ───────────────────────────────────────────────────────────────────────────
// webhook-mp: recibe las notificaciones que Mercado Pago manda por su cuenta
// (no como respuesta a algo que Chamba pidió) cuando el estado real de un
// pago cambia después de creado. Los casos que nos interesan, porque Chamba
// no se entera de ellos por ningún otro lado:
//
//   1. La retención (capture:false) se vence sola a los 5-7 días si nadie la
//      capturó ni canceló — Mercado Pago la cancela automáticamente y el
//      dinero vuelve al cliente. Si eso pasa, en Chamba el trabajo se queda
//      con pago_status:'pagado' para siempre, como si el dinero siguiera
//      retenido, cuando en realidad ya no hay nada retenido.
//   2. Un reembolso o cancelación hecho manualmente desde el dashboard de
//      Mercado Pago (no desde cancelar-pago de Chamba).
//   3. Un contracargo (charged_back) — el banco del cliente le devolvió el
//      dinero después de que Chamba ya lo había liberado al trabajador. Esto
//      necesita atención humana sí o sí.
//   4. ✅ NUEVO (dic 2026) — Mercado Pago aprueba el pago al momento
//      (status: 'approved') pero el banco del cliente, en una revisión de
//      riesgo asíncrona (común con tarjetas de débito en México), lo
//      termina rechazando un rato después. Chamba ya había marcado el
//      trabajo como 'pagado' (o incluso 'liberado'/'completado' si todo
//      pasó muy rápido) sin que el dinero se haya cobrado de verdad nunca
//      — esto fue justo lo que le pasó a Giuseppe con un viaje de $96:
//      Mercado Pago mandó un correo de "pago rechazado" con el mismo
//      mp_payment_id, pero como este webhook no sabía reaccionar a
//      pago.status === 'rejected' después de haber estado aprobado, el
//      trabajo se quedó para siempre como si el cobro hubiera sido exitoso.
//
// Ver la nota de seguridad de la firma más abajo: sin validar x-signature,
// cualquiera podría mandar un POST fingiendo ser Mercado Pago y marcar
// trabajos como reembolsados a su antojo.
// ───────────────────────────────────────────────────────────────────────────

async function hmacSha256Hex(secret: string, mensaje: string): Promise<string> {
  const enc = new TextEncoder()
  const key = await crypto.subtle.importKey(
    'raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  )
  const firma = await crypto.subtle.sign('HMAC', key, enc.encode(mensaje))
  return Array.from(new Uint8Array(firma)).map(b => b.toString(16).padStart(2, '0')).join('')
}

function igualesTiempoConstante(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

function parseXSignature(header: string): { ts: string; v1: string } | null {
  const mapa: Record<string, string> = {}
  for (const parte of header.split(',')) {
    const i = parte.indexOf('=')
    if (i === -1) continue
    mapa[parte.slice(0, i).trim()] = parte.slice(i + 1).trim()
  }
  if (!mapa.ts || !mapa.v1) return null
  return { ts: mapa.ts, v1: mapa.v1 }
}

async function enviarPush(supabase: any, token: string | null | undefined, titulo: string, cuerpo: string) {
  if (!token) return
  await supabase.functions.invoke('enviar-notificacion', { body: { token, titulo, cuerpo } })
}

async function procesarTrabajo(supabase: any, trabajo: any, dataId: string) {
  const { data: trabajador } = await supabase
    .from('usuarios').select('mp_account_id, fcm_token').eq('id', trabajo.trabajador_id).maybeSingle()
  if (!trabajador?.mp_account_id) return

  // Consultar el estado real y actual del pago directamente en Mercado
  // Pago — nunca confiamos en el contenido de la notificación en sí,
  // solo la usamos como aviso de "algo cambió, ve a fijarte".
  const resPago = await fetch(`https://api.mercadopago.com/v1/payments/${dataId}`, {
    headers: { 'Authorization': `Bearer ${trabajador.mp_account_id}` },
  })
  const pago = await resPago.json()
  if (!resPago.ok || !pago?.status) {
    console.log('MP_WEBHOOK_ERROR_CONSULTANDO_PAGO', JSON.stringify({ dataId, pago }))
    return
  }

  console.log('MP_WEBHOOK_ESTADO', JSON.stringify({ trabajoId: trabajo.id, dataId, mpStatus: pago.status, pagoStatusActual: trabajo.pago_status }))

  let nuevoPagoStatus: string | null = null

  if (pago.status === 'cancelled' && trabajo.pago_status === 'pagado') {
    // La retención se venció sola (o se canceló fuera de Chamba) sin que
    // liberar-pago ni cancelar-pago hicieran nada — el dinero ya volvió
    // al cliente del lado de Mercado Pago.
    nuevoPagoStatus = 'reembolsado'
  } else if (pago.status === 'refunded' && trabajo.pago_status !== 'reembolsado') {
    nuevoPagoStatus = 'reembolsado'
  } else if (pago.status === 'charged_back' && trabajo.pago_status !== 'contracargo') {
    nuevoPagoStatus = 'contracargo'
  } else if (pago.status === 'rejected' && ['pagado', 'liberado'].includes(trabajo.pago_status) ) {
    // ✅ NUEVO — Chamba pensaba que este pago estaba bien (pagado, incluso
    // ya liberado al trabajador), pero Mercado Pago lo terminó rechazando
    // después de haberlo aprobado al momento. El dinero nunca se cobró de
    // verdad. Esto necesita seguimiento humano: si el trabajo ya se marcó
    // como completado, el trabajador puede creer que ya le pagaron.
    nuevoPagoStatus = 'rechazado'
  }

  if (nuevoPagoStatus) {
    await supabase.from('trabajos').update({ pago_status: nuevoPagoStatus }).eq('id', trabajo.id)

    // Avisar al trabajador — estos casos cambian su dinero sin que
    // haya hecho nada en la app, vale la pena que se entere.
    const mensajesTrabajador: Record<string, { titulo: string; cuerpo: string }> = {
      reembolsado: { titulo: '⚠️ Una retención de pago venció', cuerpo: 'El pago de un trabajo se devolvió al cliente porque venció el plazo de retención de Mercado Pago sin liberarse.' },
      contracargo: { titulo: '⚠️ Contracargo en un pago', cuerpo: 'El banco del cliente reclamó un pago que ya te había sido liberado. Revisa el trabajo — puede necesitar tu respuesta.' },
      rechazado: { titulo: '⚠️ Un pago fue rechazado después de todo', cuerpo: 'Mercado Pago rechazó un pago que parecía aprobado, aunque el trabajo ya se haya marcado como completado. Es posible que no recibas ese dinero por este medio — contacta a soporte para resolverlo.' },
    }
    const mTrabajador = mensajesTrabajador[nuevoPagoStatus]
    if (mTrabajador) await enviarPush(supabase, trabajador.fcm_token, mTrabajador.titulo, mTrabajador.cuerpo)

    // ✅ NUEVO — en el caso de 'rechazado' también avisamos al cliente: a
    // diferencia de reembolsado/contracargo (donde el cliente ya sabe que
    // hubo un cargo), aquí lo importante es que NO se le hizo ningún cargo
    // real, aunque el trabajo quede marcado como completado en su historial.
    if (nuevoPagoStatus === 'rechazado') {
      const { data: cliente } = await supabase
        .from('usuarios').select('fcm_token').eq('id', trabajo.cliente_id).maybeSingle()
      await enviarPush(supabase, cliente?.fcm_token,
        '⚠️ Tu pago no se cobró',
        'Mercado Pago rechazó el cobro de un trabajo después de haberlo aprobado — no se te hizo ningún cargo. El trabajo puede seguir apareciendo como completado; contáctanos si tienes dudas.')
    }
  }
}

// ── Pedidos de chamba-food ──
// A diferencia de los trabajos (donde Mercado Pago contesta "approved" o
// "rejected" al toque), un cobro de pedido a veces contesta primero algo
// que NO es "rejected" (p. ej. "in_process", típico en revisión de riesgo
// con tarjetas de débito o cuando quien paga y quien recibe están
// relacionados) — crear-pago-pedido entonces deja pasar el pedido como
// pagado, el negocio lo acepta y lo prepara, y el rechazo de verdad llega
// un rato después SOLO por este webhook. Sin este bloque, ese rechazo
// tardío nunca se reflejaba en la tabla `pedidos`.
async function procesarPedido(supabase: any, pedido: any, dataId: string) {
  const { data: negocio } = await supabase
    .from('negocios').select('mp_account_id, usuario_id').eq('id', pedido.negocio_id).maybeSingle()
  if (!negocio?.mp_account_id) return

  const resPago = await fetch(`https://api.mercadopago.com/v1/payments/${dataId}`, {
    headers: { 'Authorization': `Bearer ${negocio.mp_account_id}` },
  })
  const pago = await resPago.json()
  if (!resPago.ok || !pago?.status) {
    console.log('MP_WEBHOOK_ERROR_CONSULTANDO_PAGO_PEDIDO', JSON.stringify({ dataId, pago }))
    return
  }

  console.log('MP_WEBHOOK_ESTADO_PEDIDO', JSON.stringify({ pedidoId: pedido.id, dataId, mpStatus: pago.status, pagoStatusActual: pedido.pago_status }))

  // Si ya sabíamos que no estaba pagado, o el estado real sigue siendo
  // bueno, no hay nada que corregir.
  const statusMalos = ['rejected', 'cancelled', 'refunded', 'charged_back']
  if (pedido.pago_status !== 'pagado' || !statusMalos.includes(pago.status)) return

  await supabase.from('pedidos').update({
    pago_status: 'reembolsado',
    // No tocar un pedido que ya se entregó o que ya estaba cancelado.
    ...(['cancelado', 'entregado'].includes(pedido.status) ? {} : { status: 'cancelado' }),
  }).eq('id', pedido.id)

  if (pedido.viaje_entrega_id) {
    const { data: viaje } = await supabase.from('viajes_entrega').select('status').eq('id', pedido.viaje_entrega_id).maybeSingle()
    if (viaje && !['cancelado', 'entregado'].includes(viaje.status)) {
      await supabase.from('viajes_entrega').update({ status: 'cancelado' }).eq('id', pedido.viaje_entrega_id)
    }
  }

  const [{ data: cliente }, { data: usuarioNegocio }] = await Promise.all([
    supabase.from('usuarios').select('fcm_token').eq('id', pedido.cliente_id).maybeSingle(),
    supabase.from('usuarios').select('fcm_token').eq('id', negocio.usuario_id).maybeSingle(),
  ])

  const huboCargo = pago.status !== 'rejected'
  await enviarPush(supabase, cliente?.fcm_token,
    '⚠️ Tu pedido se canceló',
    huboCargo
      ? 'Mercado Pago revirtió tu pago después de haberlo aceptado, así que cancelamos tu pedido. Si alcanzaron a cobrarte, el dinero regresa solo a tu tarjeta.'
      : 'Mercado Pago no confirmó tu pago, así que cancelamos tu pedido. No se te hizo ningún cargo.')

  await enviarPush(supabase, usuarioNegocio?.fcm_token,
    '⚠️ Pedido cancelado — pago no confirmado',
    'Un pedido que parecía pagado se canceló porque Mercado Pago no confirmó el pago (o lo revirtió después). Si ya lo estabas preparando, no hace falta entregarlo.')
}

// ── Cobro del envío (cuenta de Chamba) ──
// Mismo caso que procesarPedido, pero para el segundo cobro (el del
// envío, que va directo a la cuenta de Chamba, no a la del negocio).
async function procesarEnvio(supabase: any, viaje: any, dataId: string) {
  const tokenChamba = Deno.env.get('MP_ACCESS_TOKEN')
  if (!tokenChamba) return

  const resPago = await fetch(`https://api.mercadopago.com/v1/payments/${dataId}`, {
    headers: { 'Authorization': `Bearer ${tokenChamba}` },
  })
  const pago = await resPago.json()
  if (!resPago.ok || !pago?.status) {
    console.log('MP_WEBHOOK_ERROR_CONSULTANDO_PAGO_ENVIO', JSON.stringify({ dataId, pago }))
    return
  }

  console.log('MP_WEBHOOK_ESTADO_ENVIO', JSON.stringify({ viajeId: viaje.id, dataId, mpStatus: pago.status, pagoStatusActual: viaje.envio_pago_status }))

  const statusMalos = ['rejected', 'cancelled', 'refunded', 'charged_back']
  if (viaje.envio_pago_status !== 'pagado' || !statusMalos.includes(pago.status)) return

  // No cancelamos el viaje de entrega por esto solo (el negocio ya cobró
  // su parte y la comida se sigue entregando) — solo dejamos registrado
  // que el cobro del envío falló, para dar seguimiento manual antes de
  // incluirlo en la próxima liquidación de repartidores.
  await supabase.from('viajes_entrega').update({ envio_pago_status: 'fallido' }).eq('id', viaje.id)
  console.log('MP_WEBHOOK_ENVIO_MARCADO_FALLIDO', JSON.stringify({ viajeId: viaje.id, dataId }))
}

serve(async (req) => {
  if (req.method !== 'POST') {
    return new Response('Method not allowed', { status: 405 })
  }

  try {
    const url = new URL(req.url)
    const rawBody = await req.text()
    let body: Record<string, unknown> = {}
    try { body = JSON.parse(rawBody) } catch { /* body vacío o no-JSON, seguimos */ }

    // Mercado Pago manda el id del recurso tanto en el query string
    // (?data.id=...) como dentro del JSON (data.id) — usamos el que esté
    // disponible, priorizando el query string porque es el que se usa para
    // construir la firma.
    const dataId = url.searchParams.get('data.id')
      || url.searchParams.get('id')
      || (body?.data as Record<string, unknown>)?.id as string | undefined
      || ''

    const tipo = (url.searchParams.get('type') || body?.type || '') as string

    // ── Validar la firma (x-signature / x-request-id) ──
    // Sin esto, cualquiera con la URL podría mandar notificaciones falsas.
    const secreto = Deno.env.get('MP_WEBHOOK_SECRET')
    const xSignature = req.headers.get('x-signature') || ''
    const xRequestId = req.headers.get('x-request-id') || ''

    if (secreto) {
      const parsed = parseXSignature(xSignature)
      if (!parsed || !dataId) {
        console.log('MP_WEBHOOK_FIRMA_INVALIDA', JSON.stringify({ motivo: 'faltan datos para validar', xSignature, xRequestId, dataId }))
        return new Response('Firma inválida', { status: 401 })
      }
      const manifest = `id:${dataId.toLowerCase()};request-id:${xRequestId};ts:${parsed.ts};`
      const esperado = await hmacSha256Hex(secreto, manifest)
      if (!igualesTiempoConstante(esperado, parsed.v1)) {
        console.log('MP_WEBHOOK_FIRMA_INVALIDA', JSON.stringify({ motivo: 'hmac no coincide', dataId }))
        return new Response('Firma inválida', { status: 401 })
      }
    } else {
      // Todavía no se configuró MP_WEBHOOK_SECRET (falta correr
      // `supabase secrets set MP_WEBHOOK_SECRET=...` con el secreto que
      // genera el dashboard de Mercado Pago al guardar la URL). Mientras
      // tanto no podemos validar el origen — lo dejamos pasar pero queda
      // registrado en los logs para que sea obvio que falta ese paso.
      console.log('MP_WEBHOOK_SIN_SECRETO_CONFIGURADO', JSON.stringify({ dataId, tipo }))
    }

    // Solo nos interesan las notificaciones de pagos.
    if (tipo !== 'payment' || !dataId) {
      return new Response('ok', { status: 200 })
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
    )

    // Buscar a qué trabajo o pedido pertenece este pago — probamos las dos
    // tablas porque mp_payment_id puede vivir en cualquiera de ellas.
    const { data: trabajo } = await supabase
      .from('trabajos').select('*').eq('mp_payment_id', String(dataId)).maybeSingle()

    if (trabajo) {
      await procesarTrabajo(supabase, trabajo, dataId)
      return new Response('ok', { status: 200 })
    }

    const { data: pedido } = await supabase
      .from('pedidos').select('*').eq('mp_payment_id', String(dataId)).maybeSingle()

    if (pedido) {
      await procesarPedido(supabase, pedido, dataId)
      return new Response('ok', { status: 200 })
    }

    const { data: viaje } = await supabase
      .from('viajes_entrega').select('*').eq('envio_mp_payment_id', String(dataId)).maybeSingle()

    if (viaje) {
      await procesarEnvio(supabase, viaje, dataId)
      return new Response('ok', { status: 200 })
    }

    // No es un pago nuestro, o el webhook llegó antes de que la función que
    // cobra terminara de guardar el mp_payment_id — no hay nada que hacer
    // aquí, la creación del pago no depende de este webhook.
    console.log('MP_WEBHOOK_PAGO_NO_ENCONTRADO', JSON.stringify({ dataId }))
    return new Response('ok', { status: 200 })

  } catch (e) {
    const msg = e instanceof Error ? e.message : 'Error interno'
    console.log('MP_WEBHOOK_ERROR', msg)
    return new Response(msg, { status: 500 })
  }
})
