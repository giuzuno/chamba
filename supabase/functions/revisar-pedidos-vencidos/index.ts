import { serve } from 'https://deno.land/std@0.168.0/http/server.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

// Se dispara cada 5 min desde un Cron Job de Supabase. Revisa los pedidos
// de chamba-food que siguen en 'pendiente' (el negocio todavía no los ha
// aceptado) y, según cuánto tiempo lleven desde que se pagaron:
//
//   - a los 45 min: avisa al cliente que falta poco para que se cancele
//   - a los 60 min: cancela y reembolsa automático — reusa exactamente la
//     misma función/lógica de reembolso que usan cliente y negocio
//     (cancelar-pedido, con canceladoPor: 'sistema'), y avisa tanto al
//     cliente (ya reembolsado) como al negocio (se le venció el tiempo).
//
// No se avisa ni se cancela nada relacionado con un repartidor aquí: un
// pedido en 'pendiente' todavía no llegó a 'listo_recoger', así que nunca
// hay un repartidor asignado en este punto.

const PROJECT_ID = 'chamba-72295'
const MIN_AVISO = 45
const MIN_CANCELAR = 60

async function getAccessToken(serviceAccount: any): Promise<string> {
  const header = { alg: 'RS256', typ: 'JWT' }
  const now = Math.floor(Date.now() / 1000)
  const claim = {
    iss: serviceAccount.client_email,
    scope: 'https://www.googleapis.com/auth/firebase.messaging',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now, exp: now + 3600,
  }
  const encode = (obj: any) => btoa(JSON.stringify(obj)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  const headerB64 = encode(header)
  const claimB64 = encode(claim)
  const signingInput = `${headerB64}.${claimB64}`
  const pemContents = serviceAccount.private_key.replace('-----BEGIN PRIVATE KEY-----', '').replace('-----END PRIVATE KEY-----', '').replace(/\s/g, '')
  const binaryKey = Uint8Array.from(atob(pemContents), c => c.charCodeAt(0))
  const cryptoKey = await crypto.subtle.importKey('pkcs8', binaryKey.buffer, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign'])
  const signatureBuffer = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', cryptoKey, new TextEncoder().encode(signingInput))
  const signatureB64 = btoa(String.fromCharCode(...new Uint8Array(signatureBuffer))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  const jwt = `${signingInput}.${signatureB64}`
  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=${jwt}`,
  })
  const tokenData = await tokenRes.json()
  return tokenData.access_token
}

async function enviarPush(fcmToken: string | null | undefined, titulo: string, cuerpo: string, accessToken: string) {
  if (!fcmToken) return
  await fetch(`https://fcm.googleapis.com/v1/projects/${PROJECT_ID}/messages:send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${accessToken}` },
    body: JSON.stringify({
      message: {
        token: fcmToken,
        notification: { title: titulo, body: cuerpo },
        webpush: { notification: { icon: 'https://chamba-delta.vercel.app/icons/icon-192x192.png' }, fcm_options: { link: 'https://chamba-delta.vercel.app' } },
        android: { notification: { channel_id: 'trabajos_chamba', sound: 'chamba_notif' } },
      }
    })
  })
}

async function notificar(supabase: any, accessToken: string, usuarioId: string | null | undefined, titulo: string, cuerpo: string) {
  if (!usuarioId) return
  await supabase.from('notificaciones').insert({ usuario_id: usuarioId, titulo, cuerpo, tipo: 'general' })
  const { data: usuario } = await supabase.from('usuarios').select('fcm_token').eq('id', usuarioId).maybeSingle()
  if (usuario?.fcm_token) await enviarPush(usuario.fcm_token, titulo, cuerpo, accessToken)
}

serve(async (_req) => {
  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL')!
    const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
    const supabase = createClient(supabaseUrl, serviceRoleKey)
    const serviceAccount = JSON.parse(Deno.env.get('FIREBASE_SERVICE_ACCOUNT')!)
    const accessToken = await getAccessToken(serviceAccount)

    const ahora = Date.now()

    const { data: pedidos, error } = await supabase
      .from('pedidos')
      .select('id, cliente_id, negocio_id, creado_en, aviso_vencimiento_en, negocios(nombre, usuario_id)')
      .eq('status', 'pendiente')
      .eq('pago_status', 'pagado')

    if (error) return new Response(JSON.stringify({ error: error.message }), { status: 500 })

    let avisados = 0
    let cancelados = 0

    for (const pedido of pedidos || []) {
      const minutos = (ahora - new Date(pedido.creado_en).getTime()) / 60000

      if (minutos >= MIN_CANCELAR) {
        const resCancel = await fetch(`${supabaseUrl}/functions/v1/cancelar-pedido`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${serviceRoleKey}`,
          },
          body: JSON.stringify({ pedidoId: pedido.id, canceladoPor: 'sistema', motivo: 'tiempo_limite_1h' }),
        })
        const dataCancel = await resCancel.json()

        if (dataCancel?.ok) {
          cancelados++
          await notificar(supabase, accessToken, pedido.cliente_id,
            '❌ Pedido cancelado y reembolsado',
            'El negocio no respondió a tiempo (1 hora). Ya se te devolvió tu dinero completo.')
          await notificar(supabase, accessToken, pedido.negocios?.usuario_id,
            '⏰ Se venció tu tiempo para aceptar un pedido',
            `Un pedido de "${pedido.negocios?.nombre || 'tu negocio'}" se canceló automáticamente porque no lo aceptaste en 1 hora. Revisa tus pedidos más seguido para no perder ventas.`)
        } else {
          console.error('AUTO_CANCELAR_PEDIDO_FALLO', JSON.stringify({ pedidoId: pedido.id, error: dataCancel?.error }))
        }
      } else if (minutos >= MIN_AVISO && !pedido.aviso_vencimiento_en) {
        await supabase.from('pedidos').update({ aviso_vencimiento_en: new Date().toISOString() }).eq('id', pedido.id)
        await notificar(supabase, accessToken, pedido.cliente_id,
          '⏰ Tu pedido sigue esperando',
          'El negocio todavía no ha confirmado tu pedido. Si no responde en 15 minutos más, se cancelará automáticamente y se te reembolsará todo.')
        avisados++
      }
    }

    return new Response(JSON.stringify({ ok: true, revisados: (pedidos || []).length, avisados, cancelados }), {
      headers: { 'Content-Type': 'application/json' }
    })

  } catch (e) {
    const msg = e instanceof Error ? e.message : 'Error interno'
    return new Response(JSON.stringify({ error: msg }), { status: 500 })
  }
})
