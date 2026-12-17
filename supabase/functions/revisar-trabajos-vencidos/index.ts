import { serve } from 'https://deno.land/std@0.168.0/http/server.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

// Se dispara cada 5 min desde un Cron Job de Supabase. Revisa los
// trabajos/viajes publicados que nadie ha aceptado (status = 'publicado')
// y, según el tipo de solicitud:
//
//  "Ahora" (es_ahora = true — el cliente dijo "lo necesito ahora mismo"):
//    - a los 15 min: avisa al cliente que nadie lo ha tomado
//    - a los 30 min: si sigue sin nadie, se cancela solo
//
//  Programados (es_ahora = false — el cliente agendó fecha y hora):
//    - si falta 1 hora o menos para la cita y nadie lo ha tomado: avisa
//    - si llega la hora de la cita y sigue sin nadie: se cancela solo
//
// En cuanto el status deja de ser 'publicado', el trabajo desaparece solo
// de la lista de disponibles de los trabajadores (VistaTrabajador.jsx ya
// filtra por status='publicado'), así que no hace falta tocar nada más
// para que deje de aparecerles.

const PROJECT_ID = 'chamba-72295'
const MIN_AVISO_AHORA = 15
const MIN_CANCELAR_AHORA = 30
const HORAS_AVISO_PROGRAMADO = 1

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
    const supabase = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!)
    const serviceAccount = JSON.parse(Deno.env.get('FIREBASE_SERVICE_ACCOUNT')!)
    const accessToken = await getAccessToken(serviceAccount)
    const ahora = Date.now()

    const { data: trabajos, error } = await supabase
      .from('trabajos')
      .select('id, cliente_id, categoria, creado_en, fecha_cita, hora_cita, es_ahora, aviso_cancelacion_en')
      .eq('status', 'publicado')

    if (error) return new Response(JSON.stringify({ error: error.message }), { status: 500 })

    let avisados = 0
    let cancelados = 0

    for (const trabajo of trabajos || []) {
      if (trabajo.es_ahora) {
        const minutos = (ahora - new Date(trabajo.creado_en).getTime()) / 60000

        if (minutos >= MIN_CANCELAR_AHORA) {
          await supabase.from('trabajos').update({ status: 'cancelado', cancelado_por: 'sistema_tiempo_limite' }).eq('id', trabajo.id)
          cancelados++
          await notificar(supabase, accessToken, trabajo.cliente_id,
            '❌ Solicitud cancelada',
            `Nadie aceptó tu ${trabajo.categoria} a tiempo, así que se canceló automáticamente.`)
        } else if (minutos >= MIN_AVISO_AHORA && !trabajo.aviso_cancelacion_en) {
          await supabase.from('trabajos').update({ aviso_cancelacion_en: new Date().toISOString() }).eq('id', trabajo.id)
          avisados++
          await notificar(supabase, accessToken, trabajo.cliente_id,
            '⏳ Nadie ha tomado tu solicitud',
            `Han pasado 15 minutos y nadie ha aceptado tu ${trabajo.categoria}. Si en 15 minutos más sigue sin nadie, se cancelará automáticamente.`)
        }
      } else {
        if (!trabajo.fecha_cita || !trabajo.hora_cita) continue
        const citaMs = new Date(`${trabajo.fecha_cita}T${trabajo.hora_cita}`).getTime()
        const horasParaCita = (citaMs - ahora) / 3600000

        if (horasParaCita <= 0) {
          await supabase.from('trabajos').update({ status: 'cancelado', cancelado_por: 'sistema_tiempo_limite' }).eq('id', trabajo.id)
          cancelados++
          await notificar(supabase, accessToken, trabajo.cliente_id,
            '❌ Solicitud cancelada',
            `Nadie aceptó tu ${trabajo.categoria} antes de la hora programada, así que se canceló automáticamente.`)
        } else if (horasParaCita <= HORAS_AVISO_PROGRAMADO && !trabajo.aviso_cancelacion_en) {
          await supabase.from('trabajos').update({ aviso_cancelacion_en: new Date().toISOString() }).eq('id', trabajo.id)
          avisados++
          await notificar(supabase, accessToken, trabajo.cliente_id,
            '⏳ Tu cita es en menos de 1 hora',
            `Todavía nadie ha aceptado tu ${trabajo.categoria}. Si nadie la toma antes de la hora, se cancelará automáticamente.`)
        }
      }
    }

    return new Response(JSON.stringify({ ok: true, revisados: (trabajos || []).length, avisados, cancelados }), {
      headers: { 'Content-Type': 'application/json' }
    })

  } catch (e) {
    const msg = e instanceof Error ? e.message : 'Error interno'
    return new Response(JSON.stringify({ error: msg }), { status: 500 })
  }
})
