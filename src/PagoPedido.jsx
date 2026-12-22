import { useState, useEffect, useRef } from 'react'
import { supabase } from './supabaseClient'

// Pantalla de cobro para un pedido de chamba-food. Es la versión de
// MetodoPago.jsx para negocios en vez de trabajadores: usa la cuenta de
// Mercado Pago del NEGOCIO (mp_account_id / mp_public_key) para cobrar,
// y el precio final SIEMPRE lo recalcula el servidor (crear-pago-pedido)
// a partir de los precios reales del menú — nunca el número que trae el
// carrito del navegador.
//
// ✅ (dic 2026) — antes, cuando había envío a domicilio, se le pedía la
// tarjeta al cliente DOS VECES (un cobro al negocio, otro aparte a la
// cuenta de Chamba para el envío), porque Mercado Pago no permite dividir
// un mismo cargo entre dos vendedores. Eso causaba que el segundo
// formulario se quedara atorado en "Cargando..." para siempre (dos
// instancias del SDK de Mercado Pago con llaves distintas no conviven bien
// en la misma página) y, de llegar a completarse, cobraba el envío DOS
// veces (el primer cobro ya incluía el total completo). Ahora es un solo
// cobro por el total — crear-pago-pedido reparte el dinero del envío hacia
// la cuenta de Chamba usando application_fee, sin pedir la tarjeta dos
// veces. Igual que Uber/DiDi: un solo cargo al cliente, el reparto pasa
// por dentro.
//
// ✅ FIX (dic 2026) — el texto de los campos de tarjeta se veía negro/gris
// oscuro e ilegible sobre el fondo oscuro de la app. La causa: el SDK de
// Mercado Pago (cardForm con iframe:true) NO acepta un "style" como llave
// hermana de "form" — lo ignora en silencio y usa su color de texto por
// default (oscuro). El style correcto va DENTRO de cada campo, en
// form.cardNumber.style / form.expirationDate.style / etc. También se
// corrigió "placeholder: { color }" (que no es una propiedad válida) por
// la propiedad real "placeholderColor".
//
// ✅ NUEVO (dic 2026) — pago en efectivo para Chamba Food, inspirado en
// cómo DiDi Food maneja sus pedidos en efectivo: para "recoge_cliente" el
// cliente le paga directo al negocio al pasar por su pedido; para
// "domicilio" el repartidor le adelanta el subtotal al negocio al recoger
// y le cobra el total al cliente al entregar. El servidor decide si el
// negocio puede recibir efectivo (si el dueño no superó el tope de deuda
// de comisión pendiente, ver cobrar-pedido/index.ts) — aquí solo se
// muestra u oculta el botón según lo que diga el servidor.
export default function PagoPedido({ negocio, clienteId, items, tipoEntrega, subtotal, costoEnvio, total, ubicacionEntrega, onPagoExitoso, onCancelar }) {
  const [metodoPago, setMetodoPago] = useState(null) // null = aún eligiendo
  const [cargandoOpciones, setCargandoOpciones] = useState(true)
  const [opciones, setOpciones] = useState(null) // { tarjetaDisponible, efectivoDisponible, negocioPublicKey, negocioToken, mpCustomerId, emailCliente }
  const [procesandoEfectivo, setProcesandoEfectivo] = useState(false)

  const [cargando, setCargando] = useState(true)
  const [procesando, setProcesando] = useState(false)
  const [error, setError] = useState('')
  const [mpListo, setMpListo] = useState(false)
  const [tarjetaGuardada, setTarjetaGuardada] = useState(null)
  const [usarGuardada, setUsarGuardada] = useState(false)
  const [cvv, setCvv] = useState('')
  const [guardarTarjeta, setGuardarTarjeta] = useState(true)
  const formRef = useRef(null)

  // Al entrar, solo preguntamos qué métodos de pago puede usar este
  // negocio ahora mismo (NO carga el SDK de Mercado Pago todavía — eso
  // solo hace falta si el cliente elige tarjeta).
  useEffect(() => {
    cargarOpciones()
  }, [])

  useEffect(() => {
    if (metodoPago !== 'tarjeta') return
    iniciarPago()
    return () => {
      if (formRef.current) {
        try { formRef.current.unmount() } catch (e) { console.log('unmount form:', e) }
        formRef.current = null
      }
    }
  }, [metodoPago])

  async function cargarOpciones() {
    setCargandoOpciones(true)
    setError('')
    try {
      const { data, error: fnError } = await supabase.functions.invoke('cobrar-pedido', {
        body: { negocioId: negocio.id, clienteId }
      })
      if (fnError || !data?.ok) {
        setError(data?.error || 'No se pudo preparar el pago.')
        setCargandoOpciones(false)
        return
      }
      setOpciones(data)
      // Si solo hay un método disponible, no hace falta preguntarle al
      // cliente — se pasa directo a esa pantalla.
      if (data.tarjetaDisponible && !data.efectivoDisponible) setMetodoPago('tarjeta')
      if (!data.tarjetaDisponible && data.efectivoDisponible) setMetodoPago('efectivo')
      setCargandoOpciones(false)
    } catch {
      setError('Error de conexión. Intenta de nuevo.')
      setCargandoOpciones(false)
    }
  }

  async function confirmarEfectivo() {
    setProcesandoEfectivo(true)
    setError('')
    try {
      const { data, error: fnError } = await supabase.functions.invoke('crear-pago-pedido', {
        body: {
          negocioId: negocio.id, clienteId, items, tipoEntrega,
          metodoPago: 'efectivo',
          totalEsperado: total,
          ubicacionEntrega: ubicacionEntrega ? { lat: ubicacionEntrega[0], lng: ubicacionEntrega[1] } : null,
        }
      })
      if (fnError || !data?.ok) {
        setError(data?.error || 'No se pudo registrar el pedido en efectivo. Intenta de nuevo.')
        setProcesandoEfectivo(false)
        return
      }
      onPagoExitoso(data)
    } catch (e) {
      console.error('Excepción en confirmarEfectivo:', e)
      setError('Error al procesar el pedido. Intenta de nuevo.')
      setProcesandoEfectivo(false)
    }
  }

  async function iniciarPago() {
    if (formRef.current) {
      try { formRef.current.unmount() } catch (e) { console.log('unmount previo:', e) }
      formRef.current = null
    }
    setMpListo(false)
    setCargando(true)
    setError('')
    try {
      const data = opciones
      if (!data?.negocioToken) {
        setError('Este negocio no tiene cuenta de Mercado Pago conectada.')
        setCargando(false)
        return
      }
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
      if (window.MercadoPago) { inicializarForm(data); resolve(); return }
      const script = document.createElement('script')
      script.src = 'https://sdk.mercadopago.com/js/v2'
      script.onload = () => { inicializarForm(data); resolve() }
      script.onerror = () => { setError('No se pudo cargar Mercado Pago. Verifica tu conexión.'); resolve() }
      document.body.appendChild(script)
    })
  }

  function inicializarForm(data) {
    setTimeout(() => {
      try {
        const publicKey = data?.negocioPublicKey || import.meta.env.VITE_MP_PUBLIC_KEY
        const mp = new window.MercadoPago(publicKey, { locale: 'es-MX' })
        // El style va DENTRO de cada campo (form.cardNumber.style, etc.), no
        // como llave hermana de "form" — ahí el SDK lo ignoraba por completo.
        const estiloCampo = { color: '#FFFFFF', fontSize: '16px', placeholderColor: 'rgba(255,255,255,0.4)' }
        const form = mp.cardForm({
          amount: String(total),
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
              if (err) { console.error('Error montando formulario MP:', err); setError('No se pudo cargar el formulario de pago. Reintenta.'); return }
              setMpListo(true)
            },
            onSubmit: async (event) => {
              event.preventDefault()
              await finalizarCobro(form.getCardFormData())
            },
            onFetching: (resource) => { if (resource === 'installments') setProcesando(false) }
          }
        })
        formRef.current = form
      } catch (e) {
        console.error('Error inicializando MP cardForm:', e)
        setError('No se pudo iniciar el formulario de pago.')
      }
    }, 150)
  }

  async function finalizarCobro(formData) {
    setProcesando(true)
    setError('')
    try {
      const { token, issuerId, paymentMethodId, installments } = formData
      const { data: userData } = await supabase.auth.getUser()
      const email = userData?.user?.email || 'cliente@chamba.mx'
      const { data, error: fnError } = await supabase.functions.invoke('crear-pago-pedido', {
        body: {
          negocioId: negocio.id, clienteId, items, tipoEntrega,
          metodoPago: 'tarjeta',
          token, issuerId, paymentMethodId, installments, email, guardarTarjeta,
          totalEsperado: total,
          ubicacionEntrega: ubicacionEntrega ? { lat: ubicacionEntrega[0], lng: ubicacionEntrega[1] } : null,
        }
      })
      if (fnError || !data?.ok) {
        let mensajeError = data?.error || 'El pago fue rechazado. Verifica tu tarjeta.'
        if (fnError?.context) {
          try {
            const bodyError = await fnError.context.json()
            mensajeError = bodyError?.error || mensajeError
          } catch (e) { console.error('No se pudo parsear el body del error:', e) }
        }
        setError(mensajeError)
        setProcesando(false)
        return
      }
      onPagoExitoso(data)
    } catch (e) {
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
      const publicKey = opciones?.negocioPublicKey || import.meta.env.VITE_MP_PUBLIC_KEY
      const mp = new window.MercadoPago(publicKey, { locale: 'es-MX' })
      const { id: token } = await mp.createCardToken({ cardId: tarjetaGuardada.id, securityCode: cvv })
      await finalizarCobro({
        token, issuerId: tarjetaGuardada.issuer.id, paymentMethodId: tarjetaGuardada.payment_method.id, installments: 1,
      })
    } catch (e) {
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

  // ── Pantalla 0: eligiendo cómo pagar ──
  if (metodoPago === null) {
    return (
      <div style={{ minHeight: '100vh', background: '#0D0D0D', fontFamily: 'sans-serif', color: 'white' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px', padding: '16px 20px', borderBottom: '0.5px solid rgba(255,255,255,0.1)' }}>
          <button type="button" onClick={onCancelar} style={{ background: 'transparent', color: 'rgba(255,255,255,0.6)', border: 'none', fontSize: '20px', cursor: 'pointer' }}>←</button>
          <h2 style={{ fontSize: '18px', fontWeight: '700' }}>¿Cómo vas a pagar?</h2>
        </div>
        <div style={{ padding: '24px', display: 'flex', flexDirection: 'column', gap: '14px' }}>
          <p style={{ fontSize: '15px', color: 'rgba(255,255,255,0.7)', textAlign: 'center', marginBottom: '6px' }}>
            Total: <strong style={{ color: '#1D9E75' }}>${total} MXN</strong>
          </p>
          {cargandoOpciones && (
            <div style={{ textAlign: 'center', padding: '40px 20px', color: 'rgba(255,255,255,0.3)' }}>
              <div style={{ fontSize: '28px', marginBottom: '10px' }}>⏳</div>
              <p>Preparando opciones de pago...</p>
            </div>
          )}
          {!cargandoOpciones && error && (
            <div style={{ textAlign: 'center', padding: '20px' }}>
              <p style={{ color: '#F09595', fontSize: '13px', marginBottom: '16px' }}>{error}</p>
              <button type="button" onClick={cargarOpciones} style={{ padding: '12px 24px', background: '#1D9E75', color: 'white', border: 'none', borderRadius: '12px', fontSize: '14px', fontWeight: '600', cursor: 'pointer', fontFamily: 'sans-serif' }}>Reintentar</button>
            </div>
          )}
          {!cargandoOpciones && !error && opciones?.tarjetaDisponible && (
            <button type="button" onClick={() => setMetodoPago('tarjeta')} style={{ width: '100%', padding: '18px', background: '#1D9E75', color: 'white', border: 'none', borderRadius: '14px', fontSize: '16px', fontWeight: '600', cursor: 'pointer', fontFamily: 'sans-serif' }}>
              💳 Pagar con tarjeta — protegido por Mercado Pago
            </button>
          )}
          {!cargandoOpciones && !error && opciones?.efectivoDisponible && (
            <button type="button" onClick={() => setMetodoPago('efectivo')} style={{ width: '100%', padding: '18px', background: 'rgba(232,160,48,0.12)', color: '#E8A030', border: '1px solid rgba(232,160,48,0.4)', borderRadius: '14px', fontSize: '16px', fontWeight: '600', cursor: 'pointer', fontFamily: 'sans-serif' }}>
              💵 {tipoEntrega === 'domicilio' ? 'Pagar en efectivo al repartidor' : 'Pagar en efectivo al recoger'}
            </button>
          )}
        </div>
      </div>
    )
  }

  // ── Pantalla efectivo ──
  if (metodoPago === 'efectivo') {
    return (
      <div style={{ minHeight: '100vh', background: '#0D0D0D', fontFamily: 'sans-serif', color: 'white' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px', padding: '16px 20px', borderBottom: '0.5px solid rgba(255,255,255,0.1)' }}>
          <button type="button" onClick={() => setMetodoPago(null)} style={{ background: 'transparent', color: 'rgba(255,255,255,0.6)', border: 'none', fontSize: '20px', cursor: 'pointer' }}>←</button>
          <h2 style={{ fontSize: '18px', fontWeight: '700' }}>💵 Pago en efectivo</h2>
        </div>
        <div style={{ padding: '24px', display: 'flex', flexDirection: 'column', gap: '16px' }}>
          <div style={{ background: 'rgba(232,160,48,0.08)', border: '0.5px solid rgba(232,160,48,0.3)', borderRadius: '14px', padding: '18px' }}>
            <p style={{ fontSize: '14px', color: 'rgba(255,255,255,0.7)', marginBottom: '4px', fontWeight: '600' }}>{negocio?.nombre}</p>
            <p style={{ fontSize: '28px', fontWeight: '800', color: '#E8A030', marginBottom: '8px' }}>${total} MXN</p>
            <p style={{ fontSize: '13px', color: 'rgba(255,255,255,0.5)', lineHeight: '1.5' }}>
              {tipoEntrega === 'domicilio'
                ? 'El repartidor te cobrará el total en efectivo cuando te entregue tu pedido (ya incluye el envío). Este pago no queda protegido por Chamba como el de tarjeta.'
                : 'Le pagas directo al negocio en efectivo cuando pases a recoger tu pedido. Este pago no queda protegido por Chamba como el de tarjeta.'}
            </p>
          </div>
          {error && <p style={{ color: '#F09595', fontSize: '13px', textAlign: 'center' }}>{error}</p>}
          <button type="button" onClick={confirmarEfectivo} disabled={procesandoEfectivo}
            style={{ width: '100%', padding: '16px', background: procesandoEfectivo ? 'rgba(232,160,48,0.5)' : '#E8A030', color: 'white', border: 'none', borderRadius: '14px', fontSize: '16px', fontWeight: '600', cursor: procesandoEfectivo ? 'not-allowed' : 'pointer', fontFamily: 'sans-serif' }}>
            {procesandoEfectivo ? 'Confirmando...' : `💵 Confirmar — pagaré $${total} en efectivo`}
          </button>
        </div>
      </div>
    )
  }

  // ── Pantalla tarjeta (la de siempre) ──
  return (
    <div style={{ minHeight: '100vh', background: '#0D0D0D', fontFamily: 'sans-serif', color: 'white' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: '12px', padding: '16px 20px', borderBottom: '0.5px solid rgba(255,255,255,0.1)' }}>
        <button type="button" onClick={onCancelar} style={{ background: 'transparent', color: 'rgba(255,255,255,0.6)', border: 'none', fontSize: '20px', cursor: 'pointer' }}>←</button>
        <h2 style={{ fontSize: '18px', fontWeight: '700' }}>💳 Pagar pedido</h2>
      </div>
      <div style={{ padding: '20px', display: 'flex', flexDirection: 'column', gap: '16px' }}>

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

        {!cargando && !error && (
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
                      {procesando ? 'Procesando...' : `💳 Pagar $${total} MXN`}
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
                  {procesando ? 'Procesando...' : !mpListo ? 'Cargando...' : `💳 Pagar $${total} MXN`}
                </button>
              </form>
            )}
            <p style={{ fontSize: '11px', color: 'rgba(255,255,255,0.25)', textAlign: 'center' }}>Encriptado por Mercado Pago 🔒</p>
          </>
        )}
      </div>
    </div>
  )
}
