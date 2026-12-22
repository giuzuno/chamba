import { serve } from 'https://deno.land/std@0.168.0/http/server.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })

  try {
    const { trabajoId } = await req.json()
    if (!trabajoId) return new Response(JSON.stringify({ error: 'trabajoId requerido' }), { status: 400, headers: corsHeaders })

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
    )

    // 1. Obtener el trabajo
    const { data: trabajo } = await supabase
      .from('trabajos').select('*').eq('id', trabajoId).maybeSingle()
    if (!trabajo) return new Response(JSON.stringify({ error: 'Trabajo no encontrado' }), { status: 404, headers: corsHeaders })
    if (trabajo.pago_status === 'liberado') return new Response(JSON.stringify({ error: 'El pago ya fue liberado' }), { status: 400, headers: corsHeaders })

    // ✅ pago en efectivo: no hay nada que hacer con Mercado Pago (el cliente le
    // paga directo al trabajador en persona). Lo único que hace Chamba es anotar
    // la comisión que no se pudo cobrar, para recuperarla después en los próximos
    // pagos con tarjeta de este mismo trabajador (ver crear-pago-mp).
    if (trabajo.metodo_pago === 'efectivo') {
      const monto = Number(trabajo.precio_acordado || trabajo.presupuesto) || 0
      const comision = Math.round(monto * 0.12 * 100) / 100

      const { data: trabajadorUsuario } = await supabase
        .from('usuarios').select('deuda_comision_efectivo').eq('id', trabajo.trabajador_id).maybeSingle()
      const deudaActual = Number(trabajadorUsuario?.deuda_comision_efectivo) || 0

      await supabase.from('usuarios').update({
        deuda_comision_efectivo: Math.round((deudaActual + comision) * 100) / 100,
      }).eq('id', trabajo.trabajador_id)

      await supabase.from('trabajos').update({
        pago_status: 'liberado',
        status: 'completado',
        comision_cobrada: comision,
        comision_extra_recuperada: 0,
      }).eq('id', trabajoId)

      return new Response(JSON.stringify({ ok: true }), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      })
    }

    if (!trabajo.mp_payment_id) return new Response(JSON.stringify({ error: 'No hay pago registrado para este trabajo' }), { status: 400, headers: corsHeaders })

    // 2. Obtener el access token OAuth del trabajador
    const { data: trabajador } = await supabase
      .from('usuarios').select('mp_account_id').eq('id', trabajo.trabajador_id).maybeSingle()
    if (!trabajador?.mp_account_id) return new Response(JSON.stringify({ error: 'Trabajador sin cuenta MP' }), { status: 400, headers: corsHeaders })

    // 3. Si el pago quedó en modo retención (lo normal), hay que capturarlo ahora en MP.
    //    Si se cobró de inmediato al crearlo (la tarjeta del cliente no soportaba retención
    //    — ver crear-pago-mp), el dinero debería estar capturado desde el principio — PERO
    //    Mercado Pago puede rechazar un pago después de haberlo aprobado al crearlo (su
    //    revisión de riesgo corre de forma asíncrona). No basta con confiar en la bandera
    //    guardada: hay que preguntarle a Mercado Pago cuál es el estado real ANTES de marcar
    //    el trabajo como liberado. Esto se agregó el 21 de diciembre de 2026 después de
    //    encontrar un pago rechazado por MP que Chamba había marcado como 'liberado'.
    const esCapturaInmediata = trabajo.captura_diferida === false

    if (!esCapturaInmediata) {
      // IMPORTANTE: NO enviar transaction_amount aquí — causa error de captura
      // parcial en Mercado Pago. Solo capture: true.
      const mpRes = await fetch(`https://api.mercadopago.com/v1/payments/${trabajo.mp_payment_id}`, {
        method: 'PUT',
        headers: {
          'Authorization': `Bearer ${trabajador.mp_account_id}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          capture: true,
        }),
      })

      const mpData = await mpRes.json()

      if (!mpRes.ok || mpData.status === 'rejected') {
        await supabase.from('trabajos').update({ pago_status: 'rechazado' }).eq('id', trabajoId)
        return new Response(JSON.stringify({ error: 'MP rechazó la liberación', detalle: mpData }), { status: 400, headers: corsHeaders })
      }
    } else {
      // Cobro inmediato (débito/prepago): no hay nada que capturar, pero sí hay
      // que reconfirmar con Mercado Pago que el pago sigue realmente aprobado
      // antes de liberarlo — pudo haber sido rechazado después por su revisión
      // de riesgo sin que Chamba se enterara a tiempo.
      const mpRes = await fetch(`https://api.mercadopago.com/v1/payments/${trabajo.mp_payment_id}`, {
        headers: { 'Authorization': `Bearer ${trabajador.mp_account_id}` },
      })
      const mpData = await mpRes.json()

      if (!mpRes.ok || mpData.status !== 'approved') {
        await supabase.from('trabajos').update({ pago_status: 'rechazado' }).eq('id', trabajoId)
        return new Response(JSON.stringify({
          error: 'El pago no está realmente aprobado en Mercado Pago — no se puede liberar.',
          detalle: mpData,
        }), { status: 400, headers: corsHeaders })
      }
    }

    // 4. Actualizar BD
    await supabase.from('trabajos').update({
      pago_status: 'liberado',
      status: 'completado',
    }).eq('id', trabajoId)

    return new Response(JSON.stringify({ ok: true }), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    })

  } catch (e) {
    const msg = e instanceof Error ? e.message : 'Error interno'
    return new Response(JSON.stringify({ error: msg }), { status: 500, headers: corsHeaders })
  }
})
