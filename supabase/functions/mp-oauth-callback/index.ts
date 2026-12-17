import { serve } from 'https://deno.land/std@0.168.0/http/server.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
 
const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}
 
serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })
 
  try {
    const { code, trabajadorId } = await req.json()
    if (!code || !trabajadorId) return new Response(JSON.stringify({ error: 'Parámetros inválidos' }), { status: 400, headers: corsHeaders })
 
    // trabajadorId en realidad es el "state" que mandó MP: puede ser el id
    // pelón de un trabajador (flujo de siempre) o venir prefijado con
    // "negocio:" si el que conectó su cuenta fue un negocio.
    let tabla = 'usuarios'
    let idReal = trabajadorId
    if (typeof trabajadorId === 'string' && trabajadorId.startsWith('negocio:')) {
      tabla = 'negocios'
      idReal = trabajadorId.slice('negocio:'.length)
    }
 
    // 🔒 Verificar que quien hace esta peticion es realmente el dueno del
    // trabajadorId/negocioId que viene en el body. Antes esto no se
    // verificaba: cualquiera podia mandar un trabajadorId ajeno para que SU
    // PROPIA cuenta de Mercado Pago quedara conectada al perfil de otra
    // persona, y que los pagos de sus trabajos le empezaran a llegar a el.
    const authHeader = req.headers.get('Authorization') || req.headers.get('authorization')
    if (!authHeader) {
      return new Response(JSON.stringify({ error: 'No autorizado' }), { status: 401, headers: corsHeaders })
    }
    const supabaseAuth = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_ANON_KEY')!,
      { global: { headers: { Authorization: authHeader } } }
    )
    const { data: { user }, error: authError } = await supabaseAuth.auth.getUser()
    if (authError || !user) {
      return new Response(JSON.stringify({ error: 'Token invalido' }), { status: 401, headers: corsHeaders })
    }
 
    if (tabla === 'usuarios') {
      if (idReal !== user.id) {
        return new Response(JSON.stringify({ error: 'No puedes conectar Mercado Pago a la cuenta de otra persona' }), { status: 403, headers: corsHeaders })
      }
    } else {
      // tabla === 'negocios' -- verificar que el negocio sea de este usuario
      const { data: negocioDueno } = await supabaseAuth.from('negocios').select('id').eq('id', idReal).eq('usuario_id', user.id).maybeSingle()
      if (!negocioDueno) {
        return new Response(JSON.stringify({ error: 'No puedes conectar Mercado Pago al negocio de otra persona' }), { status: 403, headers: corsHeaders })
      }
    }
 
    const clientId = Deno.env.get('MP_CLIENT_ID')!
    const clientSecret = Deno.env.get('MP_CLIENT_SECRET')!
    const redirectUri = 'https://chamba-delta.vercel.app/mp-callback'
 
    // 1. Intercambiar code por access_token de la cuenta (trabajador o negocio)
    const res = await fetch('https://api.mercadopago.com/oauth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: clientId,
        client_secret: clientSecret,
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
      }),
    })
 
    const tokenData = await res.json()
 
    if (!tokenData.access_token) {
      return new Response(JSON.stringify({ error: 'No se pudo obtener el token de MP', detalle: tokenData }), { status: 400, headers: corsHeaders })
    }
 
    // 2. Guardar el access_token en la tabla correcta
    const supabase = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
    )
 
    await supabase.from(tabla).update({
      mp_account_id: tokenData.access_token,
      mp_public_key: tokenData.public_key || null,
    }).eq('id', idReal)
 
    return new Response(JSON.stringify({ ok: true }), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    })
 
  } catch (e) {
    const msg = e instanceof Error ? e.message : 'Error interno'
    return new Response(JSON.stringify({ error: msg }), { status: 500, headers: corsHeaders })
  }
})