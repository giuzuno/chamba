import { serve } from 'https://deno.land/std@0.168.0/http/server.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

// Costo de envío fijo por ahora — el mismo número que usa VerNegocios.jsx.
// TODO (paso 5 del plan de pagos): reemplazar por precio según distancia
// en LOS TRES lugares a la vez: aquí, en VerNegocios.jsx, y no hace falta
// tocar cobrar-pedido porque ese no calcula precios.
const COSTO_ENVIO_FIJO = 25

serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })

  try {
    const {
      negocioId, clienteId, items, tipoEntrega,
      token, issuerId, paymentMethodId, installments, email, guardarTarjeta,
      totalEsperado, // el total que el cliente vio en pantalla — solo para detectar cambios de precio, no se usa para cobrar
    } = await req.json()

    if (!negocioId || !clienteId || !Array.isArray(items) || items.length === 0) {
      return new Response(JSON.stringify({ error: 'Faltan datos del pedido' }), { status: 400, headers: corsHeaders })
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
    )

    // 1. Negocio — vuelve a validar que pueda cobrar
    const { data: negocio } = await supabase
      .from('negocios').select('id, nombre, mp_account_id, abierto_ahora').eq('id', negocioId).maybeSingle()
    if (!negocio) return new Response(JSON.stringify({ error: 'Negocio no encontrado' }), { status: 404, headers: corsHeaders })
    if (!negocio.mp_account_id) return new Response(JSON.stringify({ error: 'Este negocio no tiene cuenta de Mercado Pago conectada' }), { status: 400, headers: corsHeaders })
    if (!negocio.abierto_ahora) return new Response(JSON.stringify({ error: 'Este negocio se cerró justo ahora. Intenta de nuevo cuando abra.' }), { status: 400, headers: corsHeaders })

    // 2. Recalcular el subtotal con los precios REALES de la base de datos —
    // nunca se confía en el total que mande el navegador.
    const idsProductos = items.map((it: { productoId: string }) => it.productoId)
    const { data: productosDb } = await supabase
      .from('productos_menu').select('id, nombre, precio, disponible').eq('negocio_id', negocioId).in('id', idsProductos)

    let subtotal = 0
    const itemsFinales: { producto_id: string; nombre: string; precio: number; cantidad: number }[] = []
    for (const it of items) {
      const cantidad = Number(it.cantidad) || 0
      const prod = productosDb?.find(p => p.id === it.productoId)
      if (!prod) return new Response(JSON.stringify({ error: 'Uno de los productos ya no existe. Actualiza tu pedido.' }), { status: 400, headers: corsHeaders })
      if (!prod.disponible) return new Response(JSON.stringify({ error: `"${prod.nombre}" ya no está disponible. Quítalo de tu pedido.` }), { status: 400, headers: corsHeaders })
      if (cantidad <= 0) continue
      subtotal += prod.precio * cantidad
      itemsFinales.push({ producto_id: prod.id, nombre: prod.nombre, precio: prod.precio, cantidad })
    }
    if (itemsFinales.length === 0) return new Response(JSON.stringify({ error: 'Tu carrito está vacío' }), { status: 400, headers: corsHeaders })

    const costoEnvio = tipoEntrega === 'domicilio' ? COSTO_ENVIO_FIJO : 0
    const total = subtotal + costoEnvio

    // Si el precio cambió desde que el cliente vio la pantalla de checkout
    // (alguien en el negocio editó un precio mientras tanto), no cobramos
    // el número viejo: avisamos y que reintente con el total correcto.
    if (typeof totalEsperado === 'number' && Math.abs(totalEsperado - total) > 0.5) {
      return new Response(JSON.stringify({
        error: `El precio de tu pedido cambió (antes $${totalEsperado}, ahora $${total}). Revisa tu pedido y vuelve a intentar.`,
        totalActualizado: total,
      }), { status: 409, headers: corsHeaders })
    }

    const tokenVendedor = negocio.mp_account_id

    // 3. Cliente / customer de MP — igual que crear-pago-mp, siempre en la cuenta del vendedor
    const { data: clienteData } = await supabase.from('usuarios').select('email').eq('id', clienteId).maybeSingle()
    const emailCliente = clienteData?.email || email

    let mpCustomerId = null
    const resCustomer = await fetch('https://api.mercadopago.com/v1/customers', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${tokenVendedor}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: emailCliente }),
    })
    const customer = await resCustomer.json()

    if (customer.id) {
      mpCustomerId = customer.id
    } else if (customer.cause?.[0]?.code === 'customer_already_exists' || customer.message?.includes('already exists')) {
      const resSearch = await fetch(`https://api.mercadopago.com/v1/customers/search?email=${encodeURIComponent(emailCliente)}`, {
        headers: { 'Authorization': `Bearer ${tokenVendedor}` },
      })
      const searchData = await resSearch.json()
      mpCustomerId = searchData?.results?.[0]?.id || null
    }

    // 12% de comisión de Chamba — mismo porcentaje que en los trabajos de servicios (crear-pago-mp)
    const comisionChamba = Math.round(total * 0.12 * 100) / 100

    const pagoBody: Record<string, unknown> = {
      transaction_amount: total,
      token,
      description: `Chamba Food: pedido en ${negocio.nombre}`,
      installments: Number(installments) || 1,
      payment_method_id: paymentMethodId,
      issuer_id: issuerId ? Number(issuerId) : undefined,
      application_fee: comisionChamba,
      capture: true,
      payer: {
        email: emailCliente,
        ...(mpCustomerId ? { id: mpCustomerId } : {}),
      },
    }

    const resPago = await fetch('https://api.mercadopago.com/v1/payments', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${tokenVendedor}`,
        'Content-Type': 'application/json',
        'X-Idempotency-Key': `chamba-food-${negocioId}-${clienteId}-${Date.now()}`,
      },
      body: JSON.stringify(pagoBody),
    })

    const pago = await resPago.json()
    console.log('Respuesta completa de MP (pedido):', JSON.stringify(pago))

    if (pago.status === 'rejected' || pago.error) {
      return new Response(JSON.stringify({
        error: pago.status_detail || pago.message || 'Pago rechazado',
        debug: pago,
      }), { status: 400, headers: corsHeaders })
    }

    // 4. Guardar tarjeta si el cliente lo pidió
    if (guardarTarjeta && mpCustomerId) {
      await fetch(`https://api.mercadopago.com/v1/customers/${mpCustomerId}/cards`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${tokenVendedor}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
      })
    }

    // El pago ya se cobró. Le regresamos al frontend todo lo que necesita
    // para crear el pedido — con estos números, ya no los que traía el
    // carrito, sino los que de verdad se cobraron.
    return new Response(JSON.stringify({
      ok: true,
      pagoId: pago.id,
      status: pago.status,
      subtotal,
      costoEnvio,
      total,
      comisionChamba,
      items: itemsFinales,
    }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } })

  } catch (e) {
    const msg = e instanceof Error ? e.message : 'Error interno'
    return new Response(JSON.stringify({ error: msg }), { status: 500, headers: corsHeaders })
  }
})
