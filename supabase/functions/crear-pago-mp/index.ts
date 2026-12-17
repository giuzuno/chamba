import { serve } from 'https://deno.land/std@0.168.0/http/server.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

// ✅ NUEVO (dic 2026) — traduce los códigos de rechazo de Mercado Pago a un
// mensaje claro y accionable. Antes el cliente veía el código crudo de MP
// (ej. "cc_rejected_high_risk") directo en pantalla, sin saber qué hacer.
// Para los rechazos de "seguridad" (alto riesgo / duplicado), el mensaje le
// dice explícitamente que espere antes de reintentar — justo lo que evita
// que un reintento inmediato refuerce el bloqueo antifraude de Mercado Pago.
// Misma tabla que en crear-pago-pedido/index.ts — si agregas un código nuevo,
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

serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })

  try {
    const { trabajoId, token, issuerId, paymentMethodId, installments, email, guardarTarjeta } = await req.json()

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
    )

    // 1. Obtener trabajo
    const { data: trabajo } = await supabase
      .from('trabajos').select('*').eq('id', trabajoId).maybeSingle()
    if (!trabajo) return new Response(JSON.stringify({ error: 'Trabajo no encontrado' }), { status: 404, headers: corsHeaders })
    if (trabajo.pago_status === 'pagado') return new Response(JSON.stringify({ error: 'Ya fue pagado' }), { status: 400, headers: corsHeaders })

    // 2. Obtener access token OAuth del trabajador (vendedor)
    const { data: trabajador } = await supabase
      .from('usuarios').select('mp_account_id, deuda_comision_efectivo').eq('id', trabajo.trabajador_id).maybeSingle()
    if (!trabajador?.mp_account_id) return new Response(JSON.stringify({ error: 'El trabajador no tiene cuenta MP conectada' }), { status: 400, headers: corsHeaders })

    const tokenVendedor = trabajador.mp_account_id

    // 3. Obtener datos completos del cliente para el payer
    const { data: clienteData } = await supabase
      .from('usuarios').select('email, nombre, apellido').eq('id', trabajo.cliente_id).maybeSingle()

    const emailCliente = clienteData?.email || email
    const nombreCliente = clienteData?.nombre || 'Cliente'
    const apellidoCliente = clienteData?.apellido || 'Chamba'

    // Crear customer usando el token del vendedor
    let mpCustomerId = null
    const resCustomer = await fetch('https://api.mercadopago.com/v1/customers', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${tokenVendedor}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: emailCliente,
        first_name: nombreCliente,
        last_name: apellidoCliente,
      }),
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

    const monto = Number(trabajo.precio_acordado || trabajo.presupuesto)

    // ✅ NUEVO (dic 2026) — si el trabajador tiene comisiones pendientes de
    // viajes que cobró en efectivo (ver liberar-pago), se recuperan poco a
    // poco subiendo la comisión de sus pagos con tarjeta. Se topa a un 10%
    // extra del monto de ESTE viaje para no dejarlo sin nada de golpe si debe
    // mucho — el resto de la deuda se sigue arrastrando a los siguientes
    // pagos con tarjeta que haga.
    const deudaPendiente = Number(trabajador?.deuda_comision_efectivo) || 0
    const topeExtraPorViaje = Math.round(monto * 0.10 * 100) / 100
    const extraRecuperado = Math.min(deudaPendiente, topeExtraPorViaje)
    const comisionChamba = Math.round((monto * 0.12 + extraRecuperado) * 100) / 100

    // 3.5 Detectar si la tarjeta es de crédito o de débito/prepago ANTES de crear el pago.
    //     Esto hay que decidirlo por adelantado porque el token de tarjeta de Mercado Pago
    //     es de un solo uso: una vez que se manda en un intento (se apruebe o lo rechacen),
    //     ya no sirve para un segundo intento — así que no se puede "reintentar con
    //     capture:true" después de un rechazo por captura diferida no soportada.
    //     En México, solo crédito soporta retención real (capture:false). Para
    //     débito/prepago se cobra de inmediato (capture:true) y la protección al cliente
    //     pasa a ser un reembolso real si hace falta — ver cancelar-pago, que ya sabe
    //     reembolsar en vez de cancelar una autorización cuando captura_diferida es false.
    //     Si por alguna razón no se puede determinar el tipo (falla la consulta a MP), se
    //     asume crédito por defecto — mismo comportamiento de antes, con el mensaje
    //     amigable de abajo como respaldo si de todos modos lo rechazan.
    let esCredito = true
    try {
      const resMetodos = await fetch('https://api.mercadopago.com/v1/payment_methods', {
        headers: { 'Authorization': `Bearer ${tokenVendedor}` },
      })
      const metodos = await resMetodos.json()
      const metodo = Array.isArray(metodos)
        ? metodos.find((m: Record<string, unknown>) => m.id === paymentMethodId)
        : null
      if (metodo?.payment_type_id) {
        esCredito = metodo.payment_type_id === 'credit_card'
      }
    } catch (e) {
      console.log('No se pudo determinar tipo de tarjeta, se asume crédito:', e)
    }

    // 4. Crear el pago en MP — retención real (capture:false) para crédito, cobro
    //    inmediato (capture:true) para débito/prepago según lo detectado arriba.
    const pagoBody: Record<string, unknown> = {
      transaction_amount: monto,
      token,
      description: `Chamba: ${trabajo.categoria}`,
      installments: Number(installments) || 1,
      payment_method_id: paymentMethodId,
      issuer_id: issuerId ? Number(issuerId) : undefined,
      application_fee: comisionChamba,
      // capture:false = retención (crédito); capture:true = cobro inmediato (débito/prepago)
      capture: !esCredito,
      statement_descriptor: 'CHAMBA',
      payer: {
        email: emailCliente,
        first_name: nombreCliente,
        last_name: apellidoCliente,
        ...(mpCustomerId ? { id: mpCustomerId } : {}),
      },
      additional_info: {
        payer: {
          first_name: nombreCliente,
          last_name: apellidoCliente,
        },
        items: [{
          id: trabajoId,
          title: `Chamba: ${trabajo.categoria}`,
          description: (trabajo.descripcion || '').slice(0, 200),
          category_id: 'services',
          quantity: 1,
          unit_price: monto,
        }],
        // Quitamos el bloque "shipments" con dirección fija (código postal 70600,
        // Oaxaca, Salina Cruz) que se mandaba igual en cada transacción sin importar
        // quién pagara. Category_id ya es 'services' (no hay envío físico que declarar),
        // y mandar la misma dirección genérica en cada pago puede verse como una señal
        // de riesgo para el motor antifraude de Mercado Pago en vez de ayudar.
      },
      metadata: {
        trabajo_id: trabajoId,
        plataforma: 'chamba',
      },
    }

    const resPago = await fetch('https://api.mercadopago.com/v1/payments', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${tokenVendedor}`,
        'Content-Type': 'application/json',
        'X-Idempotency-Key': `chamba-${trabajoId}-${crypto.randomUUID()}`,
      },
      body: JSON.stringify(pagoBody),
    })

    const pago = await resPago.json()

    function esErrorCapturaDiferida(p: Record<string, unknown>) {
      const cause = (p?.cause as Array<Record<string, unknown>>) || []
      const texto = `${p?.message || ''} ${cause.map(c => c?.description || c?.code || '').join(' ')}`.toLowerCase()
      return texto.includes('deferred capture')
    }

    if (pago.status === 'rejected' || pago.error) {
      // 🔍 Solo registramos en los logs de esta función cuando MP rechaza el pago —
      // así queda el motivo real (status_detail/cause) a la mano sin necesitar entrar
      // a la cuenta de Mercado Pago del trabajador, y sin llenar los logs con cada
      // pago exitoso. No incluye datos de la tarjeta ni del cliente.
      console.log('MP_PAGO_RECHAZADO', JSON.stringify({ trabajoId, status_detail: pago.status_detail, message: pago.message, cause: pago.cause }))

      // El caso de captura diferida no soportada tiene prioridad sobre el
      // mensaje genérico por código — es un caso especial de Chamba (la
      // tarjeta no es compatible con retención), no un rechazo normal del
      // banco, así que necesita su propia explicación.
      const mensajeAmigable = esErrorCapturaDiferida(pago)
        ? 'Esta tarjeta no permite que Chamba retenga tu pago de forma protegida hasta que confirmes el trabajo. Intenta de nuevo — si el problema sigue, prueba con otra tarjeta.'
        : mensajeRechazoAmigable(pago.status_detail)
      return new Response(JSON.stringify({
        error: mensajeAmigable,
        debug: pago,
      }), { status: 400, headers: corsHeaders })
    }

    // 5. Guardar mp_payment_id y el modo real en que quedó el pago, para que
    //    liberar-pago/cancelar-pago sepan si tienen que capturar/cancelar una
    //    autorización (crédito) o simplemente marcar/reembolsar un cobro ya hecho (débito).
    await supabase.from('trabajos').update({
      mp_payment_id: String(pago.id),
      pago_status: 'pagado',
      captura_diferida: esCredito,
      comision_cobrada: comisionChamba,
      comision_extra_recuperada: extraRecuperado,
    }).eq('id', trabajoId)

    // ✅ NUEVO — si se recuperó parte de la deuda de comisiones en
    // efectivo con este pago, se descuenta de lo que le quedaba pendiente.
    if (extraRecuperado > 0) {
      await supabase.from('usuarios').update({
        deuda_comision_efectivo: Math.round((deudaPendiente - extraRecuperado) * 100) / 100,
      }).eq('id', trabajo.trabajador_id)
    }

    // 6. Si quiere guardar tarjeta, asociarla al customer
    if (guardarTarjeta && mpCustomerId) {
      await fetch(`https://api.mercadopago.com/v1/customers/${mpCustomerId}/cards`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${tokenVendedor}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
      })
    }

    return new Response(JSON.stringify({ ok: true, pagoId: pago.id, status: pago.status, capturaDiferida: esCredito }), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    })

  } catch (e) {
    const msg = e instanceof Error ? e.message : 'Error interno'
    return new Response(JSON.stringify({ error: msg }), { status: 500, headers: corsHeaders })
  }
})