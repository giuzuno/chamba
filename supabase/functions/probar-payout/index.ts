import { serve } from 'https://deno.land/std@0.168.0/http/server.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })

  try {
    const supabase = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
    )

    // 1. Solo un administrador puede disparar un payout de prueba. Supabase ya
    //    exige un JWT válido para invocar esta función; aquí además confirmamos
    //    que sea realmente un admin, no cualquier usuario logueado.
    const authHeader = req.headers.get('Authorization') || ''
    const jwt = authHeader.replace('Bearer ', '')
    const { data: userData, error: userError } = await supabase.auth.getUser(jwt)
    if (userError || !userData?.user) {
      return new Response(JSON.stringify({ error: 'No autorizado' }), { status: 401, headers: corsHeaders })
    }

    const { data: perfil } = await supabase
      .from('usuarios').select('es_admin').eq('id', userData.user.id).maybeSingle()
    if (!perfil?.es_admin) {
      return new Response(JSON.stringify({ error: 'Solo un administrador puede hacer esto' }), { status: 403, headers: corsHeaders })
    }

    // 2. Datos del payout de prueba (vienen del botón del Panel de Administrador)
    const { emailDestino, monto } = await req.json()
    if (!emailDestino || !monto) {
      return new Response(JSON.stringify({ error: 'Falta emailDestino o monto' }), { status: 400, headers: corsHeaders })
    }

    // 3. Llamada real a Mercado Pago — usa el access token de producción de
    //    Chamba que ya está guardado como secret (el mismo que usa crear-pago-mp
    //    para cobrar el envío). Nunca se expone al frontend.
    const accessToken = Deno.env.get('MP_ACCESS_TOKEN')!
    const referencia = 'TEST' + Date.now().toString().slice(-8)
    const idempotencyKey = crypto.randomUUID()

    const body = {
      external_reference: referencia,
      description: 'Prueba pago repartidor',
      transactions: [
        {
          type: 'account',
          external_reference: referencia,
          amount: { currency: 'MXN', value: Number(monto) },
          description: 'Prueba pago repartidor',
          account: { email: emailDestino },
        },
      ],
    }

    const resPayout = await fetch('https://api.mercadopago.com/v1/payouts', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
        'X-Idempotency-Key': idempotencyKey,
      },
      body: JSON.stringify(body),
    })

    const data = await resPayout.json().catch(() => null)

    // Queda en los logs de la función por si hay que revisar después sin
    // tener que repetir la prueba.
    console.log('PROBAR_PAYOUT', JSON.stringify({ statusHttp: resPayout.status, data }))

    return new Response(JSON.stringify({ statusHttp: resPayout.status, respuesta: data }), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    })

  } catch (e) {
    const msg = e instanceof Error ? e.message : 'Error interno'
    return new Response(JSON.stringify({ error: msg }), { status: 500, headers: corsHeaders })
  }
})
