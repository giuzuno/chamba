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
 
    // Buscar a qué trabajo pertenece este pago.
    const { data: trabajo } = await supabase
      .from('trabajos').select('*').eq('mp_payment_id', String(dataId)).maybeSingle()
 
    if (!trabajo) {
      // No es un pago nuestro, o el webhook llegó antes de que crear-pago-mp
      // terminara de guardar mp_payment_id — no hay nada que hacer aquí, la
      // creación del pago no depende de este webhook.
      console.log('MP_WEBHOOK_TRABAJO_NO_ENCONTRADO', JSON.stringify({ dataId }))
      return new Response('ok', { status: 200 })
    }
 
    const { data: trabajador } = await supabase
      .from('usuarios').select('mp_account_id, fcm_token').eq('id', trabajo.trabajador_id).maybeSingle()
    if (!trabajador?.mp_account_id) {
      return new Response('ok', { status: 200 })
    }
 
    // Consultar el estado real y actual del pago directamente en Mercado
    // Pago — nunca confiamos en el contenido de la notificación en sí,
    // solo la usamos como aviso de "algo cambió, ve a fijarte".
    const resPago = await fetch(`https://api.mercadopago.com/v1/payments/${dataId}`, {
      headers: { 'Authorization': `Bearer ${trabajador.mp_account_id}` },
    })
    const pago = await resPago.json()
    if (!resPago.ok || !pago?.status) {
      console.log('MP_WEBHOOK_ERROR_CONSULTANDO_PAGO', JSON.stringify({ dataId, pago }))
      return new Response('error consultando el pago', { status: 500 })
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
    }
 
    if (nuevoPagoStatus) {
      await supabase.from('trabajos').update({ pago_status: nuevoPagoStatus }).eq('id', trabajo.id)
 
      // Avisar al trabajador — estos dos casos cambian su dinero sin que
      // haya hecho nada en la app, vale la pena que se entere.
      if (trabajador.fcm_token) {
        const mensajes: Record<string, { titulo: string; cuerpo: string }> = {
          reembolsado: { titulo: '⚠️ Una retención de pago venció', cuerpo: 'El pago de un trabajo se devolvió al cliente porque venció el plazo de retención de Mercado Pago sin liberarse.' },
          contracargo: { titulo: '⚠️ Contracargo en un pago', cuerpo: 'El banco del cliente reclamó un pago que ya te había sido liberado. Revisa el trabajo — puede necesitar tu respuesta.' },
        }
        const m = mensajes[nuevoPagoStatus]
        if (m) {
          await supabase.functions.invoke('enviar-notificacion', {
            body: { token: trabajador.fcm_token, titulo: m.titulo, cuerpo: m.cuerpo }
          })
        }
      }
    }
 
    return new Response('ok', { status: 200 })
 
  } catch (e) {
    const msg = e instanceof Error ? e.message : 'Error interno'
    console.log('MP_WEBHOOK_ERROR', msg)
    return new Response(msg, { status: 500 })
  }
})
 