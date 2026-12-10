import { serve } from 'https://deno.land/std@0.168.0/http/server.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

// Prepara el cobro de un pedido de chamba-food: valida que el negocio
// pueda cobrar (tiene cuenta MP conectada y está abierto) y le regresa al
// frontend lo que necesita para armar el formulario de tarjeta de MP.
// El MONTO FINAL a cobrar NO se calcula ni se confía aquí — eso lo vuelve
// a calcular crear-pago-pedido desde los precios reales en la base de
// datos, justo antes de cobrar, para que el precio nunca pueda quedar
// desactualizado ni manipulado desde el navegador.
serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })

  try {
    const { negocioId, clienteId } = await req.json()
    if (!negocioId) return new Response(JSON.stringify({ error: 'negocioId requerido' }), { status: 400, headers: corsHeaders })

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
    )

    const { data: negocio } = await supabase
      .from('negocios').select('id, nombre, mp_account_id, mp_public_key, abierto_ahora').eq('id', negocioId).maybeSingle()

    if (!negocio) return new Response(JSON.stringify({ error: 'Negocio no encontrado' }), { status: 404, headers: corsHeaders })
    if (!negocio.mp_account_id) return new Response(JSON.stringify({ error: 'Este negocio todavía no conecta su cuenta de Mercado Pago. No podemos procesar el pago.' }), { status: 400, headers: corsHeaders })
    if (!negocio.abierto_ahora) return new Response(JSON.stringify({ error: 'Este negocio está cerrado ahorita.' }), { status: 400, headers: corsHeaders })

    let emailCliente = null
    let mpCustomerId = null
    if (clienteId) {
      const { data: clienteData } = await supabase.from('usuarios').select('email').eq('id', clienteId).maybeSingle()
      emailCliente = clienteData?.email || null
      if (emailCliente) {
        const resSearch = await fetch(`https://api.mercadopago.com/v1/customers/search?email=${encodeURIComponent(emailCliente)}`, {
          headers: { 'Authorization': `Bearer ${negocio.mp_account_id}` },
        })
        const searchData = await resSearch.json()
        mpCustomerId = searchData?.results?.[0]?.id || null
      }
    }

    return new Response(JSON.stringify({
      ok: true,
      negocioNombre: negocio.nombre,
      negocioPublicKey: negocio.mp_public_key,
      negocioToken: negocio.mp_account_id,
      mpCustomerId,
      emailCliente,
    }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } })

  } catch (e) {
    const msg = e instanceof Error ? e.message : 'Error interno'
    return new Response(JSON.stringify({ error: msg }), { status: 500, headers: corsHeaders })
  }
})
