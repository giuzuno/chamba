import { useState, useEffect, useRef } from 'react'
import { supabase } from './supabaseClient'
import { enviarNotificacionCompleta } from './guardarNotificacion'

// ✅ FIX (dic 2026) — mismo problema que en PagoPedido.jsx: el texto de los
// campos de tarjeta se veía negro/ilegible sobre el fondo oscuro. Causa: el
// SDK de Mercado Pago (cardForm con iframe:true) no acepta un "style" como
// llave hermana de "form" — lo ignoraba en silencio y usaba su color de
// texto por default (oscuro). El style correcto va DENTRO de cada campo,
// en form.cardNumber.style / form.expirationDate.style / etc. También se
// corrigió "placeholder: { color }" (no es una propiedad válida) por la
// propiedad real "placeholderColor".
// ✅ (dic 2026) — tope de deuda acumulada por comisiones de efectivo, igual
// que Uber/DiDi bloquean nuevos pedidos en efectivo cuando el repartidor
// acumula demasiado saldo pendiente. Pasado este monto, se oculta la opción
// de efectivo hasta que el trabajador vuelva a cobrar con tarjeta y la baje.
const TOPE_DEUDA_EFECTIVO = 300

export default function MetodoPago({ trabajo, onPagoExitoso, onCancelar }) {
  // ✅ (dic 2026) — efectivo ahora disponible para TODAS las categorías de
  // trabajo, no solo viajes/mandados (antes se forzaba 'tarjeta' de una vez
  // para el resto de los oficios).
  const [metodoPago, setMetodoPago] = useState(null)
  const [deudaTrabajador, setDeudaTrabajador] = useState(null) // null = aún no se consultó
  const [procesandoEfectivo, setProcesandoEfectivo] = useState(false)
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

  // ✅ (dic 2026) — consulta la deuda acumulada del trabajador para decidir si
  // mostrar o no la opción de pagar en efectivo (ver TOPE_DEUDA_EFECTIVO).
  useEffect(() => {
    let activo = true
    supabase.from('usuarios').select('deuda_comision_efectivo').eq('id', trabajo.trabajador_id).maybeSingle()
      .then(({ data }) => {
        if (activo) setDeudaTrabajador(Number(data?.deuda_comision_efectivo) || 0)
      })
    return () => { activo = false }
  }, [trabajo.trabajador_id])

  async function confirmarEfectivo() {
    setProcesandoEfectivo(true)
    setError('')
    const { error: updError } = await supabase.from('trabajos').update({
      metodo_pago: 'efectivo',
      pago_status: 'efectivo',
    }).eq('id', trabajo.id)
    if (updError) {
      setError('No se pudo registrar el pago en efectivo. Intenta de nuevo.')
      setProcesandoEfectivo(false)
      return
    }
    // ✅ FIX (dic 2026) — esto nunca avisaba al trabajador; solo actualizaba
    // la base de datos. Sin esto, el trabajador no se enteraba de que el
    // cliente ya decidió pagar en efectivo hasta que abriera la app y la
    // suscripción en tiempo real le refrescara la pantalla sola.
    await enviarNotificacionCompleta({
      usuarioId: trabajo.trabajador_id,
      titulo: '💵 El cliente pagará en efectivo',
      cuerpo: `Tu ${trabajo.categoria} por $${monto} MXN se pagará en efectivo al terminar. Ya puedes ir a trabajar.`,
      tipo: 'pago_efectivo',
      trabajoId: trabajo.id,
    })
    onPagoExitoso()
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
      const { data, error: fnError } = await supabase.functions.invoke('cobrar-trabajo', {
        body: { trabajoId: trabajo.id }
      })
      if (fnError || !data?.ok) {
        setError(data?.error || 'No se pudo iniciar el pago.')
        setCargando(false)
        return
      }
      setConfig(data)
      if (data.mpCustomerId) {
        await cargarTarjetaGuardada(data.mpCustomerId, data.trabajadorToken)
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
        const publicKey = data?.trabajadorPublicKey || import.meta.env.VITE_MP_PUBLIC_KEY
        const mp = new window.MercadoPago(publicKey, { locale: 'es-MX' })
        // El style va DENTRO de cada campo (form.cardNumber.style, etc.), no
        // como llave hermana de "form" — ahí el SDK lo ignoraba por completo.
        const estiloCampo = { color: '#FFFFFF', fontSize: '16px', placeholderColor: 'rgba(255,255,255,0.4)' }
        const form = mp.cardForm({
          amount: String(data?.monto || trabajo.precio_acordado || trabajo.presupuesto),
          iframe: true,
          form: {
            id: 'form-checkout',
            cardNumber: { id: 'form-checkout__cardNumber', placeholder: 'Número de tarjeta', style: estiloCampo },
            expirationDate: { id: 'form-checkout__expirationDate', placeholder: 'MM/YY', style: estiloCampo },
            securityCode: { id: 'form-checkout__securityCode', placeholder: 'CVV', style: estiloCampo },
            cardholderName: { id: 'form-checkout__cardholderName', placeholder: 'Nombre en la tarjeta' },
            issuer: { id: 'form-checkout__issuer' },
            installments: { id: 'form-checkout__installments' },
          },
          callbacks: {
            onFormMounted: (err) => {
              if (err) { console.error('Error montando formulario MP:', err); setError('No se pudo cargar el formulario de pago. Reintenta.'); return }
              setMpListo(true)
            },
            onSubmit: async (event) => {
              event.preventDefault()
              console.log('onSubmit disparado')
              await procesarPago(form.getCardFormData())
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

  async function procesarPago(formData) {
    setProcesando(true)
    setError('')
    try {
      const { token, issuerId, paymentMethodId, installments } = formData
      const { data: userData } = await supabase.auth.getUser()
      const email = userData?.user?.email || 'cliente@chamba.mx'
      const { data, error: fnError } = await supabase.functions.invoke('crear-pago-mp', {
        body: { trabajoId: trabajo.id, token, issuerId, paymentMethodId, installments, email, guardarTarjeta }
      })
      if (fnError || !data?.ok) {
        console.error('fnError completo:', fnError)
        let mensajeError = data?.error || 'El pago fue rechazado. Verifica tu tarjeta.'
        if (fnError?.context) {
          try {
            const bodyError = await fnError.context.json()
            console.error('Body del error de MP:', bodyError)
            mensajeError = bodyError?.error || mensajeError
          } catch (e) { console.error('No se pudo parsear el body del error:', e) }
        }
        setError(mensajeError)
        setProcesando(false)
        return
      }
      onPagoExitoso()
    } catch {
      setError('Error al procesar el pago. Intenta de nuevo.')
      setProcesando(false)
    }
  }

  async function pagarConGuardada() {
    if (!cvv || cvv.length < 3) { setError('Ingresa el CVV de tu tarjeta.'); return }
    setProcesando(true)
    setError('')
    try {
      const publicKey = config?.trabajadorPublicKey || import.meta.env.VITE_MP_PUBLIC_KEY
      const mp = new window.MercadoPago(publicKey, { locale: 'es-MX' })
      const { id: token } = await mp.createCardToken({ cardId: tarjetaGuardada.id, securityCode: cvv })
      const { data: userData } = await supabase.auth.getUser()
      const { data, error: fnError } = await supabase.functions.invoke('crear-pago-mp', {
        body: { trabajoId: trabajo.id, token, issuerId: tarjetaGuardada.issuer.id, paymentMethodId: tarjetaGuardada.payment_method.id, installments: 1, email: userData?.user?.email || 'cliente@chamba.mx', guardarTarjeta: false }
      })
      if (fnError || !data?.ok) { setError(data?.error || 'El pago fue rechazado.'); setProcesando(false); return }
      onPagoExitoso()
    } catch {
      setError('Error al procesar el pago. Intenta de nuevo.')
      setProcesando(false)
    }
  }

  const monto = Number(trabajo.precio_acordado || trabajo.presupuesto)

  if (metodoPago === null) {
    return (
      <div style={{ minHeight: '100vh', background: '#0D0D0D', fontFamily: 'sans-serif', color: 'white' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px', padding: '16px 20px', borderBottom: '0.5px solid rgba(255,255,255,0.1)' }}>
          <button type="button" onClick={onCancelar} style={{ background: 'transparent', color: 'rgba(255,255,255,0.6)', border: 'none', fontSize: '20px', cursor: 'pointer' }}>←</button>
          <h2 style={{ fontSize: '18px', fontWeight: '700' }}>¿Cómo vas a pagar?</h2>
        </div>
        <div style={{ padding: '24px', display: 'flex', flexDirection: 'column', gap: '14px' }}>
          <p style={{ fontSize: '15px', color: 'rgba(255,255,255,0.7)', textAlign: 'center', marginBottom: '6px' }}>
            Total: <strong style={{ color: '#1D9E75' }}>${monto} MXN</strong>
          </p>
          <button type="button" onClick={() => setMetodoPago('tarjeta')} style={{ width: '100%', padding: '18px', background: '#1D9E75', color: 'white', border: 'none', borderRadius: '14px', fontSize: '16px', fontWeight: '600', cursor: 'pointer', fontFamily: 'sans-serif' }}>
            💳 Pagar con tarjeta — protegido hasta confirmar
          </button>
          {deudaTrabajador !== null && deudaTrabajador < TOPE_DEUDA_EFECTIVO && (
            <button type="button" onClick={() => setMetodoPago('efectivo')} style={{ width: '100%', padding: '18px', background: 'rgba(232,160,48,0.12)', color: '#E8A030', border: '1px solid rgba(232,160,48,0.4)', borderRadius: '14px', fontSize: '16px', fontWeight: '600', cursor: 'pointer', fontFamily: 'sans-serif' }}>
              💵 Pagar en efectivo al trabajador
            </button>
          )}
        </div>
      </div>
    )
  }

  if (metodoPago === 'efectivo') {
    return (
      <div style={{ minHeight: '100vh', background: '#0D0D0D', fontFamily: 'sans-serif', color: 'white' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px', padding: '16px 20px', borderBottom: '0.5px solid rgba(255,255,255,0.1)' }}>
          <button type="button" onClick={() => setMetodoPago(null)} style={{ background: 'transparent', color: 'rgba(255,255,255,0.6)', border: 'none', fontSize: '20px', cursor: 'pointer' }}>←</button>
          <h2 style={{ fontSize: '18px', fontWeight: '700' }}>💵 Pago en efectivo</h2>
        </div>
        <div style={{ padding: '24px', display: 'flex', flexDirection: 'column', gap: '16px' }}>
          <div style={{ background: 'rgba(232,160,48,0.08)', border: '0.5px solid rgba(232,160,48,0.3)', borderRadius: '14px', padding: '18px' }}>
            <p style={{ fontSize: '14px', color: 'rgba(255,255,255,0.7)', marginBottom: '4px', fontWeight: '600' }}>{trabajo.categoria}</p>
            <p style={{ fontSize: '28px', fontWeight: '800', color: '#E8A030', marginBottom: '8px' }}>${monto} MXN</p>
            <p style={{ fontSize: '13px', color: 'rgba(255,255,255,0.5)', lineHeight: '1.5' }}>
              Le pagas directo al trabajador en efectivo cuando termine. Este pago no queda protegido por Chamba como el de tarjeta.
            </p>
          </div>
          {error && <p style={{ color: '#F09595', fontSize: '13px', textAlign: 'center' }}>{error}</p>}
          <button type="button" onClick={confirmarEfectivo} disabled={procesandoEfectivo}
            style={{ width: '100%', padding: '16px', background: procesandoEfectivo ? 'rgba(232,160,48,0.5)' : '#E8A030', color: 'white', border: 'none', borderRadius: '14px', fontSize: '16px', fontWeight: '600', cursor: procesandoEfectivo ? 'not-allowed' : 'pointer', fontFamily: 'sans-serif' }}>
            {procesandoEfectivo ? 'Confirmando...' : `💵 Confirmar — pagaré $${monto} en efectivo`}
          </button>
        </div>
      </div>
    )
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
        <h2 style={{ fontSize: '18px', fontWeight: '700' }}>💳 Pagar trabajo</h2>
      </div>
      <div style={{ padding: '20px', display: 'flex', flexDirection: 'column', gap: '16px' }}>
        {config && (
          <div style={{ background: 'rgba(29,158,117,0.08)', border: '0.5px solid rgba(29,158,117,0.2)', borderRadius: '14px', padding: '18px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <div>
              <p style={{ fontSize: '14px', color: 'rgba(255,255,255,0.7)', marginBottom: '4px', fontWeight: '600' }}>{trabajo.categoria}</p>
              <p style={{ fontSize: '11px', color: 'rgba(255,255,255,0.3)' }}>🔐 Retenido hasta confirmar el trabajo</p>
            </div>
            <p style={{ fontSize: '28px', fontWeight: '800', color: '#1D9E75' }}>${config.totalCliente} MXN</p>
          </div>
        )}
        {!cargando && !error && (
          <div style={{ background: 'rgba(55,138,221,0.08)', border: '0.5px solid rgba(55,138,221,0.25)', borderRadius: '12px', padding: '12px 14px', display: 'flex', gap: '10px', alignItems: 'flex-start' }}>
            <span style={{ fontSize: '16px', flexShrink: 0 }}>ℹ️</span>
            <p style={{ fontSize: '12px', color: 'rgba(255,255,255,0.6)', lineHeight: '1.5' }}>
              Para poder retener tu pago de forma protegida hasta que confirmes el trabajo, aceptamos <strong style={{ color: 'rgba(255,255,255,0.8)' }}>tarjetas de crédito de bancos tradicionales</strong> (BBVA, Santander, Banorte, HSBC, Citibanamex, Banregio, etc.). Tarjetas de débito o de bancos 100% digitales (como Openbank, Nu, etc.) pueden no ser compatibles.
            </p>
          </div>
        )}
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
                      {procesando ? 'Procesando...' : `💳 Pagar $${config?.totalCliente} MXN`}
                    </button>
                  </div>
                )}
              </div>
            )}
            {(!tarjetaGuardada || !usarGuardada) && (
              <form id="form-checkout" onSubmit={(e) => e.preventDefault()} style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                <div id="form-checkout__cardNumber" style={{ ...inputStyle, display: 'flex', alignItems: 'center' }} />
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
                  <div id="form-checkout__expirationDate" style={{ ...inputStyle, display: 'flex', alignItems: 'center' }} />
                  <div id="form-checkout__securityCode" style={{ ...inputStyle, display: 'flex', alignItems: 'center' }} />
                </div>
                <input id="form-checkout__cardholderName" type="text" placeholder="Nombre en la tarjeta" style={inputStyle} />
                <select id="form-checkout__issuer" style={{ ...inputStyle, display: 'none' }} />
                <select id="form-checkout__installments" style={{ ...inputStyle, background: '#1A1A1A' }} />
                {!mpListo && <p style={{ fontSize: '12px', color: 'rgba(255,255,255,0.3)', textAlign: 'center' }}>⏳ Cargando formulario seguro de Mercado Pago...</p>}
                <div style={{ display: 'flex', alignItems: 'center', gap: '10px', padding: '12px', background: 'rgba(255,255,255,0.04)', borderRadius: '10px' }}>
                  <input type="checkbox" id="guardar" checked={guardarTarjeta} onChange={e => setGuardarTarjeta(e.target.checked)} style={{ width: '18px', height: '18px', accentColor: '#1D9E75', cursor: 'pointer' }} />
                  <label htmlFor="guardar" style={{ fontSize: '13px', color: 'rgba(255,255,255,0.7)', cursor: 'pointer' }}>💾 Guardar tarjeta para futuros pagos</label>
                </div>
                <button type="submit" disabled={!mpListo || procesando} style={{ width: '100%', padding: '16px', background: (!mpListo || procesando) ? 'rgba(29,158,117,0.5)' : '#1D9E75', color: 'white', border: 'none', borderRadius: '14px', fontSize: '16px', fontWeight: '600', cursor: (!mpListo || procesando) ? 'not-allowed' : 'pointer', fontFamily: 'sans-serif' }}>
                  {procesando ? 'Procesando...' : mpListo ? `💳 Pagar $${config?.totalCliente || trabajo.presupuesto} MXN` : 'Cargando...'}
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
