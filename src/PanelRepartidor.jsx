import { useState, useEffect } from 'react'
import { supabase } from './supabaseClient'
import { enviarNotificacionCompleta } from './guardarNotificacion'
import ReglasChambaModal from './ReglasChambaModal'

export default function PanelRepartidor({ userId, onVolver }) {
  const [pestana, setPestana] = useState('disponibles')
  const [disponibles, setDisponibles] = useState([])
  const [misEntregas, setMisEntregas] = useState([])
  const [loading, setLoading] = useState(true)
  const [tomandoId, setTomandoId] = useState(null)
  const [avanzando, setAvanzando] = useState(null)
  const [detalleViaje, setDetalleViaje] = useState(null)
  const [pedidosDelViaje, setPedidosDelViaje] = useState([])
  const [pendientes, setPendientes] = useState([])
  const [liquidaciones, setLiquidaciones] = useState([])
  const [liquidacionExpandida, setLiquidacionExpandida] = useState(null)
  const [desglose, setDesglose] = useState({})
  const [verificandoReglas, setVerificandoReglas] = useState(true)
  const [mostrarReglas, setMostrarReglas] = useState(false)

  useEffect(() => {
    verificarAvisoPago()
    cargarTodo()
    const channel = supabase.channel('viajes-entrega-repartidor')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'viajes_entrega' }, () => cargarTodo())
      .subscribe()
    return () => supabase.removeChannel(channel)
  }, [])

  async function verificarAvisoPago() {
    const { data } = await supabase.from('usuarios').select('vio_aviso_pago_repartidor').eq('id', userId).maybeSingle()
    if (!data?.vio_aviso_pago_repartidor) setMostrarReglas(true)
    setVerificandoReglas(false)
  }

  async function aceptarAvisoPago() {
    await supabase.from('usuarios').update({ vio_aviso_pago_repartidor: true }).eq('id', userId)
    setMostrarReglas(false)
  }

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

    const { data: pend } = await supabase.from('viajes_entrega')
      .select('id, costo_envio, creado_en')
      .eq('repartidor_id', userId)
      .eq('status', 'entregado')
      .eq('envio_pago_status', 'pagado')
      .eq('pagado_repartidor', false)
      .order('creado_en', { ascending: false })
    setPendientes(pend || [])

    const { data: liqs } = await supabase.from('liquidaciones_repartidor')
      .select('*')
      .eq('repartidor_id', userId)
      .order('creado_en', { ascending: false })
    setLiquidaciones(liqs || [])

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

  async function avanzarViaje(viaje, nuevoStatus, extra, notifTitulo, notifCuerpo) {
    setAvanzando(viaje.id)
    const updateData = { status: nuevoStatus, ...extra }
    await supabase.from('viajes_entrega').update(updateData).eq('id', viaje.id)

    // Sincroniza el status de los pedidos de este viaje según el paso del repartidor
    if (nuevoStatus === 'en_camino') {
      await supabase.from('pedidos').update({ status: 'recogido' }).eq('viaje_entrega_id', viaje.id)
    }
    if (nuevoStatus === 'entregado') {
      await supabase.from('pedidos').update({ status: 'entregado' }).eq('viaje_entrega_id', viaje.id)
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

  async function verDesglose(liquidacionId) {
    if (liquidacionExpandida === liquidacionId) { setLiquidacionExpandida(null); return }
    setLiquidacionExpandida(liquidacionId)
    if (!desglose[liquidacionId]) {
      const { data } = await supabase.from('viajes_entrega')
        .select('id, costo_envio, creado_en, direccion_entrega')
        .eq('liquidacion_id', liquidacionId)
        .order('creado_en', { ascending: true })
      setDesglose(prev => ({ ...prev, [liquidacionId]: data || [] }))
    }
  }

  if (verificandoReglas) {
    return <div style={{ minHeight: '100vh', background: '#0D0D0D' }} />
  }

  if (mostrarReglas) {
    return (
      <ReglasChambaModal
        tipo="repartidor"
        onAceptar={aceptarAvisoPago}
        onCerrar={onVolver}
      />
    )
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
          </div>

          <div style={{ background: 'rgba(55,138,221,0.06)', border: '1px solid rgba(55,138,221,0.25)', borderRadius: '16px', padding: '16px' }}>
            <p style={{ fontSize: '11px', color: '#378ADD', fontWeight: '700', marginBottom: '10px', textTransform: 'uppercase', letterSpacing: '0.08em' }}>🏁 Entregar en</p>
            <p style={{ fontSize: '13px', color: 'white', marginBottom: '4px' }}>{detalleViaje.direccion_entrega || 'Sin referencia adicional'}</p>
            <button type="button" onClick={() => abrirWaze(detalleViaje.lat, detalleViaje.lng)} style={{ marginTop: '8px', background: 'rgba(55,138,221,0.15)', color: '#378ADD', border: '1px solid rgba(55,138,221,0.4)', borderRadius: '8px', padding: '8px 14px', fontSize: '12px', fontWeight: '600', cursor: 'pointer', fontFamily: 'sans-serif' }}>
              🗺️ Cómo llegar
            </button>
          </div>

          <div style={{ background: 'rgba(255,255,255,0.04)', border: '0.5px solid rgba(255,255,255,0.08)', borderRadius: '14px', padding: '14px 16px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span style={{ fontSize: '13px', color: 'rgba(255,255,255,0.6)' }}>Tu pago por esta entrega</span>
            <span style={{ fontSize: '18px', fontWeight: '800', color: '#1D9E75' }}>${detalleViaje.costo_envio} MXN</span>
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
            <button type="button" disabled={avanzando === detalleViaje.id}
              onClick={() => avanzarViaje(detalleViaje, 'entregado', { entregado_en: new Date().toISOString(), repartidor_en_camino: false }, '🎉 ¡Pedido entregado!', 'Esperamos que lo disfrutes.')}
              style={{ width: '100%', padding: '16px', background: '#1D9E75', color: 'white', border: 'none', borderRadius: '14px', fontSize: '15px', fontWeight: '700', cursor: 'pointer', fontFamily: 'sans-serif' }}>
              ✅ Ya lo entregué
            </button>
          )}
        </div>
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
        {[['disponibles', '🔍', 'Disponibles', disponibles.length], ['mias', '🛵', 'Mis entregas', misEntregas.length], ['pagos', '💰', 'Mis pagos', pendientes.length]].map(([key, icon, label, count]) => (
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
            </button>
          )
        })}

        {!loading && pestana === 'pagos' && (
          <>
            <div style={{ background: 'rgba(232,160,48,0.08)', border: '1.5px solid rgba(232,160,48,0.3)', borderRadius: '16px', padding: '20px' }}>
              <p style={{ fontSize: '12px', color: 'rgba(255,255,255,0.4)', marginBottom: '6px', fontWeight: '600', textTransform: 'uppercase', letterSpacing: '0.06em' }}>💵 Pendiente por pagarte</p>
              <p style={{ fontSize: '32px', fontWeight: '800', color: '#E8A030', marginBottom: '4px' }}>
                ${pendientes.reduce((acc, p) => acc + Number(p.costo_envio || 0), 0).toFixed(2)} MXN
              </p>
              <p style={{ fontSize: '12px', color: 'rgba(255,255,255,0.4)', marginBottom: '12px' }}>
                {pendientes.length} entrega{pendientes.length !== 1 ? 's' : ''} de Chamba Food
              </p>
              <p style={{ fontSize: '12px', color: 'rgba(255,255,255,0.5)', lineHeight: '1.5' }}>
                📅 Te depositamos estos pagos los <strong style={{ color: '#E8A030' }}>sábados, en el transcurso del día</strong>, de forma manual.
              </p>
            </div>

            <div>
              <p style={{ fontSize: '12px', color: 'rgba(255,255,255,0.4)', marginBottom: '10px', fontWeight: '600', textTransform: 'uppercase', letterSpacing: '0.06em' }}>📋 Historial de pagos</p>
              {liquidaciones.length === 0 ? (
                <div style={{ textAlign: 'center', padding: '40px 20px', color: 'rgba(255,255,255,0.3)' }}>
                  <div style={{ fontSize: '40px', marginBottom: '12px' }}>📭</div>
                  <p>Todavía no tienes pagos registrados.</p>
                </div>
              ) : (
                liquidaciones.map(l => (
                  <div key={l.id} style={{ background: 'rgba(29,158,117,0.06)', border: '1px solid rgba(29,158,117,0.2)', borderRadius: '14px', padding: '14px 16px', marginBottom: '10px' }}>
                    <button type="button" onClick={() => verDesglose(l.id)} style={{ width: '100%', background: 'transparent', border: 'none', cursor: 'pointer', fontFamily: 'sans-serif', textAlign: 'left', padding: 0 }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                        <div>
                          <p style={{ fontSize: '13px', fontWeight: '700', color: '#1D9E75' }}>✅ Pagado — {l.cantidad_entregas} entrega{l.cantidad_entregas !== 1 ? 's' : ''}</p>
                          <p style={{ fontSize: '11px', color: 'rgba(255,255,255,0.4)', marginTop: '2px' }}>
                            {new Date(l.creado_en).toLocaleDateString('es-MX', { day: 'numeric', month: 'long', year: 'numeric' })}
                          </p>
                        </div>
                        <span style={{ fontSize: '16px', fontWeight: '800', color: 'white' }}>${Number(l.monto_total).toFixed(2)}</span>
                      </div>
                    </button>
                    {liquidacionExpandida === l.id && (
                      <div style={{ marginTop: '12px', paddingTop: '12px', borderTop: '0.5px solid rgba(255,255,255,0.1)', display: 'flex', flexDirection: 'column', gap: '8px' }}>
                        {!desglose[l.id] && <p style={{ fontSize: '12px', color: 'rgba(255,255,255,0.3)' }}>Cargando...</p>}
                        {(desglose[l.id] || []).map(d => (
                          <div key={d.id} style={{ display: 'flex', justifyContent: 'space-between', fontSize: '12px' }}>
                            <span style={{ color: 'rgba(255,255,255,0.5)' }}>
                              {new Date(d.creado_en).toLocaleDateString('es-MX', { day: 'numeric', month: 'short' })} · {d.direccion_entrega || 'Entrega'}
                            </span>
                            <span style={{ color: 'rgba(255,255,255,0.7)', fontWeight: '600' }}>${Number(d.costo_envio).toFixed(2)}</span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                ))
              )}
            </div>
          </>
        )}
      </div>
    </div>
  )
}
