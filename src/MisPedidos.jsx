import { useState, useEffect } from 'react'
import { supabase } from './supabaseClient'
import { enviarNotificacionCompleta } from './guardarNotificacion'

// Pantalla del cliente para ver el estado de sus pedidos de chamba-food
// después de pagar, y cancelarlos (con reembolso real) mientras el
// negocio todavía no los haya aceptado.

const ETIQUETAS_STATUS = {
  pendiente: { texto: '🆕 Esperando que el negocio acepte', color: '#E8A030' },
  confirmado_negocio: { texto: '✅ Aceptado', color: '#378ADD' },
  preparando: { texto: '🔥 Preparando tu pedido', color: '#E8A030' },
  listo_recoger: { texto: '📦 Listo', color: '#1D9E75' },
  entregado: { texto: '✅ Entregado', color: '#1D9E75' },
  cancelado: { texto: '❌ Cancelado y reembolsado', color: '#F09595' },
}

export default function MisPedidos({ userId, onVolver }) {
  const [pedidos, setPedidos] = useState([])
  const [loading, setLoading] = useState(true)
  const [cancelandoId, setCancelandoId] = useState(null)
  const [liberandoId, setLiberandoId] = useState(null)
  const [error, setError] = useState('')

  useEffect(() => { cargarPedidos() }, [])

  useEffect(() => {
    const channel = supabase.channel('mis-pedidos-' + userId)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'pedidos', filter: `cliente_id=eq.${userId}` }, () => {
        cargarPedidos()
      })
      .subscribe()
    return () => supabase.removeChannel(channel)
  }, [userId])

  async function cargarPedidos() {
    const { data } = await supabase
      .from('pedidos')
      .select('*, negocios(nombre, foto_portada_url, telefono_contacto)')
      .eq('cliente_id', userId)
      .order('creado_en', { ascending: false })
    if (data) setPedidos(data)
    setLoading(false)
  }

  async function cancelarPedido(pedido) {
    setError('')
    setCancelandoId(pedido.id)
    try {
      const { data, error: fnError } = await supabase.functions.invoke('cancelar-pedido', {
        body: { pedidoId: pedido.id, canceladoPor: 'cliente' }
      })
      if (fnError || !data?.ok) {
        setError(data?.error || 'No se pudo cancelar el pedido. Intenta de nuevo.')
        setCancelandoId(null)
        return
      }
      setPedidos(prev => prev.map(p => p.id === pedido.id ? { ...p, status: 'cancelado', pago_status: 'reembolsado' } : p))
      if (pedido.negocios) {
        // Buscamos el usuario_id del negocio para avisarle — como aquí solo
        // tenemos los datos públicos, dejamos que la notificación al
        // negocio la dispare el propio panel si hace falta; por ahora el
        // cliente ya ve el cambio reflejado.
      }
    } catch {
      setError('Error de conexión. Intenta de nuevo.')
    }
    setCancelandoId(null)
  }

  // Confirmación del cliente de que ya recibió su pedido. Por ahora esto
  // solo marca `liberado_en` en la base de datos (comprobante + registro),
  // todavía no libera dinero en Mercado Pago porque los pedidos se siguen
  // cobrando al instante — eso llega cuando pasemos pedidos a retención.
  async function confirmarRecepcion(pedido) {
    setError('')
    setLiberandoId(pedido.id)
    try {
      const { data, error: fnError } = await supabase.functions.invoke('liberar-pedido', {
        body: { pedidoId: pedido.id, clienteId: userId }
      })
      if (fnError || !data?.ok) {
        setError(data?.error || 'No se pudo confirmar. Intenta de nuevo.')
        setLiberandoId(null)
        return
      }
      setPedidos(prev => prev.map(p => p.id === pedido.id ? { ...p, liberado_en: new Date().toISOString() } : p))
    } catch {
      setError('Error de conexión. Intenta de nuevo.')
    }
    setLiberandoId(null)
  }

  if (loading) {
    return <div style={{ minHeight: '100vh', background: '#0D0D0D', display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'rgba(255,255,255,0.3)', fontFamily: 'sans-serif' }}>Cargando...</div>
  }

  return (
    <div style={{ minHeight: '100vh', background: '#0D0D0D', fontFamily: 'sans-serif', color: 'white' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: '12px', padding: '16px 20px', borderBottom: '0.5px solid rgba(255,255,255,0.1)' }}>
        <button type="button" onClick={onVolver} style={{ background: 'transparent', color: 'rgba(255,255,255,0.6)', border: 'none', fontSize: '20px', cursor: 'pointer' }}>←</button>
        <h2 style={{ fontSize: '18px', fontWeight: '700', color: 'white' }}>Mis pedidos</h2>
      </div>

      <div style={{ padding: '20px', display: 'flex', flexDirection: 'column', gap: '12px' }}>
        {error && (
          <div style={{ background: 'rgba(240,149,149,0.08)', border: '0.5px solid rgba(240,149,149,0.3)', borderRadius: '12px', padding: '12px 16px', fontSize: '13px', color: '#F09595', textAlign: 'center' }}>
            {error}
          </div>
        )}

        {pedidos.length === 0 && (
          <div style={{ textAlign: 'center', padding: '60px 20px', color: 'rgba(255,255,255,0.3)' }}>
            <div style={{ fontSize: '48px', marginBottom: '16px' }}>🍽️</div>
            <p>Todavía no has hecho ningún pedido.</p>
          </div>
        )}

        {pedidos.map(pedido => {
          const etiqueta = ETIQUETAS_STATUS[pedido.status] || ETIQUETAS_STATUS.pendiente
          const puedeCancelar = pedido.status === 'pendiente'
          const puedeConfirmarRecepcion = pedido.status === 'entregado' && !pedido.liberado_en
          return (
            <div key={pedido.id} style={{ background: 'rgba(255,255,255,0.04)', border: '0.5px solid rgba(255,255,255,0.08)', borderRadius: '14px', padding: '14px 16px' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '10px' }}>
                {pedido.negocios?.foto_portada_url && (
                  <img src={pedido.negocios.foto_portada_url} alt={pedido.negocios.nombre} style={{ width: '36px', height: '36px', borderRadius: '9px', objectFit: 'cover', flexShrink: 0 }} />
                )}
                <p style={{ fontSize: '14px', fontWeight: '700', color: 'white', flex: 1 }}>{pedido.negocios?.nombre || 'Negocio'}</p>
                <span style={{ fontSize: '11px', color: 'rgba(255,255,255,0.4)' }}>
                  {new Date(pedido.creado_en).toLocaleString('es-MX', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}
                </span>
              </div>

              <span style={{ fontSize: '11px', fontWeight: '700', color: etiqueta.color, background: `${etiqueta.color}22`, padding: '4px 10px', borderRadius: '100px', display: 'inline-block', marginBottom: '10px' }}>
                {etiqueta.texto}
              </span>

              {pedido.status === 'cancelado' && (
                <p style={{ fontSize: '11px', color: 'rgba(255,255,255,0.4)', marginBottom: '10px', lineHeight: '1.4' }}>
                  💳 Tu dinero ya fue devuelto. Puede tardar de 5 a 10 días hábiles en reflejarse en tu tarjeta o estado de cuenta — eso depende de tu banco, no de Chamba.
                </p>
              )}

              {(pedido.items || []).map((it, i) => (
                <p key={i} style={{ fontSize: '13px', color: 'rgba(255,255,255,0.8)', marginBottom: '2px' }}>
                  {it.cantidad}x {it.nombre} — ${it.precio * it.cantidad}
                </p>
              ))}

              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: '8px', paddingTop: '8px', borderTop: '0.5px solid rgba(255,255,255,0.08)' }}>
                <span style={{ fontSize: '11px', color: 'rgba(255,255,255,0.4)' }}>
                  {pedido.tipo_entrega === 'domicilio' ? '🛵 A domicilio' : '🚶 Recoges tú'}
                </span>
                <p style={{ fontSize: '15px', fontWeight: '800', color: '#1D9E75' }}>${pedido.total ?? pedido.subtotal} MXN</p>
              </div>

              {puedeConfirmarRecepcion && (
                <div style={{ background: 'rgba(29,158,117,0.06)', border: '0.5px solid rgba(29,158,117,0.25)', borderRadius: '12px', padding: '12px 14px', marginTop: '12px' }}>
                  {pedido.foto_entrega_url && (
                    <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '10px' }}>
                      <img src={pedido.foto_entrega_url} alt="Comprobante de entrega" style={{ width: '44px', height: '44px', borderRadius: '10px', objectFit: 'cover', flexShrink: 0 }} />
                      <p style={{ fontSize: '12px', color: 'rgba(255,255,255,0.6)' }}>
                        Entregado a: <strong style={{ color: 'white' }}>{pedido.nombre_recibe || 'Sin nombre'}</strong>
                      </p>
                    </div>
                  )}
                  <p style={{ fontSize: '12px', color: 'rgba(255,255,255,0.5)', marginBottom: '10px', lineHeight: '1.4' }}>
                    ¿Ya recibiste tu pedido? Si no confirmas, se considera recibido automáticamente a los 15 minutos.
                  </p>
                  <button type="button" disabled={liberandoId === pedido.id}
                    onClick={() => confirmarRecepcion(pedido)}
                    style={{ width: '100%', padding: '10px', background: '#1D9E75', color: 'white', border: 'none', borderRadius: '10px', fontSize: '13px', fontWeight: '700', cursor: 'pointer', fontFamily: 'sans-serif' }}>
                    {liberandoId === pedido.id ? 'Confirmando...' : '✅ Sí, ya lo recibí'}
                  </button>
                </div>
              )}
              {pedido.status === 'entregado' && pedido.liberado_en && (
                <p style={{ fontSize: '11px', color: 'rgba(255,255,255,0.35)', marginTop: '10px' }}>✅ Recepción confirmada</p>
              )}

              {puedeCancelar && (
                <button type="button" disabled={cancelandoId === pedido.id}
                  onClick={() => cancelarPedido(pedido)}
                  style={{ width: '100%', marginTop: '12px', padding: '12px', background: 'transparent', color: '#F09595', border: '0.5px solid rgba(240,149,149,0.3)', borderRadius: '10px', fontSize: '13px', fontWeight: '600', cursor: 'pointer', fontFamily: 'sans-serif' }}>
                  {cancelandoId === pedido.id ? 'Cancelando y reembolsando...' : '❌ Cancelar pedido'}
                </button>
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}
