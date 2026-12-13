import { useState, useEffect, useRef } from 'react'
import { supabase } from './supabaseClient'

// Pantalla de cobro para un pedido de chamba-food. Es la versión de
// MetodoPago.jsx para negocios en vez de trabajadores: usa la cuenta de
// Mercado Pago del NEGOCIO (mp_account_id / mp_public_key) para cobrar,
// y el precio final SIEMPRE lo recalcula el servidor (crear-pago-pedido)
// a partir de los precios reales del menú — nunca el número que trae el
// carrito del navegador.
//
// OJO — cambio importante: cuando hay envío a domicilio, este pedido ya
// NO se cobra en un solo cargo. Mercado Pago solo permite que UN vendedor
// reciba un cobro (no se puede dividir un mismo cargo entre el negocio y
// el repartidor), así que el envío se cobra APARTE, directo a la cuenta
// de Mercado Pago de Chamba — eso significa pedirle la tarjeta al cliente
// DOS VECES (una por cada cobro), dejando muy claro para qué es cada uno.
// El dinero del envío se le paga al repartidor después, por separado.
//
// La llave pública de Chamba (VITE_MP_PUBLIC_KEY) es la misma que ya se
// usaba como respaldo general en este archivo — confirmar con Giuseppe
// que de verdad es la llave de la cuenta de Chamba y no una genérica.
//
// ✅ FIX (dic 2026) — el texto de los campos de tarjeta se veía negro/gris
// oscuro e ilegible sobre el fondo oscuro de la app. La causa: el SDK de
// Mercado Pago (cardForm con iframe:true) NO acepta un "style" como llave
// hermana de "form" — lo ignora en silencio y usa su color de texto por
// default (oscuro). El style correcto va DENTRO de cada campo, en
// form.cardNumber.style / form.expirationDate.style / etc. También se
// corrigió "placeholder: { color }" (que no es una propiedad válida) por
// la propiedad real "placeholderColor".
export default function PagoPedido({ negocio, clienteId, items, tipoEntrega, subtotal, costoEnvio, total, ubicacionEntrega, onPagoExitoso, onCancelar }) {
  const [cargando, setCargando] = useState(true)
  const [procesando, setProcesando] = useState(false)
  const [error, setError] = useState('')
  const [config, setConfig] = useState(null)
  const [mpListo, setMpListo] = useState(false)
  const [tarjetaGuardada, setTarjetaGuardada] = useState(null)
  const [usarGuardada, setUsarGuardada] = useState(false)
  const [cvv, setCvv] = useState('')
  const [guardarTarjeta, setGuardarTarjeta] = useState(true)
  const formRef = useRef(null)

  // Paso 2 — cobro del envío, aparte, a la cuenta de Chamba. Solo aplica
  // si hay envío a domicilio con costo (recoger en el negocio no lo necesita).
  const necesitaEnvio = tipoEntrega === 'domicilio' && costoEnvio > 0
  const [pasoPago, setPasoPago] = useState('negocio') // 'negocio' | 'envio'
  const [datosNegocio, setDatosNegocio] = useState(null) // token/datos ya capturados del cobro 1, esperando el cobro 2
  const [mpEnvioListo, setMpEnvioListo] = useState(false)
  const formEnvioRef = useRef(null)

  // 🔍 DIAGNÓSTICO TEMPORAL (dic 2026) — el paso 2 se ha quedado atorado en
  // "Cargando..." más de una vez y no hemos podido ver la consola del
  // navegador para saber por qué. Este log se muestra directo en pantalla
  // para que una captura de pantalla diga en qué paso exacto se detiene.
  // Quitar esto una vez que el paso 2 funcione de forma confiable.
  const [debugEnvio, setDebugEnvio] = useState([])
  function logDebug(msg) {
    const hora = new Date().toTimeString().slice(0, 8)
    console.log('[PagoPedido]', hora, msg)
    setDebugEnvio(prev => [...prev, `${hora} ${msg}`])
  }

  useEffect(() => {
    iniciarPago()
    return () => {
      if (formRef.current) {
        try { formRef.current.unmount() } catch (e) { console.log('unmount form negocio:', e) }
        formRef.current = null
      }
      if (formEnvioRef.current) {
        try { formEnvioRef.current.unmount() } catch (e) { console.log('unmount form envío:', e) }
        formEnvioRef.current = null
      }
    }
  }, [])

  async function iniciarPago() {
    if (formRef.current) {
      try { formRef.current.unmount() } catch (e) { console.log('unmount previo:', e) }
      formRef.current = null
    }
    setMpListo(false)
    setCargando(true)
    setError('')
    try {
      const { data, error: fnError } = await supabase.functions.invoke('cobrar-pedido', {
        body: { negocioId: negocio.id, clienteId }
      })
      if (fnError || !data?.ok) {
        setError(data?.error || 'No se pudo iniciar el pago.')
        setCargando(false)
        return
      }
      setConfig(data)
      if (data.mpCustomerId) {
        await cargarTarjetaGuardada(data.mpCustomerId, data.negocioToken)
      }
      await cargarSDKMercadoPago(data)
      setCargando(false)
    } catch {
      setError('Error de conexión. Intenta de nuevo.')
      setCargando(false)
    }
  }

  async function cargarTarjetaGuardada(customerId, accessToken) {
    try {
      const res = await fetch(`https://api.mercadopago.com/v1/customers/${customerId}/cards`, {
        headers: { 'Authorization': `Bearer ${accessToken}` }
      })
      const cards = await res.json()
      if (cards && cards.length > 0) {
        setTarjetaGuardada(cards[0])
        setUsarGuardada(true)
      }
    } catch { }
  }

  function cargarSDKMercadoPago(data) {
    return new Promise((resolve) => {
      if (window.MercadoPago) { inicializarFormNegocio(data); resolve(); return }
      const script = document.createElement('script')
      script.src = 'https://sdk.mercadopago.com/js/v2'
      script.onload = () => { inicializarFormNegocio(data); resolve() }
      script.onerror = () => { setError('No se pudo cargar Mercado Pago. Verifica tu conexión.'); resolve() }
      document.body.appendChild(script)
    })
  }

  function inicializarFormNegocio(data) {
    setTimeout(() => {
      try {
        const publicKey = data?.negocioPublicKey || import.meta.env.VITE_MP_PUBLIC_KEY
        const mp = new window.MercadoPago(publicKey, { locale: 'es-MX' })
        // El style va DENTRO de cada campo (form.cardNumber.style, etc.), no
        // como llave hermana de "form" — ahí el SDK lo ignoraba por completo.
        const estiloCampo = { color: '#FFFFFF', fontSize: '16px', placeholderColor: 'rgba(255,255,255,0.4)' }
        const form = mp.cardForm({
          amount: String(subtotal),
          iframe: true,
          form: {
            id: 'form-checkout-pedido',
            cardNumber: { id: 'form-checkout-pedido__cardNumber', placeholder: 'Número de tarjeta', style: estiloCampo },
            expirationDate: { id: 'form-checkout-pedido__expirationDate', placeholder: 'MM/YY', style: estiloCampo },
            securityCode: { id: 'form-checkout-pedido__securityCode', placeholder: 'CVV', style: estiloCampo },
            cardholderName: { id: 'form-checkout-pedido__cardholderName', placeholder: 'Nombre en la tarjeta' },
            issuer: { id: 'form-checkout-pedido__issuer' },
            installments: { id: 'form-checkout-pedido__installments' },
          },
          callbacks: {
            onFormMounted: (err) => {
              if (err) { console.error('Error montando formulario MP (negocio):', err); setError('No se pudo cargar el formulario de pago. Reintenta.'); return }
              setMpListo(true)
            },
            onSubmit: async (event) => {
              event.preventDefault()
              await confirmarPagoNegocio(form.getCardFormData())
            },
            onFetching: (resource) => { if (resource === 'installments') setProcesando(false) }
          }
        })
        formRef.current = form
      } catch (e) {
        console.error('Error inicializando MP cardForm (negocio):', e)
        setError('No se pudo iniciar el formulario de pago.')
      }
    }, 150)
  }

  // ✅ FIX (dic 2026) — el paso 2 usa una llave pública DISTINTA a la del
  // paso 1 (la de Chamba, no la del negocio). El SDK de Mercado Pago no
  // está pensado para tener dos instancias de `MercadoPago` con dos llaves
  // distintas viviendo al mismo tiempo en la misma página — se queda con
  // el "device session" de la primera llave y el segundo formulario nunca
  // termina de montar (onFormMounted nunca se llama, ni con éxito ni con
  // error — por eso no se veía ningún mensaje, solo "Cargando..." para
  // siempre). Pasaba igual con tarjeta escrita a mano o con la guardada,
  // porque en ambos casos ya se había creado un `new window.MercadoPago(...)`
  // con la llave del negocio antes de llegar aquí.
  // La solución: quitar el script del SDK y el objeto `window.MercadoPago`
  // por completo, y volver a cargar el script de cero, para que esta
  // segunda instancia arranque limpia, sin rastro de la primera llave.
  function recargarSDKMercadoPagoLimpio() {
    logDebug('paso2: quitando script anterior del SDK')
    return new Promise((resolve) => {
      document.querySelectorAll('script[src*="sdk.mercadopago.com"]').forEach(s => s.remove())
      try { delete window.MercadoPago } catch { window.MercadoPago = undefined }
      logDebug(`paso2: window.MercadoPago tras borrar = ${typeof window.MercadoPago}`)
      const script = document.createElement('script')
      script.src = 'https://sdk.mercadopago.com/js/v2'
      script.onload = () => { logDebug('paso2: script del SDK cargó (onload)'); resolve() }
      script.onerror = () => { logDebug('paso2: ERROR cargando el script del SDK (onerror)'); resolve() }
      document.body.appendChild(script)
      logDebug('paso2: script nuevo insertado, esperando onload...')
    })
  }

  async function inicializarFormEnvio() {
    logDebug('paso2: inicializarFormEnvio() llamado')
    await recargarSDKMercadoPagoLimpio()
    logDebug(`paso2: recarga terminada, window.MercadoPago = ${typeof window.MercadoPago}`)
    setTimeout(() => {
      try {
        const publicKey = import.meta.env.VITE_MP_PUBLIC_KEY
        logDebug(`paso2: creando instancia MercadoPago (key termina en ...${String(publicKey).slice(-6)})`)
        const mp = new window.MercadoPago(publicKey, { locale: 'es-MX' })
        logDebug('paso2: instancia creada, llamando mp.cardForm()')
        const estiloCampo = { color: '#FFFFFF', fontSize: '16px', placeholderColor: 'rgba(255,255,255,0.4)' }
        const form = mp.cardForm({
          amount: String(costoEnvio),
          iframe: true,
          form: {
            id: 'form-checkout-envio',
            cardNumber: { id: 'form-checkout-envio__cardNumber', placeholder: 'Número de tarjeta', style: estiloCampo },
            expirationDate: { id: 'form-checkout-envio__expirationDate', placeholder: 'MM/YY', style: estiloCampo },
            securityCode: { id: 'form-checkout-envio__securityCode', placeholder: 'CVV', style: estiloCampo },
            cardholderName: { id: 'form-checkout-envio__cardholderName', placeholder: 'Nombre en la tarjeta' },
            issuer: { id: 'form-checkout-envio__issuer' },
            installments: { id: 'form-checkout-envio__installments' },
          },
          callbacks: {
            onFormMounted: (err) => {
              if (err) { logDebug(`paso2: onFormMounted con ERROR: ${JSON.stringify(err)}`); setError('No se pudo cargar el formulario del envío. Reintenta.'); return }
              logDebug('paso2: onFormMounted OK — formulario listo')
              setMpEnvioListo(true)
            },
            onSubmit: async (event) => {
              event.preventDefault()
              await confirmarPagoEnvio(form.getCardFormData())
            },
            onFetching: (resource) => { if (resource === 'installments') setProcesando(false) }
          }
        })
        formEnvioRef.current = form
        logDebug('paso2: mp.cardForm() devolvió un objeto, esperando onFormMounted...')
      } catch (e) {
        logDebug(`paso2: EXCEPCIÓN al inicializar: ${e?.message || e}`)
        console.error('Error inicializando MP cardForm (envío):', e)
        setError('No se pudo iniciar el formulario del envío.')
      }
    }, 150)
  }

  // ── Paso 1: cobro al negocio (subtotal) ──
  // No cobra todavía si hace falta el paso 2 — solo guarda los datos de
  // esta tarjeta y pasa a pedir la segunda (envío). Si no hay envío que
  // cobrar aparte, cobra de una vez como antes.
  async function confirmarPagoNegocio(formData) {
    setError('')
    if (!necesitaEnvio) {
      await finalizarCobro(formData, null)
      return
    }
    // ✅ FIX (dic 2026) — antes de pasar al formulario del envío había que
    // desmontar el formulario del paso 1 (negocio). Si no, el cardForm de
    // Mercado Pago del paso 1 se queda "vivo" de fondo aunque React quite
    // sus divs del DOM, y eso hacía que el formulario del paso 2 nunca
    // terminara de montar: se quedaba para siempre en "Cargando formulario
    // seguro de Mercado Pago...". Mismo patrón que ya se usa en
    // iniciarPago() y en la limpieza del useEffect.
    if (formRef.current) {
      try { formRef.current.unmount() } catch (e) { console.log('unmount form negocio antes de envío:', e) }
      formRef.current = null
    }
    setDatosNegocio(formData)
    setPasoPago('envio')
    setTimeout(() => inicializarFormEnvio(), 0)
  }

  async function confirmarPagoEnvio(formDataEnvio) {
    await finalizarCobro(datosNegocio, formDataEnvio)
  }

  async function finalizarCobro(formDataNegocio, formDataEnvio) {
    setProcesando(true)
    setError('')
    try {
      logDebug('finalizarCobro: iniciando, obteniendo usuario...')
      const { token, issuerId, paymentMethodId, installments } = formDataNegocio
      const { data: userData } = await supabase.auth.getUser()
      const email = userData?.user?.email || 'cliente@chamba.mx'
      logDebug(`finalizarCobro: llamando a crear-pago-pedido (hayEnvio=${!!formDataEnvio})`)
      const { data, error: fnError } = await supabase.functions.invoke('crear-pago-pedido', {
        body: {
          negocioId: negocio.id, clienteId, items, tipoEntrega,
          token, issuerId, paymentMethodId, installments, email, guardarTarjeta,
          ...(formDataEnvio ? {
            tokenEnvio: formDataEnvio.token,
            issuerIdEnvio: formDataEnvio.issuerId,
            paymentMethodIdEnvio: formDataEnvio.paymentMethodId,
            installmentsEnvio: formDataEnvio.installments,
          } : {}),
          totalEsperado: total,
          ubicacionEntrega: ubicacionEntrega ? { lat: ubicacionEntrega[0], lng: ubicacionEntrega[1] } : null,
        }
      })
      logDebug(`finalizarCobro: respuesta recibida — fnError=${fnError ? JSON.stringify(fnError.message || fnError) : 'ninguno'}, data.ok=${data?.ok}`)
      if (fnError || !data?.ok) {
        let mensajeError = data?.error || 'El pago fue rechazado. Verifica tu tarjeta.'
        if (fnError?.context) {
          try {
            const bodyError = await fnError.context.json()
            mensajeError = bodyError?.error || mensajeError
          } catch (e) { console.error('No se pudo parsear el body del error:', e) }
        }
        logDebug(`finalizarCobro: ERROR de negocio/función — ${mensajeError}`)
        setError(mensajeError)
        setProcesando(false)
        // Si falló el cobro del envío (paso 2) y el del negocio ya se hizo,
        // no hay vuelta atrás desde aquí — este caso no debería pasar porque
        // crear-pago-pedido ya maneja ese fallo sin tumbar el pedido. Este
        // error solo cubre que el propio cobro 1 haya sido rechazado.
        return
      }
      logDebug('finalizarCobro: ÉXITO — llamando onPagoExitoso')
      onPagoExitoso(data)
    } catch (e) {
      logDebug(`finalizarCobro: EXCEPCIÓN atrapada — ${e?.message || e}`)
      console.error('Excepción en finalizarCobro:', e)
      setError('Error al procesar el pago. Intenta de nuevo.')
      setProcesando(false)
    }
  }

  async function pagarConGuardada() {
    if (!cvv || cvv.length < 3) { setError('Ingresa el CVV de tu tarjeta.'); return }
    setProcesando(true)
    setError('')
    try {
      const publicKey = config?.negocioPublicKey || import.meta.env.VITE_MP_PUBLIC_KEY
      const mp = new window.MercadoPago(publicKey, { locale: 'es-MX' })
      const { id: token } = await mp.createCardToken({ cardId: tarjetaGuardada.id, securityCode: cvv })
      const formDataNegocio = {
        token, issuerId: tarjetaGuardada.issuer.id, paymentMethodId: tarjetaGuardada.payment_method.id, installments: 1,
      }
      if (necesitaEnvio) {
        setDatosNegocio(formDataNegocio)
        setProcesando(false)
        setPasoPago('envio')
        setTimeout(() => inicializarFormEnvio(), 0)
        return
      }
      setProcesando(false)
      await finalizarCobro(formDataNegocio, null)
    } catch (e) {
      logDebug(`pagarConGuardada: EXCEPCIÓN atrapada — ${e?.message || e}`)
      console.error('Excepción en pagarConGuardada:', e)
      setError('Error al procesar el pago. Intenta de nuevo.')
      setProcesando(false)
    }
  }

  const inputStyle = {
    width: '100%', height: '48px', background: 'rgba(255,255,255,0.06)',
    border: '0.5px solid rgba(255,255,255,0.15)', borderRadius: '12px',
    padding: '0 14px', color: 'white', fontSize: '15px', fontFamily: 'sans-serif', boxSizing: 'border-box',
  }

  return (
    <div style={{ minHeight: '100vh', background: '#0D0D0D', fontFamily: 'sans-serif', color: 'white' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: '12px', padding: '16px 20px', borderBottom: '0.5px solid rgba(255,255,255,0.1)' }}>
        <button type="button" onClick={onCancelar} style={{ background: 'transparent', color: 'rgba(255,255,255,0.6)', border: 'none', fontSize: '20px', cursor: 'pointer' }}>←</button>
        <h2 style={{ fontSize: '18px', fontWeight: '700' }}>💳 {pasoPago === 'envio' ? 'Pagar envío' : 'Pagar pedido'}</h2>
      </div>
      <div style={{ padding: '20px', display: 'flex', flexDirection: 'column', gap: '16px' }}>

        {/* Cuando hay 2 pagos, se avisa claramente en qué paso va */}
        {necesitaEnvio && (
          <div style={{ display: 'flex', gap: '8px' }}>
            <div style={{ flex: 1, textAlign: 'center', padding: '8px', borderRadius: '10px', background: pasoPago === 'negocio' ? 'rgba(29,158,117,0.15)' : 'rgba(255,255,255,0.04)', border: `1px solid ${pasoPago === 'negocio' ? '#1D9E75' : 'rgba(255,255,255,0.1)'}` }}>
              <p style={{ fontSize: '11px', fontWeight: '700', color: pasoPago === 'negocio' ? '#1D9E75' : 'rgba(255,255,255,0.4)' }}>1. Tu pedido — ${subtotal} MXN</p>
            </div>
            <div style={{ flex: 1, textAlign: 'center', padding: '8px', borderRadius: '10px', background: pasoPago === 'envio' ? 'rgba(29,158,117,0.15)' : 'rgba(255,255,255,0.04)', border: `1px solid ${pasoPago === 'envio' ? '#1D9E75' : 'rgba(255,255,255,0.1)'}` }}>
              <p style={{ fontSize: '11px', fontWeight: '700', color: pasoPago === 'envio' ? '#1D9E75' : 'rgba(255,255,255,0.4)' }}>2. Servicio de entrega — ${costoEnvio} MXN</p>
            </div>
          </div>
        )}

        {/* Desglose de precio — siempre visible, nunca se esconde nada */}
        <div style={{ background: 'rgba(29,158,117,0.08)', border: '0.5px solid rgba(29,158,117,0.2)', borderRadius: '14px', padding: '18px' }}>
          <p style={{ fontSize: '13px', color: 'rgba(255,255,255,0.6)', marginBottom: '10px', fontWeight: '600' }}>{negocio?.nombre}</p>
          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '13px', color: 'rgba(255,255,255,0.6)', marginBottom: '4px' }}>
            <span>Subtotal</span><span>${subtotal} MXN</span>
          </div>
          {costoEnvio > 0 && (
            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '13px', color: 'rgba(255,255,255,0.6)', marginBottom: '4px' }}>
              <span>Envío</span><span>${costoEnvio} MXN</span>
            </div>
          )}
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: '8px', paddingTop: '10px', borderTop: '0.5px solid rgba(255,255,255,0.1)' }}>
            <span style={{ fontSize: '14px', fontWeight: '700', color: 'white' }}>Total a pagar</span>
            <p style={{ fontSize: '26px', fontWeight: '800', color: '#1D9E75' }}>${total} MXN</p>
          </div>
          {necesitaEnvio && (
            <p style={{ fontSize: '11px', color: 'rgba(255,255,255,0.35)', marginTop: '10px', lineHeight: '1.5' }}>
              Se cobra en 2 pagos separados: ${subtotal} MXN por tu pedido, y ${costoEnvio} MXN por el servicio de entrega — te vamos a pedir tu tarjeta 2 veces.
            </p>
          )}
        </div>

        {cargando && (
          <div style={{ textAlign: 'center', padding: '60px 20px', color: 'rgba(255,255,255,0.3)' }}>
            <div style={{ fontSize: '32px', marginBottom: '12px' }}>⏳</div>
            <p>Preparando tu pago seguro...</p>
          </div>
        )}
        {error && (
          <div style={{ textAlign: 'center', padding: '20px' }}>
            <p style={{ color: '#F09595', fontSize: '13px', marginBottom: '16px' }}>{error}</p>
            <button type="button" onClick={iniciarPago} style={{ padding: '12px 24px', background: '#1D9E75', color: 'white', border: 'none', borderRadius: '12px', fontSize: '14px', fontWeight: '600', cursor: 'pointer', fontFamily: 'sans-serif' }}>Reintentar</button>
          </div>
        )}

        {/* ── Paso 1: formulario del negocio ── */}
        {!cargando && !error && pasoPago === 'negocio' && (
          <>
            {tarjetaGuardada && (
              <div style={{ background: 'rgba(55,138,221,0.08)', border: '1px solid rgba(55,138,221,0.3)', borderRadius: '14px', padding: '16px' }}>
                <p style={{ fontSize: '12px', color: '#378ADD', fontWeight: '700', marginBottom: '10px' }}>💳 TARJETA GUARDADA</p>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px' }}>
                  <div>
                    <p style={{ fontSize: '15px', fontWeight: '600' }}>{tarjetaGuardada.payment_method?.name?.toUpperCase()} ···· {tarjetaGuardada.last_four_digits}</p>
                    <p style={{ fontSize: '11px', color: 'rgba(255,255,255,0.4)' }}>Vence {tarjetaGuardada.expiration_month}/{tarjetaGuardada.expiration_year}</p>
                  </div>
                  <button type="button" onClick={() => setUsarGuardada(!usarGuardada)} style={{ fontSize: '12px', color: usarGuardada ? '#1D9E75' : 'rgba(255,255,255,0.4)', background: 'transparent', border: 'none', cursor: 'pointer' }}>
                    {usarGuardada ? '✅ Usar esta' : 'Usar otra'}
                  </button>
                </div>
                {usarGuardada && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                    <input type="number" placeholder="CVV" value={cvv} onChange={e => setCvv(e.target.value)} maxLength={4} style={{ ...inputStyle, width: '120px' }} />
                    <button type="button" onClick={pagarConGuardada} disabled={procesando} style={{ width: '100%', padding: '16px', background: procesando ? 'rgba(29,158,117,0.5)' : '#1D9E75', color: 'white', border: 'none', borderRadius: '14px', fontSize: '16px', fontWeight: '600', cursor: procesando ? 'not-allowed' : 'pointer', fontFamily: 'sans-serif' }}>
                      {procesando ? 'Procesando...' : necesitaEnvio ? `💳 Pagar $${subtotal} MXN (1/2)` : `💳 Pagar $${total} MXN`}
                    </button>
                  </div>
                )}
              </div>
            )}
            {(!tarjetaGuardada || !usarGuardada) && (
              <form id="form-checkout-pedido" onSubmit={(e) => e.preventDefault()} style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                <div id="form-checkout-pedido__cardNumber" style={{ ...inputStyle, display: 'flex', alignItems: 'center' }} />
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
                  <div id="form-checkout-pedido__expirationDate" style={{ ...inputStyle, display: 'flex', alignItems: 'center' }} />
                  <div id="form-checkout-pedido__securityCode" style={{ ...inputStyle, display: 'flex', alignItems: 'center' }} />
                </div>
                <input id="form-checkout-pedido__cardholderName" type="text" placeholder="Nombre en la tarjeta" style={inputStyle} />
                <select id="form-checkout-pedido__issuer" style={{ ...inputStyle, display: 'none' }} />
                <select id="form-checkout-pedido__installments" style={{ ...inputStyle, background: '#1A1A1A' }} />
                {!mpListo && <p style={{ fontSize: '12px', color: 'rgba(255,255,255,0.3)', textAlign: 'center' }}>⏳ Cargando formulario seguro de Mercado Pago...</p>}
                <div style={{ display: 'flex', alignItems: 'center', gap: '10px', padding: '12px', background: 'rgba(255,255,255,0.04)', borderRadius: '10px' }}>
                  <input type="checkbox" id="guardar-pedido" checked={guardarTarjeta} onChange={e => setGuardarTarjeta(e.target.checked)} style={{ width: '18px', height: '18px', accentColor: '#1D9E75', cursor: 'pointer' }} />
                  <label htmlFor="guardar-pedido" style={{ fontSize: '13px', color: 'rgba(255,255,255,0.7)', cursor: 'pointer' }}>💾 Guardar tarjeta para futuros pedidos</label>
                </div>
                <button type="submit" disabled={!mpListo || procesando} style={{ width: '100%', padding: '16px', background: (!mpListo || procesando) ? 'rgba(29,158,117,0.5)' : '#1D9E75', color: 'white', border: 'none', borderRadius: '14px', fontSize: '16px', fontWeight: '600', cursor: (!mpListo || procesando) ? 'not-allowed' : 'pointer', fontFamily: 'sans-serif' }}>
                  {procesando ? 'Procesando...' : !mpListo ? 'Cargando...' : necesitaEnvio ? `💳 Pagar $${subtotal} MXN (1/2)` : `💳 Pagar $${total} MXN`}
                </button>
              </form>
            )}
            <p style={{ fontSize: '11px', color: 'rgba(255,255,255,0.25)', textAlign: 'center' }}>Encriptado por Mercado Pago 🔒</p>
          </>
        )}

        {/* ── Paso 2: formulario del envío (cuenta de Chamba) ── */}
        {!cargando && !error && pasoPago === 'envio' && (
          <>
            <div style={{ background: 'rgba(29,158,117,0.06)', border: '0.5px solid rgba(29,158,117,0.2)', borderRadius: '12px', padding: '12px 16px', fontSize: '12px', color: 'rgba(255,255,255,0.6)', textAlign: 'center' }}>
              ✅ Tu pedido ya está listo para pagarse. Ahora falta el pago del servicio de entrega — puede ser la misma tarjeta.
            </div>
            <form id="form-checkout-envio" onSubmit={(e) => e.preventDefault()} style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
              <div id="form-checkout-envio__cardNumber" style={{ ...inputStyle, display: 'flex', alignItems: 'center' }} />
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
                <div id="form-checkout-envio__expirationDate" style={{ ...inputStyle, display: 'flex', alignItems: 'center' }} />
                <div id="form-checkout-envio__securityCode" style={{ ...inputStyle, display: 'flex', alignItems: 'center' }} />
              </div>
              <input id="form-checkout-envio__cardholderName" type="text" placeholder="Nombre en la tarjeta" style={inputStyle} />
              <select id="form-checkout-envio__issuer" style={{ ...inputStyle, display: 'none' }} />
              <select id="form-checkout-envio__installments" style={{ ...inputStyle, background: '#1A1A1A' }} />
              {!mpEnvioListo && <p style={{ fontSize: '12px', color: 'rgba(255,255,255,0.3)', textAlign: 'center' }}>⏳ Cargando formulario seguro de Mercado Pago...</p>}
              <button type="submit" disabled={!mpEnvioListo || procesando} style={{ width: '100%', padding: '16px', background: (!mpEnvioListo || procesando) ? 'rgba(29,158,117,0.5)' : '#1D9E75', color: 'white', border: 'none', borderRadius: '14px', fontSize: '16px', fontWeight: '600', cursor: (!mpEnvioListo || procesando) ? 'not-allowed' : 'pointer', fontFamily: 'sans-serif' }}>
                {procesando ? 'Procesando...' : !mpEnvioListo ? 'Cargando...' : `💳 Pagar $${costoEnvio} MXN (2/2)`}
              </button>
            </form>
            <p style={{ fontSize: '11px', color: 'rgba(255,255,255,0.25)', textAlign: 'center' }}>Encriptado por Mercado Pago 🔒</p>
          </>
        )}

        {/* 🔍 DIAGNÓSTICO TEMPORAL — fuera de los bloques de !error/pasoPago a
            propósito: antes estaba adentro del paso 2 y desaparecía justo
            cuando saltaba un error, que es el momento en que más hace falta
            verlo. Ahora se queda visible aunque truene el pago. Quitar esto
            una vez que el paso 2 funcione de forma confiable. */}
        {debugEnvio.length > 0 && (
          <div style={{ background: 'rgba(0,0,0,0.4)', border: '0.5px solid rgba(255,255,255,0.15)', borderRadius: '10px', padding: '10px 12px', fontFamily: 'monospace', fontSize: '10px', color: '#8FE89B', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
            {debugEnvio.join('\n')}
          </div>
        )}
      </div>
    </div>
  )
}
