import { serve } from 'https://deno.land/std@0.168.0/http/server.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

// Cancela un pedido de chamba-food YA PAGADO y hace el reembolso real en
// Mercado Pago. Tres casos válidos:
//  - canceladoPor: 'cliente' — solo si el pedido sigue en 'pendiente'
//    (el negocio todavía no le dio "Aceptar pedido").
//  - canceladoPor: 'negocio' — mientras el negocio todavía lo puede
//    rechazar, hasta antes de 'listo_recoger' (pendiente, confirmado_negocio
//    o preparando).
//  - canceladoPor: 'sistema' — cancelación automática por tiempo límite
//    (ver revisar-pedidos-vencidos), llamada por un Cron Job, no por el
//    cliente ni el negocio. Solo mientras siga en 'pendiente' — igual que
//    el caso de 'cliente', porque la regla es: si el negocio ya lo aceptó,
//    ya no se cancela solo por tiempo.
serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })

  try {
    const { pedidoId, canceladoPor, motivo } = await req.json()
    if (!pedidoId || !['cliente', 'negocio', 'sistema'].includes(canceladoPor)) {
      return new Response(JSON.stringify({ error: 'Datos inválidos' }), { status: 400, headers: corsHeaders })
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
    )

    const { data: pedido } = await supabase.from('pedidos').select('*').eq('id', pedidoId).maybeSingle()
    if (!pedido) return new Response(JSON.stringify({ error: 'Pedido no encontrado' }), { status: 404, headers: corsHeaders })
    if (pedido.status === 'cancelado') return new Response(JSON.stringify({ error: 'Este pedido ya estaba cancelado' }), { status: 400, headers: corsHeaders })
    if (pedido.pago_status !== 'pagado') return new Response(JSON.stringify({ error: 'Este pedido no tiene un pago cobrado para reembolsar' }), { status: 400, headers: corsHeaders })

    const statusCancelablesCliente = ['pendiente']
    const statusCancelablesNegocio = ['pendiente', 'confirmado_negocio', 'preparando']
    const statusCancelablesSistema = ['pendiente']
    const permitido = canceladoPor === 'cliente'
      ? statusCancelablesCliente.includes(pedido.status)
      : canceladoPor === 'negocio'
        ? statusCancelablesNegocio.includes(pedido.status)
        : statusCancelablesSistema.includes(pedido.status)

    if (!permitido) {
      return new Response(JSON.stringify({
        error: canceladoPor === 'cliente'
          ? 'Ya no puedes cancelar este pedido — el negocio ya lo aceptó.'
          : canceladoPor === 'negocio'
            ? 'Ya no se puede rechazar — el pedido está demasiado avanzado.'
            : 'Ya no se puede cancelar por tiempo — el negocio ya lo aceptó.',
      }), { status: 400, headers: corsHeaders })
    }

    // Reembolso real en Mercado Pago — usando la cuenta del negocio, que
    // es quien recibió el pago original.
    const { data: negocio } = await supabase.from('negocios').select('mp_account_id').eq('id', pedido.negocio_id).maybeSingle()
    if (!negocio?.mp_account_id) {
      return new Response(JSON.stringify({ error: 'No se encontró la cuenta de Mercado Pago del negocio para reembolsar' }), { status: 400, headers: corsHeaders })
    }

    const resReembolso = await fetch(`https://api.mercadopago.com/v1/payments/${pedido.mp_payment_id}/refunds`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${negocio.mp_account_id}`,
        'Content-Type': 'application/json',
        'X-Idempotency-Key': `chamba-food-refund-${pedidoId}`,
      },
      body: JSON.stringify({}),
    })
    const reembolso = await resReembolso.json()
    console.log('Respuesta reembolso MP:', JSON.stringify(reembolso))

    if (!resReembolso.ok) {
      return new Response(JSON.stringify({
        error: reembolso?.message || 'Mercado Pago rechazó el reembolso',
        debug: reembolso,
      }), { status: 400, headers: corsHeaders })
    }

    // Actualizar el pedido y, si aplica, el viaje de entrega
    await supabase.from('pedidos').update({
      status: 'cancelado',
      pago_status: 'reembolsado',
      cancelado_por: canceladoPor,
    }).eq('id', pedidoId)

    if (pedido.viaje_entrega_id) {
      await supabase.from('viajes_entrega').update({
        status: 'cancelado',
        pago_status: 'reembolsado',
      }).eq('id', pedido.viaje_entrega_id)
    }

    return new Response(JSON.stringify({ ok: true, motivo: motivo || null }), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    })

  } catch (e) {
    const msg = e instanceof Error ? e.message : 'Error interno'
    return new Response(JSON.stringify({ error: msg }), { status: 500, headers: corsHeaders })
  }
})
