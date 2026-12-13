import { serve } from 'https://deno.land/std@0.168.0/http/server.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

// El cliente confirma que ya recibió su pedido (la foto de a quién se le
// entregó y su nombre ya quedaron guardados por el negocio/repartidor al
// marcar el pedido como 'entregado' — ver PanelNegocio.jsx/PanelRepartidor.jsx).
//
// IMPORTANTE — estado actual: los pedidos de chamba-food se cobran con
// capture:true (inmediato) desde que se crean — el dinero del negocio ya
// se repartió en el momento del cobro, no hay nada "retenido" que soltar
// todavía. Por ahora esta función solo registra `liberado_en` como
// comprobante/auditoría de que el cliente confirmó la entrega (o de que
// pasaron los 15 minutos del cron automático). Si más adelante se decide
// replicar para pedidos el mismo patrón de retención real que ya usa
// crear-pago-mp para trabajos (capture:false solo con tarjeta de crédito,
// detectando el tipo de tarjeta antes de cobrar), aquí mismo se agregaría
// la llamada real a Mercado Pago para capturar el pago retenido.
serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })

  try {
    const { pedidoId, clienteId } = await req.json()
    if (!pedidoId || !clienteId) {
      return new Response(JSON.stringify({ error: 'Datos inválidos' }), { status: 400, headers: corsHeaders })
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
    )

    const { data: pedido } = await supabase.from('pedidos').select('*').eq('id', pedidoId).maybeSingle()
    if (!pedido) return new Response(JSON.stringify({ error: 'Pedido no encontrado' }), { status: 404, headers: corsHeaders })
    if (pedido.cliente_id !== clienteId) {
      return new Response(JSON.stringify({ error: 'Este pedido no te pertenece' }), { status: 403, headers: corsHeaders })
    }
    if (pedido.status !== 'entregado') {
      return new Response(JSON.stringify({ error: 'Este pedido todavía no está marcado como entregado' }), { status: 400, headers: corsHeaders })
    }
    if (pedido.liberado_en) {
      return new Response(JSON.stringify({ ok: true, yaLiberado: true }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
    }

    await supabase.from('pedidos').update({ liberado_en: new Date().toISOString() }).eq('id', pedidoId)

    return new Response(JSON.stringify({ ok: true }), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    })

  } catch (e) {
    const msg = e instanceof Error ? e.message : 'Error interno'
    return new Response(JSON.stringify({ error: msg }), { status: 500, headers: corsHeaders })
  }
})
