import { serve } from 'https://deno.land/std@0.168.0/http/server.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

// Envío por zonas de distancia — el mismo criterio que usa VerNegocios.jsx
// / zonaIstmo.js (Deno no puede importar ese archivo, así que la fórmula
// vive duplicada aquí). Si cambias los números, cambia los dos lugares.
const COSTO_ENVIO_FALLBACK = 40 // si no sabemos la ubicación del negocio o del cliente, zona media

// ✅ (dic 2026) — mismo tope que en cobrar-pedido/index.ts y en
// MetodoPago.jsx para trabajadores: pasado este monto de deuda de
// comisión acumulada, ya no se acepta un nuevo pedido en efectivo.
const TOPE_DEUDA_EFECTIVO_PEDIDO = 300

// ✅ NUEVO (dic 2026) — traduce los códigos de rechazo de Mercado Pago a un
// mensaje claro y accionable. Antes el cliente veía el código crudo de MP
// (ej. "cc_rejected_high_risk") directo en pantalla, sin saber qué hacer.
// Para los rechazos de "seguridad" (alto riesgo / duplicado), el mensaje le
// dice explícitamente que espere antes de reintentar — justo lo que evita
// que un reintento inmediato refuerce el bloqueo antifraude de Mercado Pago.
// Misma tabla que en crear-pago-mp/index.ts — si agregas un código nuevo,
// agrégalo en los dos lugares.
function mensajeRechazoAmigable(statusDetail: string | undefined): string {
  const mensajes: Record<string, string> = {
    cc_rejected_bad_filled_card_number: 'Revisa el número de tu tarjeta — parece que tiene un error.',
    cc_rejected_bad_filled_date: 'Revisa la fecha de vencimiento de tu tarjeta.',
    cc_rejected_bad_filled_other: 'Revisa los datos de tu tarjeta, algo no coincide con tu banco.',
    cc_rejected_bad_filled_security_code: 'Revisa el código de seguridad (CVV) de tu tarjeta.',
    cc_rejected_call_for_authorize: 'Tu banco necesita que lo autorices para este cobro. Llama a tu banco o intenta con otra tarjeta.',
    cc_rejected_card_disabled: 'Esta tarjeta está deshabilitada para compras en línea. Actívala con tu banco o usa otra tarjeta.',
    cc_rejected_duplicated_payment: 'Ya intentaste un pago muy parecido hace poco. Espera unos minutos antes de volver a intentar.',
    cc_rejected_insufficient_amount: 'Esta tarjeta no tiene fondos o línea de crédito suficiente para este monto. Intenta con otra tarjeta.',
    cc_rejected_invalid_installments: 'El número de pagos elegido no es válido para esta tarjeta. Intenta en una sola exhibición.',
    cc_rejected_max_attempts: 'Se alcanzó el máximo de intentos con esta tarjeta por hoy. Espera un poco o intenta con otra tarjeta.',
    cc_rejected_blacklist: 'Tu pago no pudo procesarse por seguridad. Intenta con otra tarjeta o contacta a tu banco.',
    cc_rejected_high_risk: 'Tu pago no pudo procesarse por seguridad. Espera unos minutos antes de volver a intentar, o prueba con otra tarjeta.',
    cc_rejected_other_reason: 'Tu banco rechazó el pago sin dar más detalle. Intenta con otra tarjeta o contacta a tu banco.',
  }
  if (statusDetail && mensajes[statusDetail]) return mensajes[statusDetail]
  return 'El pago fue rechazado. Verifica tu tarjeta o intenta con otra.'
}

function distanciaKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371
  const dLat = (lat2 - lat1) * Math.PI / 180
  const dLng = (lng2 - lng1) * Math.PI / 180
  const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
    Math.sin(dLng / 2) * Math.sin(dLng / 2)
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))
}

function calcularCostoEnvioPorZona(km: number): number {
  if (km <= 3) return 25
  if (km <= 6) return 40
  if (km <= 10) return 60
  return Math.round(60 + (km - 10) * 6)
}

serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })

  try {
    const {
      negocioId, clienteId, items, tipoEntrega,
      metodoPago: metodoPagoRaw,
      token, issuerId, paymentMethodId, installments, email, guardarTarjeta,
      totalEsperado, // el total que el cliente vio en pantalla — solo para detectar cambios de precio, no se usa para cobrar
      ubicacionEntrega, // { lat, lng } del punto de entrega — solo para domicilio; nunca se usa el costoEnvio que mande el cliente
    } = await req.json()

    const metodoPago = metodoPagoRaw === 'efectivo' ? 'efectivo' : 'tarjeta'

    if (!negocioId || !clienteId || !Array.isArray(items) || items.length === 0) {
      return new Response(JSON.stringify({ error: 'Faltan datos del pedido' }), { status: 400, headers: corsHeaders })
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
    )

    // 1. Negocio — vuelve a validar que pueda cobrar
    const { data: negocio } = await supabase
      .from('negocios').select('id, nombre, usuario_id, mp_account_id, abierto_ahora, lat, lng').eq('id', negocioId).maybeSingle()
    if (!negocio) return new Response(JSON.stringify({ error: 'Negocio no encontrado' }), { status: 404, headers: corsHeaders })
    if (!negocio.abierto_ahora) return new Response(JSON.stringify({ error: 'Este negocio se cerró justo ahora. Intenta de nuevo cuando abra.' }), { status: 400, headers: corsHeaders })
    // La cuenta de Mercado Pago solo hace falta para cobrar con tarjeta —
    // un pedido en efectivo no la necesita.
    if (metodoPago === 'tarjeta' && !negocio.mp_account_id) {
      return new Response(JSON.stringify({ error: 'Este negocio no tiene cuenta de Mercado Pago conectada' }), { status: 400, headers: corsHeaders })
    }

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

    let costoEnvio = 0
    if (tipoEntrega === 'domicilio') {
      const lat2 = ubicacionEntrega?.lat
      const lng2 = ubicacionEntrega?.lng
      if (negocio.lat != null && negocio.lng != null && typeof lat2 === 'number' && typeof lng2 === 'number') {
        const km = distanciaKm(negocio.lat, negocio.lng, lat2, lng2)
        costoEnvio = calcularCostoEnvioPorZona(km)
      } else {
        costoEnvio = COSTO_ENVIO_FALLBACK
      }
    }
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

    // Deuda de comisión en efectivo del dueño del negocio — mismo campo que
    // ya usan los trabajadores (usuarios.deuda_comision_efectivo). Se
    // necesita tanto para el ramal de efectivo (sumarla) como para el de
    // tarjeta (recuperar un poco de ella, igual que crear-pago-mp).
    const { data: ownerData } = await supabase.from('usuarios').select('deuda_comision_efectivo').eq('id', negocio.usuario_id).maybeSingle()
    const deudaActual = Number(ownerData?.deuda_comision_efectivo) || 0

    // ══════════════════════════════════════════════════════════════════
    // RAMAL EFECTIVO (dic 2026) — inspirado en cómo DiDi Food maneja sus
    // pedidos en efectivo: el repartidor le adelanta el subtotal al negocio
    // en efectivo al recoger, y le cobra el total (producto + envío) al
    // cliente al entregar (para "recoge_cliente" no hay repartidor —
    // el cliente le paga directo al negocio al pasar por su pedido). No
    // pasa ni un peso por Mercado Pago ni por Chamba — por eso aquí no se
    // cobra nada, solo se registra la comisión que el negocio le debe a
    // Chamba (12% del subtotal), igual que ya se hace con los trabajadores
    // que cobran sus trabajos en efectivo.
    // ══════════════════════════════════════════════════════════════════
    if (metodoPago === 'efectivo') {
      if (deudaActual >= TOPE_DEUDA_EFECTIVO_PEDIDO) {
        return new Response(JSON.stringify({
          error: 'Este negocio ya alcanzó el límite de pedidos en efectivo pendientes de cobrar. Paga con tarjeta.',
        }), { status: 400, headers: corsHeaders })
      }
      const comisionChamba = Math.round(subtotal * 0.12 * 100) / 100
      await supabase.from('usuarios').update({
        deuda_comision_efectivo: Math.round((deudaActual + comisionChamba) * 100) / 100,
      }).eq('id', negocio.usuario_id)

      return new Response(JSON.stringify({
        ok: true,
        pagoId: null,
        status: 'efectivo',
        metodoPago: 'efectivo',
        subtotal,
        costoEnvio,
        total,
        comisionChamba,
        items: itemsFinales,
      }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
    }

    // ══════════════════════════════════════════════════════════════════
    // RAMAL TARJETA (existente, con recuperación de deuda agregada)
    // ══════════════════════════════════════════════════════════════════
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

    // ✅ (dic 2026) — un solo cobro, al negocio, por el total completo
    // (subtotal + envío) — igual que hacen Uber/DiDi con el cliente (un
    // solo cargo), aunque por dentro el dinero se reparta en 3: negocio,
    // comisión de Chamba y envío. La comisión de Chamba (12%) se calcula
    // solo sobre el subtotal — el envío no es ingreso de Chamba, nada más
    // vive de paso en su cuenta hasta que se le paga al repartidor (mismo
    // sistema de pagos a repartidores que ya existe). Por eso el
    // application_fee junta los dos: comisión + envío — así, de ese cobro
    // único, el negocio solo se queda con subtotal - comisión (igual que
    // antes) y el resto (comisión + envío) llega de un solo golpe a la
    // cuenta de Chamba.
    //
    // ✅ (dic 2026) — si el dueño del negocio debe comisión de pedidos (o
    // trabajos) pagados en efectivo, este pago con tarjeta recupera un
    // poco de esa deuda (máximo 10% extra del subtotal de este pedido) —
    // misma lógica que ya existe en crear-pago-mp para trabajadores.
    const topeExtraPorViaje = Math.round(subtotal * 0.10 * 100) / 100
    const extraRecuperado = Math.min(deudaActual, topeExtraPorViaje)
    const comisionChamba = Math.round((subtotal * 0.12 + extraRecuperado) * 100) / 100
    const retenidoPorChamba = Math.round((comisionChamba + costoEnvio) * 100) / 100

    const pagoBody: Record<string, unknown> = {
      transaction_amount: total,
      token,
      description: `Chamba Food: pedido en ${negocio.nombre}`,
      installments: Number(installments) || 1,
      payment_method_id: paymentMethodId,
      issuer_id: issuerId ? Number(issuerId) : undefined,
      application_fee: retenidoPorChamba,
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
        error: mensajeRechazoAmigable(pago.status_detail),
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

    // Si se recuperó parte de la deuda de comisiones en efectivo con este
    // pago, se descuenta de lo que le quedaba pendiente al dueño del negocio.
    if (extraRecuperado > 0) {
      await supabase.from('usuarios').update({
        deuda_comision_efectivo: Math.round((deudaActual - extraRecuperado) * 100) / 100,
      }).eq('id', negocio.usuario_id)
    }

    // El pago ya se cobró — un solo cargo, por el total completo. El dinero
    // del envío ya está en la cuenta de Chamba (vía application_fee), listo
    // para pagarle después al repartidor que tome la entrega. Le regresamos
    // al frontend todo lo que necesita para crear el pedido — con estos
    // números, ya no los que traía el carrito, sino los que de verdad se
    // cobraron.
    return new Response(JSON.stringify({
      ok: true,
      pagoId: pago.id,
      status: pago.status,
      metodoPago: 'tarjeta',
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
