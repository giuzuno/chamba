import { useState, useEffect } from 'react'
import { supabase } from './supabaseClient'
import { enviarNotificacionCompleta } from './guardarNotificacion'

export default function PanelRepartidor({ userId, onVolver }) {
  const [pestana, setPestana] = useState('disponibles')
  const [disponibles, setDisponibles] = useState([])
  const [misEntregas, setMisEntregas] = useState([])
  const [loading, setLoading] = useState(true)
  const [tomandoId, setTomandoId] = useState(null)
  const [avanzando, setAvanzando] = useState(null)
  const [detalleViaje, setDetalleViaje] = useState(null)
  const [pedidosDelViaje, setPedidosDelViaje] = useState([])

  // ── Confirmar entrega con foto + nombre (antes de marcar "entregado") ──
  const [mostrarModalEntrega, setMostrarModalEntrega] = useState(false)
  const [fotoEntregaUrl, setFotoEntregaUrl] = useState(null)
  const [nombreRecibeEntrega, setNombreRecibeEntrega] = useState('')
  const [subiendoFotoEntrega, setSubiendoFotoEntrega] = useState(false)
  const [guardandoEntrega, setGuardandoEntrega] = useState(false)
  const [erroresEntrega, setErroresEntrega] = useState({})

  useEffect(() => {
    cargarTodo()
    const channel = supabase.channel('viajes-entrega-repartidor')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'viajes_entrega' }, () => cargarTodo())
      .subscribe()
    return () => supabase.removeChannel(channel)
  }, [])

  useEffect(() => {
    if (!detalleViaje) return
    cargarPedidosDelViaje(detalleViaje.id)
    if (detalleViaje.repartidor_en_camino) iniciarSeguimientoGPS()
  }, [detalleViaje?.id])

  async function cargarTodo() {
    const { data: disp } = await supabase.from('viajes_entrega').select('*').eq('status', 'buscando_repartidor').order('creado_en', { ascending: true })
    if (disp) setDisponibles(disp)

    const { data: mios } = await supabase.from('viajes_entrega').select('*').eq('repartidor_id', userId).not('status', 'in', '(entregado,cancelado)').order('asignado_en', { ascending: false })
    if (mios) setMisEntregas(mios)

    setLoading(false)
  }

  async function cargarPedidosDelViaje(viajeId) {
    const { data: pedidos } = await supabase.from('pedidos').select('*').eq('viaje_entrega_id', viajeId)
    if (!pedidos) { setPedidosDelViaje([]); return }
    const negocioIds = [...new Set(pedidos.map(p => p.negocio_id))]
    const { data: negocios } = await supabase.from('negocios_publico').select('*').in('id', negocioIds)
    const pedidosConNegocio = pedidos.map(p => ({ ...p, negocios: negocios?.find(n => n.id === p.negocio_id) }))
    setPedidosDelViaje(pedidosConNegocio)
  }

  async function tomarEntrega(viaje) {
    setTomandoId(viaje.id)
    const { error } = await supabase.from('viajes_entrega')
      .update({ repartidor_id: userId, status: 'asignado', asignado_en: new Date().toISOString() })
      .eq('id', viaje.id).eq('status', 'buscando_repartidor') // evita que 2 repartidores lo tomen a la vez
    setTomandoId(null)
    if (!error) {
      await enviarNotificacionCompleta({ usuarioId: viaje.cliente_id, titulo: '🛵 ¡Ya tienes repartidor!', cuerpo: 'Un repartidor ya va en camino a recoger tu pedido.', tipo: 'en_camino' })
      await cargarTodo()
      setPestana('mias')
    }
  }

  function iniciarSeguimientoGPS() {
    if (!navigator.geolocation || !detalleViaje) return
    navigator.geolocation.getCurrentPosition(async (pos) => {
      await supabase.from('viajes_entrega').update({ repartidor_lat: pos.coords.latitude, repartidor_lng: pos.coords.longitude }).eq('id', detalleViaje.id)
    }, () => {}, { enableHighAccuracy: true, timeout: 8000 })
  }

  async function avanzarViaje(viaje, nuevoStatus, extra, notifTitulo, notifCuerpo, datosEntrega) {
    setAvanzando(viaje.id)
    const updateData = { status: nuevoStatus, ...extra }
    await supabase.from('viajes_entrega').update(updateData).eq('id', viaje.id)

    // Sincroniza el status de los pedidos de este viaje según el paso del repartidor
    if (nuevoStatus === 'en_camino') {
      await supabase.from('pedidos').update({ status: 'recogido' }).eq('viaje_entrega_id', viaje.id)
    }
    if (nuevoStatus === 'entregado') {
      // datosEntrega trae la foto de a quién se le entregó y su nombre —
      // comprobante de entrega (como hace Amazon), obligatorio antes de
      // poder llegar hasta aquí (ver confirmarEntregaConFoto más abajo).
      await supabase.from('pedidos').update({
        status: 'entregado',
        foto_entrega_url: datosEntrega?.fotoUrl || null,
        nombre_recibe: datosEntrega?.nombreRecibe || null,
        entregado_en: new Date().toISOString(),
      }).eq('viaje_entrega_id', viaje.id)
    }

    await enviarNotificacionCompleta({ usuarioId: viaje.cliente_id, titulo: notifTitulo, cuerpo: notifCuerpo, tipo: nuevoStatus === 'entregado' ? 'llegada' : 'en_camino' })

    setAvanzando(null)
    if (nuevoStatus === 'entregado') {
      setDetalleViaje(null)
    } else {
      setDetalleViaje(prev => prev ? { ...prev, ...updateData } : prev)
    }
    await cargarTodo()
  }

  function abrirWaze(lat, lng) {
    window.open(`waze://?ll=${lat},${lng}&navigate=yes`, '_blank')
  }

  // ── Modal de confirmación de entrega (foto + nombre obligatorios) ──
  function abrirModalEntrega() {
    setFotoEntregaUrl(null)
    setNombreRecibeEntrega('')
    setErroresEntrega({})
    setMostrarModalEntrega(true)
  }

  async function subirFotoEntregaRepartidor(e) {
    const file = e.target.files[0]
    if (!file || !detalleViaje) return
    setSubiendoFotoEntrega(true)
    const ext = file.name.split('.').pop()
    const path = `entregas/${detalleViaje.id}/${Date.now()}.${ext}`
    const { error } = await supabase.storage.from('avatares').upload(path, file, { upsert: true, contentType: file.type })
    if (!error) {
      const { data } = supabase.storage.from('avatares').getPublicUrl(path)
      setFotoEntregaUrl(data.publicUrl)
      setErroresEntrega(p => ({ ...p, foto: null }))
    }
    setSubiendoFotoEntrega(false)
  }

  async function confirmarEntregaConFoto() {
    const e = {}
    if (!fotoEntregaUrl) e.foto = 'La foto es obligatoria'
    if (!nombreRecibeEntrega.trim()) e.nombre = 'Escribe el nombre de quien recibió'
    setErroresEntrega(e)
    if (Object.keys(e).length > 0) return

    setGuardandoEntrega(true)
    await avanzarViaje(
      detalleViaje,
      'entregado',
      { entregado_en: new Date().toISOString(), repartidor_en_camino: false },
      '🎉 ¡Pedido entregado!',
      'Esperamos que lo disfrutes.',
      { fotoUrl: fotoEntregaUrl, nombreRecibe: nombreRecibeEntrega.trim() }
    )
    setGuardandoEntrega(false)
    setMostrarModalEntrega(false)
  }

  // ── Detalle de una entrega tomada ──
  if (detalleViaje) {
    return (
      <div style={{ minHeight: '100vh', background: '#0D0D0D', fontFamily: 'sans-serif', color: 'white' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px', padding: '16px 20px', borderBottom: '0.5px solid rgba(255,255,255,0.1)' }}>
          <button type="button" onClick={() => setDetalleViaje(null)} style={{ background: 'transparent', color: 'rgba(255,255,255,0.6)', border: 'none', fontSize: '20px', cursor: 'pointer' }}>←</button>
          <h2 style={{ fontSize: '18px', fontWeight: '700' }}>Entrega en curso</h2>
        </div>

        <div style={{ padding: '20px', display: 'flex', flexDirection: 'column', gap: '16px' }}>
          <div style={{ background: 'rgba(29,158,117,0.06)', border: '1px solid rgba(29,158,117,0.25)', borderRadius: '16px', padding: '16px' }}>
            <p style={{ fontSize: '11px', color: '#1D9E75', fontWeight: '700', marginBottom: '10px', textTransform: 'uppercase', letterSpacing: '0.08em' }}>📦 Recoger en</p>
            {pedidosDelViaje.map(p => (
              <div key={p.id} style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '8px' }}>
                <img src={p.negocios?.foto_portada_url} alt={p.negocios?.nombre} style={{ width: '40px', height: '40px', borderRadius: '10px', objectFit: 'cover' }} />
                <div style={{ flex: 1 }}>
                  <p style={{ fontSize: '13px', fontWeight: '600', color: 'white' }}>{p.negocios?.nombre}</p>
                  <p style={{ fontSize: '11px', color: 'rgba(255,255,255,0.4)' }}>{p.negocios?.direccion}</p>
                </div>
                <button type="button" onClick={() => abrirWaze(p.negocios?.lat, p.negocios?.lng)} style={{ background: 'rgba(55,138,221,0.15)', color: '#378ADD', border: '1px solid rgba(55,138,221,0.4)', borderRadius: '8px', padding: '6px 10px', fontSize: '11px', fontWeight: '600', cursor: 'pointer', fontFamily: 'sans-serif' }}>
                  🗺️ Ir
                </button>
              </div>
            ))}
            {/* ✅ NUEVO (dic 2026) — recordatorio de efectivo justo antes de
                recoger: aquí es cuando el repartidor le paga al negocio. */}
            {detalleViaje.envio_pago_status === 'efectivo' && (
              <div style={{ background: 'rgba(232,160,48,0.1)', border: '0.5px solid rgba(232,160,48,0.35)', borderRadius: '10px', padding: '10px 12px', marginTop: '4px' }}>
                <p style={{ fontSize: '12px', color: '#E8A030', fontWeight: '700', marginBottom: '2px' }}>💵 Este pedido es en efectivo</p>
                <p style={{ fontSize: '11px', color: 'rgba(255,255,255,0.6)', lineHeight: '1.5' }}>
                  Al recoger, págale ${detalleViaje.subtotal_productos} MXN al negocio. Se lo cobras completo (${detalleViaje.total} MXN) al cliente cuando entregues.
                </p>
              </div>
            )}
          </div>

          <div style={{ background: 'rgba(55,138,221,0.06)', border: '1px solid rgba(55,138,221,0.25)', borderRadius: '16px', padding: '16px' }}>
            <p style={{ fontSize: '11px', color: '#378ADD', fontWeight: '700', marginBottom: '10px', textTransform: 'uppercase', letterSpacing: '0.08em' }}>🏁 Entregar en</p>
            <p style={{ fontSize: '13px', color: 'white', marginBottom: '4px' }}>{detalleViaje.direccion_entrega || 'Sin referencia adicional'}</p>
            <button type="button" onClick={() => abrirWaze(detalleViaje.lat, detalleViaje.lng)} style={{ marginTop: '8px', background: 'rgba(55,138,221,0.15)', color: '#378ADD', border: '1px solid rgba(55,138,221,0.4)', borderRadius: '8px', padding: '8px 14px', fontSize: '12px', fontWeight: '600', cursor: 'pointer', fontFamily: 'sans-serif' }}>
              🗺️ Cómo llegar
            </button>
          </div>

          <div style={{ background: 'rgba(255,255,255,0.04)', border: '0.5px solid rgba(255,255,255,0.08)', borderRadius: '14px', padding: '14px 16px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span style={{ fontSize: '13px', color: 'rgba(255,255,255,0.6)' }}>Tu ganancia por esta entrega</span>
              <span style={{ fontSize: '18px', fontWeight: '800', color: '#1D9E75' }}>${detalleViaje.costo_envio} MXN</span>
            </div>
            {detalleViaje.envio_pago_status === 'efectivo' && (
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: '8px', paddingTop: '8px', borderTop: '0.5px solid rgba(255,255,255,0.08)' }}>
                <span style={{ fontSize: '12px', color: '#E8A030' }}>💵 Cobras al entregar</span>
                <span style={{ fontSize: '14px', fontWeight: '700', color: '#E8A030' }}>${detalleViaje.total} MXN</span>
              </div>
            )}
          </div>

          {detalleViaje.status === 'asignado' && (
            <button type="button" disabled={avanzando === detalleViaje.id}
              onClick={() => avanzarViaje(detalleViaje, 'recolectando', {}, '🛵 En camino a recoger', 'Tu repartidor va en camino a recoger tu pedido.')}
              style={{ width: '100%', padding: '16px', background: '#378ADD', color: 'white', border: 'none', borderRadius: '14px', fontSize: '15px', fontWeight: '700', cursor: 'pointer', fontFamily: 'sans-serif' }}>
              🛵 Voy en camino a recoger
            </button>
          )}
          {detalleViaje.status === 'recolectando' && (
            <button type="button" disabled={avanzando === detalleViaje.id}
              onClick={() => avanzarViaje(detalleViaje, 'en_camino', { repartidor_en_camino: true }, '📦 ¡Ya recogieron tu pedido!', 'Tu pedido va en camino a tu dirección.')}
              style={{ width: '100%', padding: '16px', background: '#1D9E75', color: 'white', border: 'none', borderRadius: '14px', fontSize: '15px', fontWeight: '700', cursor: 'pointer', fontFamily: 'sans-serif' }}>
              📦 Ya recogí — voy para allá
            </button>
          )}
          {detalleViaje.status === 'en_camino' && (
            <button type="button"
              onClick={abrirModalEntrega}
              style={{ width: '100%', padding: '16px', background: '#1D9E75', color: 'white', border: 'none', borderRadius: '14px', fontSize: '15px', fontWeight: '700', cursor: 'pointer', fontFamily: 'sans-serif' }}>
              ✅ Ya lo entregué
            </button>
          )}
        </div>

        {/* Modal: confirmar entrega con foto + nombre */}
        {mostrarModalEntrega && (
          <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.75)', zIndex: 3000, display: 'flex', alignItems: 'flex-end', justifyContent: 'center' }}>
            <div style={{ background: '#161616', borderRadius: '20px 20px 0 0', padding: '24px 20px', width: '100%', maxWidth: '480px', maxHeight: '85vh', overflowY: 'auto' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '18px' }}>
                <h3 style={{ fontSize: '17px', fontWeight: '800', color: 'white' }}>Confirmar entrega</h3>
                <button type="button" onClick={() => setMostrarModalEntrega(false)} style={{ background: 'transparent', color: 'rgba(255,255,255,0.4)', border: 'none', fontSize: '22px', cursor: 'pointer' }}>✕</button>
              </div>

              <p style={{ fontSize: '13px', color: 'rgba(255,255,255,0.5)', marginBottom: '16px', lineHeight: '1.5' }}>
                Toma una foto de a quién le entregas el pedido y escribe su nombre — esto queda guardado como comprobante de entrega.
              </p>

              <div style={{ marginBottom: '14px' }}>
                <p style={{ fontSize: '11px', color: 'rgba(255,255,255,0.4)', marginBottom: '8px', fontWeight: '500', textTransform: 'uppercase', letterSpacing: '0.06em' }}>Foto de quien recibe *</p>
                <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                  {fotoEntregaUrl ? (
                    <img src={fotoEntregaUrl} alt="recibe" style={{ width: '70px', height: '70px', borderRadius: '12px', objectFit: 'cover', border: '2px solid rgba(29,158,117,0.4)' }} />
                  ) : (
                    <div style={{ width: '70px', height: '70px', borderRadius: '12px', background: erroresEntrega.foto ? 'rgba(240,149,149,0.08)' : 'rgba(255,255,255,0.06)', border: `1px dashed ${erroresEntrega.foto ? '#F09595' : 'rgba(255,255,255,0.2)'}`, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '24px' }}>📷</div>
                  )}
                  <label style={{ background: 'rgba(29,158,117,0.15)', color: '#1D9E75', border: '1px solid rgba(29,158,117,0.4)', borderRadius: '10px', padding: '10px 16px', fontSize: '13px', fontWeight: '600', cursor: 'pointer', fontFamily: 'sans-serif' }}>
                    {subiendoFotoEntrega ? '⏳ Subiendo...' : fotoEntregaUrl ? '✅ Cambiar' : '📷 Tomar foto'}
                    <input type="file" accept="image/*" capture="environment" onChange={subirFotoEntregaRepartidor} style={{ display: 'none' }} disabled={subiendoFotoEntrega} />
                  </label>
                </div>
                {erroresEntrega.foto && <p style={{ color: '#F09595', fontSize: '12px', marginTop: '6px' }}>{erroresEntrega.foto}</p>}
              </div>

              <div style={{ marginBottom: '20px' }}>
                <p style={{ fontSize: '11px', color: 'rgba(255,255,255,0.4)', marginBottom: '8px', fontWeight: '500', textTransform: 'uppercase', letterSpacing: '0.06em' }}>Nombre de quien recibe *</p>
                <input type="text" placeholder="Ej: Juan Pérez" value={nombreRecibeEntrega}
                  onChange={e => { setNombreRecibeEntrega(e.target.value); setErroresEntrega(p => ({ ...p, nombre: null })) }}
                  style={{ width: '100%', background: 'rgba(255,255,255,0.06)', border: `0.5px solid ${erroresEntrega.nombre ? '#F09595' : 'rgba(255,255,255,0.15)'}`, borderRadius: '12px', padding: '14px 16px', color: 'white', fontSize: '15px', fontFamily: 'sans-serif', outline: 'none' }}
                />
                {erroresEntrega.nombre && <p style={{ color: '#F09595', fontSize: '12px', marginTop: '4px' }}>{erroresEntrega.nombre}</p>}
              </div>

              <button type="button" onClick={confirmarEntregaConFoto} disabled={guardandoEntrega}
                style={{ width: '100%', padding: '16px', background: guardandoEntrega ? 'rgba(29,158,117,0.5)' : '#1D9E75', color: 'white', border: 'none', borderRadius: '14px', fontSize: '15px', fontWeight: '700', cursor: 'pointer', fontFamily: 'sans-serif' }}>
                {guardandoEntrega ? 'Guardando...' : '✅ Confirmar entrega'}
              </button>
            </div>
          </div>
        )}
      </div>
    )
  }

  return (
    <div style={{ minHeight: '100vh', background: '#0D0D0D', fontFamily: 'sans-serif', color: 'white' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: '12px', padding: '16px 20px', borderBottom: '0.5px solid rgba(255,255,255,0.1)' }}>
        <button type="button" onClick={onVolver} style={{ background: 'transparent', color: 'rgba(255,255,255,0.6)', border: 'none', fontSize: '20px', cursor: 'pointer' }}>←</button>
        <h2 style={{ fontSize: '18px', fontWeight: '700' }}>Entregas</h2>
      </div>

      <div style={{ display: 'flex', gap: '6px', padding: '14px 20px 0' }}>
        {[['disponibles', '🔍', 'Disponibles', disponibles.length], ['mias', '🛵', 'Mis entregas', misEntregas.length]].map(([key, icon, label, count]) => (
          <button key={key} type="button" onClick={() => setPestana(key)} style={{
            flex: 1, padding: '10px 4px', border: 'none', borderRadius: '10px',
            background: pestana === key ? '#1D9E75' : 'rgba(255,255,255,0.06)',
            color: pestana === key ? 'white' : 'rgba(255,255,255,0.5)',
            fontSize: '12px', fontWeight: pestana === key ? '700' : '400', cursor: 'pointer', fontFamily: 'sans-serif',
          }}>
            {icon} {label} {count > 0 && `(${count})`}
          </button>
        ))}
      </div>

      <div style={{ padding: '20px', display: 'flex', flexDirection: 'column', gap: '12px' }}>
        {loading && <p style={{ textAlign: 'center', color: 'rgba(255,255,255,0.3)', padding: '40px' }}>Cargando...</p>}

        {!loading && pestana === 'disponibles' && disponibles.length === 0 && (
          <div style={{ textAlign: 'center', padding: '60px 20px', color: 'rgba(255,255,255,0.3)' }}>
            <div style={{ fontSize: '48px', marginBottom: '16px' }}>🛵</div>
            <p>No hay entregas disponibles ahorita.</p>
          </div>
        )}

        {!loading && pestana === 'disponibles' && disponibles.map(v => (
          <div key={v.id} style={{ background: 'rgba(255,255,255,0.04)', border: '0.5px solid rgba(255,255,255,0.08)', borderRadius: '16px', padding: '16px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '10px' }}>
              <span style={{ fontSize: '13px', color: 'rgba(255,255,255,0.6)' }}>🛵 Entrega a domicilio</span>
              <span style={{ fontSize: '16px', fontWeight: '800', color: '#1D9E75' }}>${v.costo_envio} MXN</span>
            </div>
            <p style={{ fontSize: '12px', color: 'rgba(255,255,255,0.4)', marginBottom: '12px' }}>{v.direccion_entrega || 'Entrega dentro del Istmo'}</p>
            {/* ✅ NUEVO (dic 2026) — aviso de efectivo ANTES de aceptar, para
                que el repartidor sepa que necesita llevar cambio: va a
                adelantarle el subtotal al negocio al recoger, y cobrarle el
                total al cliente al entregar (su ganancia neta sigue siendo
                el costo de envío de arriba, igual que en un pedido con
                tarjeta). */}
            {v.envio_pago_status === 'efectivo' && (
              <div style={{ background: 'rgba(232,160,48,0.1)', border: '0.5px solid rgba(232,160,48,0.35)', borderRadius: '10px', padding: '10px 12px', marginBottom: '12px' }}>
                <p style={{ fontSize: '12px', color: '#E8A030', fontWeight: '700', marginBottom: '2px' }}>💵 Pedido en efectivo</p>
                <p style={{ fontSize: '11px', color: 'rgba(255,255,255,0.6)', lineHeight: '1.5' }}>
                  Vas a pagarle ${v.subtotal_productos} MXN al negocio al recoger (lleva cambio), y le cobras ${v.total} MXN al cliente al entregar.
                </p>
              </div>
            )}
            <button type="button" disabled={tomandoId === v.id} onClick={() => tomarEntrega(v)}
              style={{ width: '100%', padding: '12px', background: tomandoId === v.id ? 'rgba(29,158,117,0.5)' : '#1D9E75', color: 'white', border: 'none', borderRadius: '10px', fontSize: '13px', fontWeight: '700', cursor: 'pointer', fontFamily: 'sans-serif' }}>
              {tomandoId === v.id ? 'Tomando...' : '🛵 Tomar esta entrega'}
            </button>
          </div>
        ))}

        {!loading && pestana === 'mias' && misEntregas.length === 0 && (
          <div style={{ textAlign: 'center', padding: '60px 20px', color: 'rgba(255,255,255,0.3)' }}>
            <div style={{ fontSize: '48px', marginBottom: '16px' }}>📭</div>
            <p>No tienes entregas activas.</p>
          </div>
        )}

        {!loading && pestana === 'mias' && misEntregas.map(v => {
          const etiquetas = { asignado: '🟡 Ir a recoger', recolectando: '🛵 Recolectando', en_camino: '🟢 En camino al cliente' }
          return (
            <button key={v.id} type="button" onClick={() => setDetalleViaje(v)} style={{
              textAlign: 'left', width: '100%', background: 'rgba(29,158,117,0.06)', border: '1px solid rgba(29,158,117,0.25)',
              borderRadius: '16px', padding: '16px', cursor: 'pointer', fontFamily: 'sans-serif',
            }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span style={{ fontSize: '13px', fontWeight: '700', color: '#1D9E75' }}>{etiquetas[v.status] || v.status}</span>
                <span style={{ fontSize: '15px', fontWeight: '800', color: 'white' }}>${v.costo_envio} MXN</span>
              </div>
              <p style={{ fontSize: '12px', color: 'rgba(255,255,255,0.4)', marginTop: '4px' }}>{v.direccion_entrega || 'Ver detalle'}</p>
              {v.envio_pago_status === 'efectivo' && (
                <p style={{ fontSize: '11px', color: '#E8A030', fontWeight: '700', marginTop: '4px' }}>💵 Efectivo</p>
              )}
            </button>
          )
        })}
      </div>
    </div>
  )
}
