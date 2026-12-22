import { serve } from 'https://deno.land/std@0.168.0/http/server.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

// ✅ (dic 2026) — tope de deuda acumulada por comisiones de pedidos en
// efectivo, igual que el que ya existe para trabajadores en MetodoPago.jsx.
// Pasado este monto, el negocio ya no puede recibir pedidos en efectivo
// hasta que el dueño la baje con un pago con tarjeta (trabajo o pedido).
const TOPE_DEUDA_EFECTIVO_PEDIDO = 300

// Prepara el cobro de un pedido de chamba-food: valida que el negocio esté
// abierto, y le dice al frontend si puede cobrar con tarjeta (tiene cuenta
// MP conectada) y/o en efectivo (el dueño no superó el tope de deuda de
// comisión pendiente — ver crear-pago-pedido para el cobro real). El MONTO
// FINAL a cobrar NO se calcula ni se confía aquí — eso lo vuelve a calcular
// crear-pago-pedido desde los precios reales en la base de datos, justo
// antes de cobrar, para que el precio nunca pueda quedar desactualizado ni
// manipulado desde el navegador.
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
      .from('negocios').select('id, nombre, usuario_id, mp_account_id, mp_public_key, abierto_ahora').eq('id', negocioId).maybeSingle()

    if (!negocio) return new Response(JSON.stringify({ error: 'Negocio no encontrado' }), { status: 404, headers: corsHeaders })
    if (!negocio.abierto_ahora) return new Response(JSON.stringify({ error: 'Este negocio está cerrado ahorita.' }), { status: 400, headers: corsHeaders })

    const tarjetaDisponible = !!negocio.mp_account_id

    // ✅ (dic 2026) — misma deuda que ya tienen los trabajadores
    // (usuarios.deuda_comision_efectivo) — si el dueño del negocio también
    // toma trabajos sueltos, comparte la misma deuda entre ambos roles, y
    // se recupera con cualquier pago con tarjeta (de un trabajo o de un
    // pedido).
    let efectivoDisponible = false
    if (negocio.usuario_id) {
      const { data: ownerData } = await supabase.from('usuarios').select('deuda_comision_efectivo').eq('id', negocio.usuario_id).maybeSingle()
      const deudaActual = Number(ownerData?.deuda_comision_efectivo) || 0
      efectivoDisponible = deudaActual < TOPE_DEUDA_EFECTIVO_PEDIDO
    }

    if (!tarjetaDisponible && !efectivoDisponible) {
      return new Response(JSON.stringify({ error: 'Este negocio no puede recibir pagos en este momento. Intenta más tarde.' }), { status: 400, headers: corsHeaders })
    }

    let emailCliente = null
    let mpCustomerId = null
    if (clienteId && tarjetaDisponible) {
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
      tarjetaDisponible,
      efectivoDisponible,
      negocioPublicKey: tarjetaDisponible ? negocio.mp_public_key : null,
      negocioToken: tarjetaDisponible ? negocio.mp_account_id : null,
      mpCustomerId,
      emailCliente,
    }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } })

  } catch (e) {
    const msg = e instanceof Error ? e.message : 'Error interno'
    return new Response(JSON.stringify({ error: msg }), { status: 500, headers: corsHeaders })
  }
})
