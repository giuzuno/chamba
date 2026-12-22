import { useState, useEffect } from 'react'
import { supabase } from './supabaseClient'
import { MapContainer, TileLayer, Marker, useMapEvents } from 'react-leaflet'
import 'leaflet/dist/leaflet.css'
import { esZonaIstmo, distanciaKm, calcularCostoEnvioPorZona } from './zonaIstmo'
import { enviarNotificacionCompleta } from './guardarNotificacion'
import PagoPedido from './PagoPedido'

const ICONOS_CATEGORIA = {
  tiendita: '🏪', restaurante: '🍽️', antojitos: '🌮', panaderia: '🥖', snacks: '🍬', otro: '✨',
}

// Envío por zonas de distancia entre el negocio y el punto de entrega
// (0-3km $25, 3-6km $40, 6km+ $60). Si por algo no sabemos la ubicación
// del negocio, caemos a la zona media ($40) para no bloquear el pedido.
// OJO: el mismo criterio vive duplicado en crear-pago-pedido/index.ts
// (Deno no puede importar este archivo) — si cambias los números, cambia
// los dos lugares.
const COSTO_ENVIO_FALLBACK = 40

function MarcarEnMapa({ posicion, onMover }) {
  useMapEvents({
    click(e) { onMover([e.latlng.lat, e.latlng.lng]) },
  })
  return posicion ? <Marker position={posicion} /> : null
}

export default function VerNegocios({ userId, onVolver, modo = 'comida' }) {
  const [negocios, setNegocios] = useState([])
  const [loading, setLoading] = useState(true)
  const [miUbicacion, setMiUbicacion] = useState(null) // [lat, lng] del cliente, para ordenar la lista por cercanía
  const [negocioSeleccionado, setNegocioSeleccionado] = useState(null)
  const [productos, setProductos] = useState([])
  const [cargandoProductos, setCargandoProductos] = useState(false)

  const [carrito, setCarrito] = useState([]) // [{ producto, cantidad }]
  const [mostrarCheckout, setMostrarCheckout] = useState(false)
  const [mostrarPago, setMostrarPago] = useState(false)
  const [tipoEntrega, setTipoEntrega] = useState('domicilio')
  const [ubicacionEntrega, setUbicacionEntrega] = useState(null)
  const [direccionEntrega, setDireccionEntrega] = useState('')
  const [fueraDeZona, setFueraDeZona] = useState(false)
  const [enviandoPedido, setEnviandoPedido] = useState(false)
  const [errorPedido, setErrorPedido] = useState('')
  const [pedidoExitoso, setPedidoExitoso] = useState(false)

  useEffect(() => {
    cargarNegocios()
    // Para mostrar primero los negocios más cercanos al cliente en la lista.
    // Si no da permiso de ubicación, caemos al centro del Istmo y el orden
    // queda aproximado en vez de exacto — no bloquea la pantalla.
    navigator.geolocation.getCurrentPosition(
      (pos) => setMiUbicacion([pos.coords.latitude, pos.coords.longitude]),
      () => setMiUbicacion([16.1833, -95.2000])
    )
  }, [])

  // Si vacían el carrito desde la pantalla de checkout, no tiene sentido
  // seguir ahí parados — regresamos solos al menú.
  useEffect(() => {
    if (mostrarCheckout && carrito.length === 0) setMostrarCheckout(false)
  }, [carrito, mostrarCheckout])

  useEffect(() => {
    if (mostrarCheckout && tipoEntrega === 'domicilio' && !ubicacionEntrega) {
      navigator.geolocation.getCurrentPosition(
        (pos) => setUbicacionEntrega([pos.coords.latitude, pos.coords.longitude]),
        () => setUbicacionEntrega([16.1833, -95.2000])
      )
    }
  }, [mostrarCheckout, tipoEntrega])

  async function cargarNegocios() {
    // "comida" = restaurantes/antojitos/panaderías/otro; "compras" = solo tienditas.
    let query = supabase.from('negocios_publico').select('*').order('abierto_ahora', { ascending: false })
    query = modo === 'compras' ? query.eq('categoria', 'tiendita') : query.neq('categoria', 'tiendita')
    const { data } = await query
    if (data) setNegocios(data)
    setLoading(false)
  }

  async function verMenu(negocio) {
    setNegocioSeleccionado(negocio)
    setCarrito([]) // el carrito es por negocio — cambiar de negocio limpia el carrito actual
    setCargandoProductos(true)
    const { data } = await supabase.from('productos_menu').select('*').eq('negocio_id', negocio.id).eq('disponible', true).order('creado_en', { ascending: false })
    if (data) setProductos(data)
    setCargandoProductos(false)
  }

  function agregarAlCarrito(producto) {
    setCarrito(prev => {
      const existe = prev.find(c => c.producto.id === producto.id)
      if (existe) return prev.map(c => c.producto.id === producto.id ? { ...c, cantidad: c.cantidad + 1 } : c)
      return [...prev, { producto, cantidad: 1 }]
    })
  }

  function quitarDelCarrito(productoId) {
    setCarrito(prev => {
      const existe = prev.find(c => c.producto.id === productoId)
      if (existe?.cantidad === 1) return prev.filter(c => c.producto.id !== productoId)
      return prev.map(c => c.producto.id === productoId ? { ...c, cantidad: c.cantidad - 1 } : c)
    })
  }

  function cantidadEnCarrito(productoId) {
    return carrito.find(c => c.producto.id === productoId)?.cantidad || 0
  }

  const subtotal = carrito.reduce((sum, c) => sum + c.producto.precio * c.cantidad, 0)

  function calcularEnvio() {
    if (tipoEntrega !== 'domicilio') return 0
    if (!ubicacionEntrega || !negocioSeleccionado?.lat || !negocioSeleccionado?.lng) return COSTO_ENVIO_FALLBACK
    const km = distanciaKm(ubicacionEntrega[0], ubicacionEntrega[1], negocioSeleccionado.lat, negocioSeleccionado.lng)
    return calcularCostoEnvioPorZona(km)
  }

  const costoEnvio = calcularEnvio()
  const total = subtotal + costoEnvio

  // Lista de negocios ordenada por cercanía al cliente — los más cerca
  // siempre arriba. Los que no tienen lat/lng guardado (o mientras no
  // sabemos la ubicación del cliente) se quedan al final, no desaparecen.
  const negociosOrdenados = miUbicacion
    ? [...negocios].sort((a, b) => {
        const distA = (a.lat != null && a.lng != null) ? distanciaKm(miUbicacion[0], miUbicacion[1], a.lat, a.lng) : Infinity
        const distB = (b.lat != null && b.lng != null) ? distanciaKm(miUbicacion[0], miUbicacion[1], b.lat, b.lng) : Infinity
        return distA - distB
      })
    : negocios

  function moverPin(nuevaPos) {
    const [lat, lng] = nuevaPos
    if (!esZonaIstmo(lat, lng)) { setFueraDeZona(true); return }
    setFueraDeZona(false)
    setUbicacionEntrega(nuevaPos)
  }

  // Antes esto insertaba el pedido directo. Ahora primero se cobra
  // (PagoPedido) y solo si el pago se cobró de verdad se crea el pedido —
  // así el negocio nunca ve un pedido que nadie pagó.
  function irAPagar() {
    setErrorPedido('')
    if (carrito.length === 0) { setErrorPedido('Tu carrito está vacío'); return }
    if (tipoEntrega === 'domicilio' && (!ubicacionEntrega || fueraDeZona)) {
      setErrorPedido('Marca en el mapa dónde quieres que te lo lleven'); return
    }
    setMostrarPago(true)
  }

  async function finalizarPedidoConPago(resultadoPago) {
    setEnviandoPedido(true)
    setErrorPedido('')

    // A partir de aquí usamos los números que regresó el servidor al
    // cobrar (resultadoPago), no los del carrito — son los que de verdad
    // se cobraron.
    const { pagoId, subtotal: subtotalCobrado, costoEnvio: envioCobrado, total: totalCobrado, comisionChamba, items: itemsCobrados, metodoPago } = resultadoPago
    const esEfectivo = metodoPago === 'efectivo'

    // ✅ (dic 2026) — ya no hay un cobro aparte para el envío: todo se cobra
    // en un solo cargo (ver crear-pago-pedido), y el dinero del envío queda
    // en la cuenta de Chamba vía application_fee, listo para pagarle al
    // repartidor que tome la entrega. Por eso envio_mp_payment_id apunta al
    // mismo pagoId, y envio_pago_status siempre es 'pagado' si llegamos
    // hasta aquí (si el cobro único falló, ni siquiera se llega a esta
    // función — ver el manejo de error en PagoPedido.jsx).
    //
    // ✅ NUEVO (dic 2026) — pedidos en efectivo: no hay pagoId (nunca pasó
    // por Mercado Pago). envio_pago_status queda como 'efectivo' para que
    // PanelRepartidor.jsx sepa que debe adelantarle el subtotal al negocio
    // en efectivo al recoger, y cobrarle el total al cliente al entregar.
    let viajeEntregaId = null
    if (tipoEntrega === 'domicilio') {
      const { data: viaje, error: errorViaje } = await supabase.from('viajes_entrega').insert({
        cliente_id: userId,
        direccion_entrega: direccionEntrega || null,
        lat: ubicacionEntrega[0],
        lng: ubicacionEntrega[1],
        status: 'buscando_repartidor',
        costo_envio: envioCobrado,
        subtotal_productos: subtotalCobrado,
        total: totalCobrado,
        envio_mp_payment_id: esEfectivo ? null : String(pagoId),
        envio_pago_status: esEfectivo ? 'efectivo' : 'pagado',
      }).select().single()
      if (errorViaje) {
        // El cobro YA se hizo — esto es grave: no se pudo registrar el viaje.
        console.error('PAGO_COBRADO_SIN_VIAJE', JSON.stringify({ pagoId, negocioId: negocioSeleccionado.id, clienteId: userId }))
        setErrorPedido(`Tu pago de $${totalCobrado} MXN sí se realizó, pero hubo un error al registrar tu pedido. Escríbenos con este folio de pago: ${pagoId}`)
        setEnviandoPedido(false)
        return
      }
      viajeEntregaId = viaje.id
    }

    const { error: errorPedidoInsert } = await supabase.from('pedidos').insert({
      negocio_id: negocioSeleccionado.id,
      cliente_id: userId,
      viaje_entrega_id: viajeEntregaId,
      items: itemsCobrados,
      subtotal: subtotalCobrado,
      costo_envio: envioCobrado,
      total: totalCobrado,
      tipo_entrega: tipoEntrega,
      status: 'pendiente',
      pago_status: esEfectivo ? 'efectivo' : 'pagado',
      mp_payment_id: esEfectivo ? null : String(pagoId),
      comision_chamba: comisionChamba,
    })

    if (errorPedidoInsert) {
      // Mismo caso grave: el pago ya se hizo pero el pedido no se pudo guardar.
      console.error('PAGO_COBRADO_SIN_PEDIDO', JSON.stringify({ pagoId, negocioId: negocioSeleccionado.id, clienteId: userId }))
      setErrorPedido(`Tu pago de $${totalCobrado} MXN sí se realizó, pero hubo un error al registrar tu pedido. Escríbenos con este folio de pago: ${pagoId}`)
      setEnviandoPedido(false)
      return
    }

    // Avisarle al negocio que le llegó un pedido nuevo
    await enviarNotificacionCompleta({
      usuarioId: negocioSeleccionado.usuario_id,
      titulo: esEfectivo ? '🍽️💵 ¡Nuevo pedido en efectivo!' : '🍽️ ¡Nuevo pedido pagado!',
      cuerpo: esEfectivo
        ? `Te llegó un pedido de $${subtotalCobrado} MXN en efectivo — ${tipoEntrega === 'domicilio' ? 'el repartidor te lo paga al recogerlo' : 'el cliente te paga al pasar por él'}.`
        : `Te llegó un pedido de $${subtotalCobrado} MXN — ${tipoEntrega === 'domicilio' ? 'a domicilio' : 'el cliente pasa a recogerlo'}.`,
      tipo: 'general',
    })

    setEnviandoPedido(false)
    setMostrarPago(false)
    setPedidoExitoso(true)
  }

  function reiniciarTodo() {
    setPedidoExitoso(false)
    setMostrarCheckout(false)
    setMostrarPago(false)
    setCarrito([])
    setNegocioSeleccionado(null)
    setTipoEntrega('domicilio')
    setUbicacionEntrega(null)
    setDireccionEntrega('')
  }

  // ── Pantalla de pago ──
  if (mostrarPago) {
    return (
      <PagoPedido
        negocio={negocioSeleccionado}
        clienteId={userId}
        items={carrito.map(c => ({ productoId: c.producto.id, cantidad: c.cantidad }))}
        tipoEntrega={tipoEntrega}
        subtotal={subtotal}
        costoEnvio={costoEnvio}
        total={total}
        ubicacionEntrega={tipoEntrega === 'domicilio' ? ubicacionEntrega : null}
        onPagoExitoso={finalizarPedidoConPago}
        onCancelar={() => setMostrarPago(false)}
      />
    )
  }

  // ── Pantalla de éxito ──
  if (pedidoExitoso) {
    return (
      <div style={{ minHeight: '100vh', background: '#0D0D0D', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', fontFamily: 'sans-serif', color: 'white', padding: '24px', textAlign: 'center' }}>
        <div style={{ fontSize: '64px', marginBottom: '20px' }}>🎉</div>
        <h2 style={{ fontSize: '22px', fontWeight: '800', color: '#1D9E75', marginBottom: '10px' }}>¡Pedido pagado y enviado!</h2>
        <p style={{ color: 'rgba(255,255,255,0.5)', maxWidth: '280px', marginBottom: '28px' }}>
          {tipoEntrega === 'domicilio' ? 'El negocio ya lo recibió. En cuanto empiece a prepararlo, te avisamos.' : 'El negocio ya lo recibió. Te avisamos cuando esté listo para que pases por él.'}
        </p>
        <button type="button" onClick={reiniciarTodo} style={{ background: '#1D9E75', color: 'white', border: 'none', borderRadius: '12px', padding: '14px 28px', fontSize: '15px', fontWeight: '600', cursor: 'pointer', fontFamily: 'sans-serif' }}>
          Ver más negocios
        </button>
      </div>
    )
  }

  // ── Checkout ──
  if (mostrarCheckout) {
    return (
      <div style={{ minHeight: '100vh', background: '#0D0D0D', fontFamily: 'sans-serif', color: 'white' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px', padding: '16px 20px', borderBottom: '0.5px solid rgba(255,255,255,0.1)' }}>
          <button type="button" onClick={() => setMostrarCheckout(false)} style={{ background: 'transparent', color: 'rgba(255,255,255,0.6)', border: 'none', fontSize: '20px', cursor: 'pointer' }}>←</button>
          <h2 style={{ fontSize: '18px', fontWeight: '700', color: 'white' }}>Confirmar pedido</h2>
        </div>

        <div style={{ padding: '20px', display: 'flex', flexDirection: 'column', gap: '18px' }}>
          {errorPedido && (
            <div style={{ background: 'rgba(240,149,149,0.08)', border: '0.5px solid rgba(240,149,149,0.3)', borderRadius: '12px', padding: '12px 16px', fontSize: '13px', color: '#F09595', textAlign: 'center' }}>
              {errorPedido}
            </div>
          )}

          <div style={{ background: 'rgba(255,255,255,0.04)', border: '0.5px solid rgba(255,255,255,0.08)', borderRadius: '14px', padding: '16px' }}>
            {carrito.map(c => (
              <div key={c.producto.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '10px' }}>
                <span style={{ color: 'rgba(255,255,255,0.8)', fontSize: '13px', flex: 1, minWidth: 0 }}>{c.producto.nombre}</span>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0, marginRight: '12px' }}>
                  <button type="button" onClick={() => quitarDelCarrito(c.producto.id)} style={{ width: '26px', height: '26px', borderRadius: '7px', background: 'rgba(255,255,255,0.1)', color: 'white', border: 'none', fontSize: '15px', cursor: 'pointer' }}>−</button>
                  <span style={{ fontSize: '13px', fontWeight: '700', minWidth: '14px', textAlign: 'center' }}>{c.cantidad}</span>
                  <button type="button" onClick={() => agregarAlCarrito(c.producto)} style={{ width: '26px', height: '26px', borderRadius: '7px', background: '#1D9E75', color: 'white', border: 'none', fontSize: '15px', cursor: 'pointer' }}>+</button>
                </div>
                <span style={{ color: 'white', fontWeight: '600', fontSize: '13px', minWidth: '50px', textAlign: 'right', flexShrink: 0 }}>${c.producto.precio * c.cantidad}</span>
              </div>
            ))}
          </div>

          <div>
            <p style={{ fontSize: '11px', color: 'rgba(255,255,255,0.4)', marginBottom: '10px', fontWeight: '500', textTransform: 'uppercase', letterSpacing: '0.06em' }}>¿Cómo lo quieres?</p>
            <div style={{ display: 'flex', gap: '8px' }}>
              <button type="button" onClick={() => setTipoEntrega('domicilio')} style={{
                flex: 1, padding: '14px', borderRadius: '12px', cursor: 'pointer', fontFamily: 'sans-serif',
                background: tipoEntrega === 'domicilio' ? 'rgba(29,158,117,0.2)' : 'rgba(255,255,255,0.05)',
                border: tipoEntrega === 'domicilio' ? '1.5px solid #1D9E75' : '0.5px solid rgba(255,255,255,0.1)',
                color: tipoEntrega === 'domicilio' ? '#1D9E75' : 'rgba(255,255,255,0.6)', fontWeight: '600', fontSize: '13px',
              }}>
                🛵 A domicilio<br /><span style={{ fontSize: '11px', fontWeight: '400' }}>{tipoEntrega === 'domicilio' ? `+$${costoEnvio} envío` : 'según distancia'}</span>
              </button>
              <button type="button" onClick={() => setTipoEntrega('recoge_cliente')} style={{
                flex: 1, padding: '14px', borderRadius: '12px', cursor: 'pointer', fontFamily: 'sans-serif',
                background: tipoEntrega === 'recoge_cliente' ? 'rgba(29,158,117,0.2)' : 'rgba(255,255,255,0.05)',
                border: tipoEntrega === 'recoge_cliente' ? '1.5px solid #1D9E75' : '0.5px solid rgba(255,255,255,0.1)',
                color: tipoEntrega === 'recoge_cliente' ? '#1D9E75' : 'rgba(255,255,255,0.6)', fontWeight: '600', fontSize: '13px',
              }}>
                🚶 Yo lo recojo<br /><span style={{ fontSize: '11px', fontWeight: '400' }}>Sin costo extra</span>
              </button>
            </div>
          </div>

          {tipoEntrega === 'domicilio' && (
            <div>
              <p style={{ fontSize: '11px', color: 'rgba(255,255,255,0.4)', marginBottom: '8px', fontWeight: '500', textTransform: 'uppercase', letterSpacing: '0.06em' }}>Referencia de tu dirección</p>
              <input type="text" placeholder="Ej: Casa azul, portón negro" value={direccionEntrega}
                onChange={e => setDireccionEntrega(e.target.value)}
                style={{ width: '100%', background: 'rgba(255,255,255,0.06)', border: '0.5px solid rgba(255,255,255,0.15)', borderRadius: '12px', padding: '14px 16px', color: 'white', fontSize: '15px', fontFamily: 'sans-serif', outline: 'none', marginBottom: '14px' }}
              />
              <p style={{ fontSize: '11px', color: 'rgba(255,255,255,0.4)', marginBottom: '10px', fontWeight: '500', textTransform: 'uppercase', letterSpacing: '0.06em' }}>Toca el mapa para marcar dónde entregarlo</p>
              {ubicacionEntrega && (
                <div style={{ height: '200px', borderRadius: '14px', overflow: 'hidden', border: `0.5px solid ${fueraDeZona ? '#F09595' : 'rgba(29,158,117,0.3)'}` }}>
                  <MapContainer center={ubicacionEntrega} zoom={15} style={{ height: '100%', width: '100%' }} zoomControl={false}>
                    <TileLayer attribution='&copy; OpenStreetMap' url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png" />
                    <MarcarEnMapa posicion={ubicacionEntrega} onMover={moverPin} />
                  </MapContainer>
                </div>
              )}
              {fueraDeZona && <p style={{ color: '#F09595', fontSize: '12px', marginTop: '6px' }}>⚠️ Ese punto queda fuera del Istmo de Tehuantepec.</p>}
            </div>
          )}

          {tipoEntrega === 'recoge_cliente' && negocioSeleccionado?.direccion && (
            <div style={{ background: 'rgba(55,138,221,0.06)', border: '0.5px solid rgba(55,138,221,0.25)', borderRadius: '12px', padding: '14px 16px', fontSize: '13px', color: 'rgba(255,255,255,0.7)' }}>
              📍 Pasas a recogerlo en: <strong style={{ color: 'white' }}>{negocioSeleccionado.direccion}</strong>
            </div>
          )}

          <div style={{ background: 'rgba(255,255,255,0.04)', border: '0.5px solid rgba(255,255,255,0.08)', borderRadius: '14px', padding: '16px', display: 'flex', flexDirection: 'column', gap: '6px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '13px', color: 'rgba(255,255,255,0.5)' }}>
              <span>Subtotal</span><span>${subtotal}</span>
            </div>
            {costoEnvio > 0 && (
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '13px', color: 'rgba(255,255,255,0.5)' }}>
                <span>Envío</span><span>${costoEnvio}</span>
              </div>
            )}
            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '17px', fontWeight: '800', color: '#1D9E75', marginTop: '6px', paddingTop: '10px', borderTop: '0.5px solid rgba(255,255,255,0.08)' }}>
              <span>Total</span><span>${total} MXN</span>
            </div>
          </div>

          <button type="button" onClick={irAPagar} disabled={enviandoPedido}
            style={{ width: '100%', padding: '16px', background: enviandoPedido ? 'rgba(29,158,117,0.5)' : '#1D9E75', color: 'white', border: 'none', borderRadius: '14px', fontSize: '16px', fontWeight: '700', cursor: 'pointer', fontFamily: 'sans-serif' }}>
            {enviandoPedido ? 'Procesando...' : `💳 Ir a pagar — $${total} MXN`}
          </button>
        </div>
      </div>
    )
  }

  // ── Detalle de un negocio (menú) ──
  if (negocioSeleccionado) {
    return (
      <div style={{ minHeight: '100vh', background: '#0D0D0D', fontFamily: 'sans-serif', color: 'white', paddingBottom: carrito.length > 0 ? '90px' : '0' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px', padding: '16px 20px', borderBottom: '0.5px solid rgba(255,255,255,0.1)' }}>
          <button type="button" onClick={() => setNegocioSeleccionado(null)} style={{ background: 'transparent', color: 'rgba(255,255,255,0.6)', border: 'none', fontSize: '20px', cursor: 'pointer' }}>←</button>
          <h2 style={{ fontSize: '18px', fontWeight: '700', color: 'white' }}>{negocioSeleccionado.nombre}</h2>
        </div>

        <div style={{ padding: '20px', display: 'flex', gap: '14px', alignItems: 'center', borderBottom: '0.5px solid rgba(255,255,255,0.08)' }}>
          <img src={negocioSeleccionado.foto_portada_url} alt={negocioSeleccionado.nombre} style={{ width: '64px', height: '64px', borderRadius: '14px', objectFit: 'cover' }} />
          <div style={{ flex: 1, minWidth: 0 }}>
            <p style={{ fontSize: '13px', color: 'rgba(255,255,255,0.5)' }}>{negocioSeleccionado.descripcion}</p>
            {negocioSeleccionado.direccion && <p style={{ fontSize: '11px', color: 'rgba(255,255,255,0.3)', marginTop: '4px' }}>📍 {negocioSeleccionado.direccion}</p>}
          </div>
          <span style={{
            flexShrink: 0, fontSize: '12px', fontWeight: '700', padding: '6px 12px', borderRadius: '100px',
            background: negocioSeleccionado.abierto_ahora ? 'rgba(29,158,117,0.15)' : 'rgba(255,255,255,0.06)',
            color: negocioSeleccionado.abierto_ahora ? '#1D9E75' : 'rgba(255,255,255,0.4)',
            border: `1px solid ${negocioSeleccionado.abierto_ahora ? 'rgba(29,158,117,0.4)' : 'rgba(255,255,255,0.15)'}`,
          }}>
            {negocioSeleccionado.abierto_ahora ? '🟢 Abierto' : '⚪ Cerrado'}
          </span>
        </div>

        <div style={{ padding: '20px', display: 'flex', flexDirection: 'column', gap: '10px' }}>
          <p style={{ fontSize: '11px', color: 'rgba(255,255,255,0.4)', fontWeight: '600', textTransform: 'uppercase', letterSpacing: '0.06em' }}>Menú</p>

          {cargandoProductos && <p style={{ textAlign: 'center', color: 'rgba(255,255,255,0.3)', padding: '30px' }}>Cargando...</p>}

          {!cargandoProductos && productos.length === 0 && (
            <div style={{ textAlign: 'center', padding: '40px 20px', color: 'rgba(255,255,255,0.3)' }}>
              <div style={{ fontSize: '40px', marginBottom: '12px' }}>🍽️</div>
              <p>Este negocio todavía no tiene productos.</p>
            </div>
          )}

          {productos.map(p => {
            const cantidad = cantidadEnCarrito(p.id)
            return (
              <div key={p.id} style={{ display: 'flex', alignItems: 'center', gap: '12px', background: 'rgba(255,255,255,0.04)', border: '0.5px solid rgba(255,255,255,0.08)', borderRadius: '14px', padding: '12px 14px' }}>
                <img src={p.foto_url} alt={p.nombre} style={{ width: '54px', height: '54px', borderRadius: '10px', objectFit: 'cover', flexShrink: 0 }} />
                <div style={{ flex: 1, minWidth: 0 }}>
                  <p style={{ fontSize: '14px', fontWeight: '600', color: 'white' }}>{p.nombre}</p>
                  <p style={{ fontSize: '13px', color: '#1D9E75', fontWeight: '700' }}>${p.precio} MXN</p>
                </div>
                {negocioSeleccionado.abierto_ahora && (
                  cantidad === 0 ? (
                    <button type="button" onClick={() => agregarAlCarrito(p)} style={{ flexShrink: 0, background: '#1D9E75', color: 'white', border: 'none', borderRadius: '10px', padding: '8px 14px', fontSize: '13px', fontWeight: '700', cursor: 'pointer', fontFamily: 'sans-serif' }}>
                      + Agregar
                    </button>
                  ) : (
                    <div style={{ flexShrink: 0, display: 'flex', alignItems: 'center', gap: '8px' }}>
                      <button type="button" onClick={() => quitarDelCarrito(p.id)} style={{ width: '28px', height: '28px', borderRadius: '8px', background: 'rgba(255,255,255,0.1)', color: 'white', border: 'none', fontSize: '16px', cursor: 'pointer' }}>−</button>
                      <span style={{ fontSize: '14px', fontWeight: '700', minWidth: '16px', textAlign: 'center' }}>{cantidad}</span>
                      <button type="button" onClick={() => agregarAlCarrito(p)} style={{ width: '28px', height: '28px', borderRadius: '8px', background: '#1D9E75', color: 'white', border: 'none', fontSize: '16px', cursor: 'pointer' }}>+</button>
                    </div>
                  )
                )}
              </div>
            )
          })}

          {!negocioSeleccionado.abierto_ahora && productos.length > 0 && (
            <div style={{ background: 'rgba(232,160,48,0.08)', border: '0.5px solid rgba(232,160,48,0.3)', borderRadius: '12px', padding: '12px 16px', fontSize: '12px', color: '#E8A030', textAlign: 'center', marginTop: '8px' }}>
              ⏰ Este negocio está cerrado ahorita — no se pueden hacer pedidos hasta que abra.
            </div>
          )}
        </div>

        {carrito.length > 0 && (
          <button type="button" onClick={() => setMostrarCheckout(true)} style={{
            position: 'fixed', bottom: '20px', left: '20px', right: '20px',
            background: '#1D9E75', color: 'white', border: 'none', borderRadius: '16px',
            padding: '16px 20px', fontSize: '15px', fontWeight: '700', cursor: 'pointer', fontFamily: 'sans-serif',
            display: 'flex', justifyContent: 'space-between', alignItems: 'center',
            boxShadow: '0 8px 24px rgba(0,0,0,0.4)',
          }}>
            <span>🛒 Ver pedido ({carrito.reduce((s, c) => s + c.cantidad, 0)})</span>
            <span>${subtotal} MXN</span>
          </button>
        )}
      </div>
    )
  }

  // ── Lista de negocios ──
  return (
    <div style={{ minHeight: '100vh', background: '#0D0D0D', fontFamily: 'sans-serif', color: 'white' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: '12px', padding: '16px 20px', borderBottom: '0.5px solid rgba(255,255,255,0.1)' }}>
        <button type="button" onClick={onVolver} style={{ background: 'transparent', color: 'rgba(255,255,255,0.6)', border: 'none', fontSize: '20px', cursor: 'pointer' }}>←</button>
        <h2 style={{ fontSize: '18px', fontWeight: '700', color: 'white' }}>{modo === 'compras' ? 'Tiendas cerca de ti' : 'Comida cerca de ti'}</h2>
      </div>

      <div style={{ padding: '20px', display: 'flex', flexDirection: 'column', gap: '12px' }}>
        {loading && <p style={{ textAlign: 'center', color: 'rgba(255,255,255,0.3)', padding: '40px' }}>Cargando negocios...</p>}

        {!loading && negocios.length === 0 && (
          <div style={{ textAlign: 'center', padding: '60px 20px', color: 'rgba(255,255,255,0.3)' }}>
            <div style={{ fontSize: '48px', marginBottom: '16px' }}>{modo === 'compras' ? '🏪' : '🍽️'}</div>
            <p>{modo === 'compras' ? 'Todavía no hay tienditas registradas en tu zona.' : 'Todavía no hay restaurantes registrados en tu zona.'}</p>
          </div>
        )}

        {negociosOrdenados.map(n => (
          <button key={n.id} type="button" onClick={() => verMenu(n)} disabled={!n.abierto_ahora}
            style={{
              display: 'flex', alignItems: 'center', gap: '14px', textAlign: 'left', width: '100%',
              background: 'rgba(255,255,255,0.04)', border: '0.5px solid rgba(255,255,255,0.08)', borderRadius: '16px',
              padding: '14px 16px', cursor: n.abierto_ahora ? 'pointer' : 'default', fontFamily: 'sans-serif',
              opacity: n.abierto_ahora ? 1 : 0.55,
            }}>
            <img src={n.foto_portada_url} alt={n.nombre} style={{ width: '56px', height: '56px', borderRadius: '12px', objectFit: 'cover', flexShrink: 0 }} />
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                <span>{ICONOS_CATEGORIA[n.categoria] || '🍽️'}</span>
                <p style={{ fontSize: '15px', fontWeight: '700', color: 'white' }}>{n.nombre}</p>
              </div>
              <p style={{ fontSize: '12px', color: 'rgba(255,255,255,0.4)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{n.descripcion}</p>
              {n.es_casa && (
                <span style={{ fontSize: '10px', color: '#E8A030', marginTop: '4px', display: 'inline-block' }}>🏠 Negocio en casa</span>
              )}
            </div>
            <span style={{
              flexShrink: 0, fontSize: '11px', fontWeight: '700', padding: '5px 10px', borderRadius: '100px',
              background: n.abierto_ahora ? 'rgba(29,158,117,0.15)' : 'rgba(255,255,255,0.06)',
              color: n.abierto_ahora ? '#1D9E75' : 'rgba(255,255,255,0.4)',
            }}>
              {n.abierto_ahora ? '🟢 Abierto' : '⚪ Cerrado'}
            </span>
          </button>
        ))}
      </div>
    </div>
  )
}
