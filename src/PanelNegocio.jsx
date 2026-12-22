import { useState, useEffect } from 'react'
import { supabase } from './supabaseClient'
import { MapContainer, TileLayer, Marker, useMapEvents } from 'react-leaflet'
import 'leaflet/dist/leaflet.css'
import { esZonaIstmo } from './zonaIstmo'
import { sanitizarCampo, tieneInyeccionSQL } from './sanitize'
import { enviarNotificacionCompleta } from './guardarNotificacion'

const CATEGORIAS_PRODUCTO = ['Platillos', 'Bebidas', 'Antojitos', 'Botanas', 'Postres', 'Abarrotes', 'Otro']

const CATEGORIAS_NEGOCIO = [
  { key: 'tiendita', icono: '🏪', label: 'Tiendita' },
  { key: 'restaurante', icono: '🍽️', label: 'Restaurante' },
  { key: 'antojitos', icono: '🌮', label: 'Antojitos' },
  { key: 'panaderia', icono: '🥖', label: 'Panadería' },
  { key: 'otro', icono: '✨', label: 'Otro' },
]

const ETIQUETAS_STATUS = {
  pendiente: { texto: '🆕 Nuevo', color: '#E8A030' },
  confirmado_negocio: { texto: '✅ Aceptado', color: '#378ADD' },
  preparando: { texto: '🔥 Preparando', color: '#E8A030' },
  listo_recoger: { texto: '📦 Listo', color: '#1D9E75' },
  entregado: { texto: '✅ Entregado', color: '#1D9E75' },
  cancelado: { texto: '❌ Cancelado', color: '#F09595' },
}

function MarcarEnMapa({ posicion, onMover }) {
  useMapEvents({
    click(e) { onMover([e.latlng.lat, e.latlng.lng]) },
  })
  return posicion ? <Marker position={posicion} /> : null
}

// ── Horario automático ──
// Guardamos un horario semanal y, si está activado, un cron en Supabase
// (función actualizar-horarios) revisa cada rato y prende/apaga
// abierto_ahora solo — así ya no depende de que alguien se acuerde de
// abrir la app. Aquí solo calculamos el estado al momento de guardar,
// para que se refleje de inmediato sin esperar al siguiente cron.
const DIAS_SEMANA = ['domingo', 'lunes', 'martes', 'miercoles', 'jueves', 'viernes', 'sabado']
const DIAS_LABEL = { domingo: 'Domingo', lunes: 'Lunes', martes: 'Martes', miercoles: 'Miércoles', jueves: 'Jueves', viernes: 'Viernes', sabado: 'Sábado' }

function horarioPorDefecto() {
  const base = {}
  DIAS_SEMANA.forEach(d => { base[d] = { activo: true, abre: '09:00', cierra: '20:00' } })
  return base
}

function estaAbiertoAhoraPorHorario(horario) {
  if (!horario) return false
  const ahora = new Date()
  const dia = DIAS_SEMANA[ahora.getDay()]
  const config = horario[dia]
  if (!config || !config.activo) return false
  const horaMinutos = ahora.getHours() * 60 + ahora.getMinutes()
  const [hA, mA] = (config.abre || '00:00').split(':').map(Number)
  const [hC, mC] = (config.cierra || '00:00').split(':').map(Number)
  const abre = hA * 60 + mA
  const cierra = hC * 60 + mC
  if (cierra <= abre) return false // horario que cruza medianoche no soportado todavía
  return horaMinutos >= abre && horaMinutos < cierra
}

export default function PanelNegocio({ userId, onVolver }) {
  const [negocio, setNegocio] = useState(null)
  const [productos, setProductos] = useState([])
  const [pedidos, setPedidos] = useState([])
  const [pestanaActiva, setPestanaActiva] = useState('pedidos')
  const [avanzandoPedido, setAvanzandoPedido] = useState(null)
  const [cancelandoPedido, setCancelandoPedido] = useState(null)
  const [errorPedidoAccion, setErrorPedidoAccion] = useState('')
  const [loading, setLoading] = useState(true)
  const [cambiandoEstado, setCambiandoEstado] = useState(false)
  const [mostrarForm, setMostrarForm] = useState(false)
  const [conectandoMP, setConectandoMP] = useState(false)

  const [nombreProd, setNombreProd] = useState('')
  const [precioProd, setPrecioProd] = useState('')
  const [categoriaProd, setCategoriaProd] = useState('')
  const [fotoProdUrl, setFotoProdUrl] = useState(null)
  const [subiendoFotoProd, setSubiendoFotoProd] = useState(false)
  const [guardandoProd, setGuardandoProd] = useState(false)
  const [erroresProd, setErroresProd] = useState({})

  // ── Confirmar entrega con foto (pedidos que recoge el cliente en el negocio) ──
  const [pedidoEntregando, setPedidoEntregando] = useState(null)
  const [fotoEntregaUrl, setFotoEntregaUrl] = useState(null)
  const [nombreRecibe, setNombreRecibe] = useState('')
  const [subiendoFotoEntrega, setSubiendoFotoEntrega] = useState(false)
  const [guardandoEntrega, setGuardandoEntrega] = useState(false)
  const [erroresEntrega, setErroresEntrega] = useState({})

  // ── Editar negocio ──
  const [mostrarEditar, setMostrarEditar] = useState(false)
  const [editFotoUrl, setEditFotoUrl] = useState(null)
  const [editNombre, setEditNombre] = useState('')
  const [editCategoria, setEditCategoria] = useState('')
  const [editEsCasa, setEditEsCasa] = useState(false)
  const [editDescripcion, setEditDescripcion] = useState('')
  const [editDireccion, setEditDireccion] = useState('')
  const [editTelefono, setEditTelefono] = useState('')
  const [editUbicacion, setEditUbicacion] = useState(null)
  const [editFueraDeZona, setEditFueraDeZona] = useState(false)
  const [editHorarioAutomatico, setEditHorarioAutomatico] = useState(false)
  const [editHorario, setEditHorario] = useState(horarioPorDefecto())
  const [subiendoFotoEdit, setSubiendoFotoEdit] = useState(false)
  const [guardandoEdit, setGuardandoEdit] = useState(false)
  const [erroresEdit, setErroresEdit] = useState({})

  useEffect(() => { cargarNegocio() }, [])

  useEffect(() => {
    if (!negocio) return
    const channel = supabase.channel('pedidos-negocio-' + negocio.id)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'pedidos', filter: `negocio_id=eq.${negocio.id}` }, () => {
        cargarPedidos(negocio.id)
      })
      .subscribe()
    return () => supabase.removeChannel(channel)
  }, [negocio])

  async function cargarNegocio() {
    const { data } = await supabase.from('negocios').select('*').eq('usuario_id', userId).maybeSingle()
    setNegocio(data)
    if (data) {
      await cargarProductos(data.id)
      await cargarPedidos(data.id)
    }
    setLoading(false)
  }

  async function cargarProductos(negocioId) {
    const { data } = await supabase.from('productos_menu').select('*').eq('negocio_id', negocioId).order('creado_en', { ascending: false })
    if (data) setProductos(data)
  }

  async function cargarPedidos(negocioId) {
    const { data } = await supabase.from('pedidos').select('*').eq('negocio_id', negocioId).order('creado_en', { ascending: false })
    if (data) setPedidos(data)
  }

  async function avanzarPedido(pedido, nuevoStatus, notifTitulo, notifCuerpo) {
    setAvanzandoPedido(pedido.id)
    await supabase.from('pedidos').update({ status: nuevoStatus }).eq('id', pedido.id)
    setPedidos(prev => prev.map(p => p.id === pedido.id ? { ...p, status: nuevoStatus } : p))
    await enviarNotificacionCompleta({ usuarioId: pedido.cliente_id, titulo: notifTitulo, cuerpo: notifCuerpo, tipo: 'general' })
    setAvanzandoPedido(null)
  }

  // ── Confirmar entrega con foto + nombre (recoger en el negocio) ──
  // Antes esto lo hacía avanzarPedido() directo a 'entregado'. Ahora, para
  // tener comprobante de a quién se le entregó (como Amazon), abrimos un
  // modal que pide foto y nombre obligatorios antes de marcar el pedido
  // como entregado.
  function abrirModalEntrega(pedido) {
    setFotoEntregaUrl(null)
    setNombreRecibe('')
    setErroresEntrega({})
    setPedidoEntregando(pedido)
  }

  async function subirFotoEntrega(e) {
    const file = e.target.files[0]
    if (!file || !pedidoEntregando) return
    setSubiendoFotoEntrega(true)
    const ext = file.name.split('.').pop()
    const path = `entregas/${pedidoEntregando.id}/${Date.now()}.${ext}`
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
    if (!nombreRecibe.trim()) e.nombre = 'Escribe el nombre de quien recibió'
    setErroresEntrega(e)
    if (Object.keys(e).length > 0) return

    setGuardandoEntrega(true)
    const pedido = pedidoEntregando
    const nombreLimpio = sanitizarCampo(nombreRecibe, 80)
    await supabase.from('pedidos').update({
      status: 'entregado',
      foto_entrega_url: fotoEntregaUrl,
      nombre_recibe: nombreLimpio,
      entregado_en: new Date().toISOString(),
    }).eq('id', pedido.id)
    setPedidos(prev => prev.map(p => p.id === pedido.id ? { ...p, status: 'entregado', foto_entrega_url: fotoEntregaUrl, nombre_recibe: nombreLimpio } : p))
    await enviarNotificacionCompleta({ usuarioId: pedido.cliente_id, titulo: '🎉 ¡Gracias por tu compra!', cuerpo: 'Esperamos que lo disfrutes.', tipo: 'general' })
    setGuardandoEntrega(false)
    setPedidoEntregando(null)
  }

  // Rechazar un pedido YA PAGADO — hace un reembolso real en Mercado Pago
  // (ver cancelar-pedido/index.ts). Solo se puede mientras no esté "listo
  // para recoger" — si ya se preparó y está listo, ya no tiene caso.
  async function rechazarPedido(pedido) {
    setErrorPedidoAccion('')
    setCancelandoPedido(pedido.id)
    try {
      const { data, error } = await supabase.functions.invoke('cancelar-pedido', {
        body: { pedidoId: pedido.id, canceladoPor: 'negocio' }
      })
      if (error || !data?.ok) {
        setErrorPedidoAccion(data?.error || 'No se pudo rechazar el pedido. Intenta de nuevo.')
        setCancelandoPedido(null)
        return
      }
      setPedidos(prev => prev.map(p => p.id === pedido.id ? { ...p, status: 'cancelado', pago_status: 'reembolsado' } : p))
      await enviarNotificacionCompleta({
        usuarioId: pedido.cliente_id,
        titulo: '❌ Pedido rechazado',
        cuerpo: 'El negocio no pudo surtir tu pedido. Ya se te reembolsó el pago completo.',
        tipo: 'general',
      })
    } catch {
      setErrorPedidoAccion('Error de conexión. Intenta de nuevo.')
    }
    setCancelandoPedido(null)
  }

  async function toggleAbierto() {
    setCambiandoEstado(true)
    const nuevoEstado = !negocio.abierto_ahora
    await supabase.from('negocios').update({ abierto_ahora: nuevoEstado }).eq('id', negocio.id)
    setNegocio(prev => ({ ...prev, abierto_ahora: nuevoEstado }))
    setCambiandoEstado(false)
  }

  async function toggleDisponible(producto) {
    const nuevo = !producto.disponible
    setProductos(prev => prev.map(p => p.id === producto.id ? { ...p, disponible: nuevo } : p))
    await supabase.from('productos_menu').update({ disponible: nuevo }).eq('id', producto.id)
  }

  async function subirFotoProducto(e) {
    const file = e.target.files[0]
    if (!file) return
    setSubiendoFotoProd(true)
    const ext = file.name.split('.').pop()
    const path = `negocios/${negocio.id}/productos/${Date.now()}_${Math.random().toString(36).slice(2)}.${ext}`
    const { error } = await supabase.storage.from('avatares').upload(path, file, { upsert: true, contentType: file.type })
    if (!error) {
      const { data } = supabase.storage.from('avatares').getPublicUrl(path)
      setFotoProdUrl(data.publicUrl)
      setErroresProd(p => ({ ...p, foto: null }))
    }
    setSubiendoFotoProd(false)
  }

  function validarProducto() {
    const e = {}
    if (!nombreProd.trim()) e.nombre = 'El nombre es obligatorio'
    if (!precioProd || parseFloat(precioProd) <= 0) e.precio = 'Pon un precio válido'
    if (!fotoProdUrl) e.foto = 'La foto es obligatoria'
    setErroresProd(e)
    return Object.keys(e).length === 0
  }

  async function agregarProducto() {
    if (!validarProducto()) return
    if (tieneInyeccionSQL(nombreProd)) { setErroresProd(p => ({ ...p, nombre: 'Contenido no válido detectado' })); return }
    setGuardandoProd(true)
    const { error } = await supabase.from('productos_menu').insert({
      negocio_id: negocio.id,
      nombre: sanitizarCampo(nombreProd, 60),
      precio: parseFloat(precioProd),
      foto_url: fotoProdUrl,
      categoria: categoriaProd || null,
      disponible: true,
    })
    setGuardandoProd(false)
    if (!error) {
      setNombreProd(''); setPrecioProd(''); setCategoriaProd(''); setFotoProdUrl(null); setErroresProd({})
      setMostrarForm(false)
      await cargarProductos(negocio.id)
    } else {
      setErroresProd(p => ({ ...p, general: 'No se pudo guardar el producto. Intenta de nuevo.' }))
    }
  }

  async function conectarMercadoPago() {
    setConectandoMP(true)
    try {
      const { data, error } = await supabase.functions.invoke('oauth-mp-negocio', { body: { negocioId: negocio.id } })
      if (!error && data?.url) {
        window.location.href = data.url
        return
      }
    } catch {
      // seguimos al setConectandoMP(false) de abajo
    }
    setConectandoMP(false)
  }

  // ── Editar negocio ──
  function abrirEditar() {
    setEditFotoUrl(negocio.foto_portada_url || null)
    setEditNombre(negocio.nombre || '')
    setEditCategoria(negocio.categoria || '')
    setEditEsCasa(!!negocio.es_casa)
    setEditDescripcion(negocio.descripcion || '')
    setEditDireccion(negocio.direccion || '')
    setEditTelefono(negocio.telefono_contacto || '')
    setEditUbicacion(negocio.lat && negocio.lng ? [negocio.lat, negocio.lng] : null)
    setEditFueraDeZona(false)
    setEditHorarioAutomatico(!!negocio.horario_automatico)
    setEditHorario(negocio.horario || horarioPorDefecto())
    setErroresEdit({})
    setMostrarEditar(true)
    if (!negocio.lat && navigator.geolocation) {
      navigator.geolocation.getCurrentPosition(
        (pos) => setEditUbicacion([pos.coords.latitude, pos.coords.longitude]),
        () => setEditUbicacion([16.1833, -95.2000])
      )
    }
  }

  function cambiarDiaHorario(dia, campo, valor) {
    setEditHorario(prev => ({ ...prev, [dia]: { ...prev[dia], [campo]: valor } }))
  }

  function copiarLunesATodos() {
    const lunes = editHorario.lunes
    const nuevo = {}
    DIAS_SEMANA.forEach(d => { nuevo[d] = { ...lunes } })
    setEditHorario(nuevo)
  }

  function moverPinEdit(nuevaPos) {
    const [lat, lng] = nuevaPos
    if (!esZonaIstmo(lat, lng)) { setEditFueraDeZona(true); return }
    setEditFueraDeZona(false)
    setEditUbicacion(nuevaPos)
  }

  async function subirFotoNegocio(e) {
    const file = e.target.files[0]
    if (!file) return
    setSubiendoFotoEdit(true)
    const ext = file.name.split('.').pop()
    const path = `negocios/${negocio.id}/portada_${Date.now()}.${ext}`
    const { error } = await supabase.storage.from('avatares').upload(path, file, { upsert: true, contentType: file.type })
    if (!error) {
      const { data } = supabase.storage.from('avatares').getPublicUrl(path)
      setEditFotoUrl(data.publicUrl)
    }
    setSubiendoFotoEdit(false)
  }

  function validarEdicion() {
    const e = {}
    if (!editNombre.trim()) e.nombre = 'El nombre es obligatorio'
    if (!editDescripcion.trim()) e.descripcion = 'La descripción es obligatoria'
    if (!editFotoUrl) e.foto = 'La foto es obligatoria'
    setErroresEdit(e)
    return Object.keys(e).length === 0
  }

  async function guardarEdicion() {
    if (!validarEdicion()) return
    if (tieneInyeccionSQL(editNombre) || tieneInyeccionSQL(editDescripcion)) {
      setErroresEdit(p => ({ ...p, general: 'Contenido no válido detectado' })); return
    }
    setGuardandoEdit(true)

    // Si prende el horario automático, calculamos de una vez si debería
    // estar abierto AHORITA, para que no tenga que esperar al cron.
    const cambiosHorario = editHorarioAutomatico
      ? { horario_automatico: true, horario: editHorario, abierto_ahora: estaAbiertoAhoraPorHorario(editHorario) }
      : { horario_automatico: false }

    const { error } = await supabase.from('negocios').update({
      foto_portada_url: editFotoUrl,
      nombre: sanitizarCampo(editNombre, 60),
      categoria: editCategoria || null,
      es_casa: editEsCasa,
      descripcion: sanitizarCampo(editDescripcion, 300),
      direccion: editDireccion ? sanitizarCampo(editDireccion, 120) : null,
      telefono_contacto: editTelefono ? sanitizarCampo(editTelefono, 20) : null,
      ...(editUbicacion ? { lat: editUbicacion[0], lng: editUbicacion[1] } : {}),
      ...cambiosHorario,
    }).eq('id', negocio.id)
    setGuardandoEdit(false)
    if (!error) {
      setNegocio(prev => ({
        ...prev,
        foto_portada_url: editFotoUrl,
        nombre: editNombre,
        categoria: editCategoria || null,
        es_casa: editEsCasa,
        descripcion: editDescripcion,
        direccion: editDireccion || null,
        telefono_contacto: editTelefono || null,
        ...(editUbicacion ? { lat: editUbicacion[0], lng: editUbicacion[1] } : {}),
        ...cambiosHorario,
      }))
      setMostrarEditar(false)
    } else {
      setErroresEdit(p => ({ ...p, general: 'No se pudo guardar. Intenta de nuevo.' }))
    }
  }

  const inputStyle = (error) => ({
    width: '100%', background: 'rgba(255,255,255,0.06)',
    border: `0.5px solid ${error ? '#F09595' : 'rgba(255,255,255,0.15)'}`,
    borderRadius: '12px', padding: '14px 16px',
    color: 'white', fontSize: '15px', fontFamily: 'sans-serif', outline: 'none',
  })

  if (loading) {
    return <div style={{ minHeight: '100vh', background: '#0D0D0D', display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'rgba(255,255,255,0.3)', fontFamily: 'sans-serif' }}>Cargando...</div>
  }

  if (!negocio) {
    return (
      <div style={{ minHeight: '100vh', background: '#0D0D0D', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', fontFamily: 'sans-serif', color: 'white', padding: '24px', textAlign: 'center' }}>
        <div style={{ fontSize: '56px', marginBottom: '16px' }}>🏪</div>
        <p style={{ color: 'rgba(255,255,255,0.5)', marginBottom: '20px' }}>Todavía no has registrado tu negocio.</p>
        <button type="button" onClick={onVolver} style={{ background: '#1D9E75', color: 'white', border: 'none', borderRadius: '12px', padding: '14px 24px', fontSize: '14px', fontWeight: '600', cursor: 'pointer', fontFamily: 'sans-serif' }}>Volver</button>
      </div>
    )
  }

  const mpConectado = !!negocio.mp_account_id

  return (
    <div style={{ minHeight: '100vh', background: '#0D0D0D', fontFamily: 'sans-serif', color: 'white' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: '12px', padding: '16px 20px', borderBottom: '0.5px solid rgba(255,255,255,0.1)' }}>
        <button type="button" onClick={onVolver} style={{ background: 'transparent', color: 'rgba(255,255,255,0.6)', border: 'none', fontSize: '20px', cursor: 'pointer' }}>←</button>
        <h2 style={{ fontSize: '18px', fontWeight: '700', color: 'white', flex: 1 }}>Mi negocio</h2>
        <button type="button" onClick={abrirEditar} style={{ background: 'rgba(255,255,255,0.06)', color: 'rgba(255,255,255,0.7)', border: '0.5px solid rgba(255,255,255,0.15)', borderRadius: '10px', padding: '8px 12px', fontSize: '12px', fontWeight: '600', cursor: 'pointer', fontFamily: 'sans-serif' }}>
          ✏️ Editar
        </button>
      </div>

      {/* Aviso si todavía no conecta Mercado Pago */}
      {!mpConectado && (
        <div style={{ margin: '16px 20px 0', background: 'rgba(232,160,48,0.08)', border: '0.5px solid rgba(232,160,48,0.3)', borderRadius: '12px', padding: '12px 14px', display: 'flex', alignItems: 'center', gap: '10px' }}>
          <span style={{ fontSize: '18px' }}>⚠️</span>
          <p style={{ fontSize: '12px', color: '#E8A030', flex: 1 }}>
            Falta conectar tu cuenta de Mercado Pago para poder cobrar tus pedidos.{' '}
            <button type="button" onClick={() => setPestanaActiva('pagos')} style={{ background: 'transparent', border: 'none', color: '#E8A030', textDecoration: 'underline', fontWeight: '700', cursor: 'pointer', fontFamily: 'sans-serif', padding: 0, fontSize: '12px' }}>
              Conectar ahora
            </button>
          </p>
        </div>
      )}

      {/* Encabezado del negocio */}
      <div style={{ padding: '20px', display: 'flex', gap: '14px', alignItems: 'center', borderBottom: '0.5px solid rgba(255,255,255,0.08)' }}>
        <img src={negocio.foto_portada_url} alt={negocio.nombre} style={{ width: '64px', height: '64px', borderRadius: '14px', objectFit: 'cover', border: '2px solid rgba(29,158,117,0.4)' }} />
        <div style={{ flex: 1, minWidth: 0 }}>
          <p style={{ fontSize: '16px', fontWeight: '700', color: 'white' }}>{negocio.nombre}</p>
          {negocio.es_casa && (
            <span style={{ fontSize: '10px', color: '#E8A030', background: 'rgba(232,160,48,0.1)', border: '0.5px solid rgba(232,160,48,0.3)', borderRadius: '100px', padding: '2px 8px', display: 'inline-block', marginTop: '4px' }}>🏠 Negocio en casa</span>
          )}
        </div>
        {negocio.horario_automatico ? (
          <button type="button" onClick={abrirEditar} title="Según tu horario — toca para editarlo" style={{
            background: negocio.abierto_ahora ? 'rgba(29,158,117,0.15)' : 'rgba(255,255,255,0.06)',
            color: negocio.abierto_ahora ? '#1D9E75' : 'rgba(255,255,255,0.5)',
            border: `1px solid ${negocio.abierto_ahora ? 'rgba(29,158,117,0.4)' : 'rgba(255,255,255,0.15)'}`,
            borderRadius: '100px', padding: '10px 16px', fontSize: '12px', fontWeight: '700', cursor: 'pointer', fontFamily: 'sans-serif', flexShrink: 0, textAlign: 'center', lineHeight: '1.3',
          }}>
            {negocio.abierto_ahora ? '🟢 Abierto' : '⚪ Cerrado'}<br /><span style={{ fontSize: '9px', fontWeight: '400', opacity: 0.7 }}>🕐 según tu horario</span>
          </button>
        ) : (
          <button type="button" onClick={toggleAbierto} disabled={cambiandoEstado} style={{
            background: negocio.abierto_ahora ? 'rgba(29,158,117,0.15)' : 'rgba(255,255,255,0.06)',
            color: negocio.abierto_ahora ? '#1D9E75' : 'rgba(255,255,255,0.5)',
            border: `1px solid ${negocio.abierto_ahora ? 'rgba(29,158,117,0.4)' : 'rgba(255,255,255,0.15)'}`,
            borderRadius: '100px', padding: '10px 16px', fontSize: '13px', fontWeight: '700', cursor: 'pointer', fontFamily: 'sans-serif', flexShrink: 0,
          }}>
            {negocio.abierto_ahora ? '🟢 Abierto' : '⚪ Cerrado'}
          </button>
        )}
      </div>

      {/* Selector de pestañas */}
      <div style={{ display: 'flex', gap: '6px', padding: '14px 20px 0' }}>
        {[['pedidos', '📋', 'Pedidos', pedidos.filter(p => !['entregado', 'cancelado'].includes(p.status)).length], ['menu', '🍽️', 'Menú', 0], ['pagos', '💳', 'Pagos', mpConectado ? 0 : 1]].map(([key, icon, label, count]) => (
          <button key={key} type="button" onClick={() => setPestanaActiva(key)} style={{
            flex: 1, padding: '10px 4px', border: 'none', borderRadius: '10px',
            background: pestanaActiva === key ? '#1D9E75' : 'rgba(255,255,255,0.06)',
            color: pestanaActiva === key ? 'white' : 'rgba(255,255,255,0.5)',
            fontSize: '12px', fontWeight: pestanaActiva === key ? '700' : '400', cursor: 'pointer', fontFamily: 'sans-serif',
          }}>
            {icon} {label} {count > 0 && `(${count})`}
          </button>
        ))}
      </div>

      {/* Pestaña: Pedidos */}
      {pestanaActiva === 'pedidos' && (
        <div style={{ padding: '20px', display: 'flex', flexDirection: 'column', gap: '12px' }}>
          {errorPedidoAccion && (
            <div style={{ background: 'rgba(240,149,149,0.08)', border: '0.5px solid rgba(240,149,149,0.3)', borderRadius: '12px', padding: '12px 16px', fontSize: '13px', color: '#F09595', textAlign: 'center' }}>
              {errorPedidoAccion}
            </div>
          )}
          {pedidos.length === 0 && (
            <div style={{ textAlign: 'center', padding: '40px 20px', color: 'rgba(255,255,255,0.3)' }}>
              <div style={{ fontSize: '40px', marginBottom: '12px' }}>📋</div>
              <p>Todavía no te ha llegado ningún pedido.</p>
            </div>
          )}

          {pedidos.map(pedido => {
            const etiqueta = ETIQUETAS_STATUS[pedido.status] || ETIQUETAS_STATUS.pendiente
            return (
              <div key={pedido.id} style={{ background: 'rgba(255,255,255,0.04)', border: '0.5px solid rgba(255,255,255,0.08)', borderRadius: '14px', padding: '14px 16px' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: '10px' }}>
                  <span style={{ fontSize: '11px', fontWeight: '700', color: etiqueta.color, background: `${etiqueta.color}22`, padding: '4px 10px', borderRadius: '100px' }}>
                    {etiqueta.texto}
                  </span>
                  <span style={{ fontSize: '11px', color: 'rgba(255,255,255,0.4)' }}>
                    {pedido.tipo_entrega === 'domicilio' ? '🛵 A domicilio' : '🚶 Recoge el cliente'}
                  </span>
                </div>

                {pedido.items.map((it, i) => (
                  <p key={i} style={{ fontSize: '13px', color: 'rgba(255,255,255,0.8)', marginBottom: '2px' }}>
                    {it.cantidad}x {it.nombre} — ${it.precio * it.cantidad}
                  </p>
                ))}
                <p style={{ fontSize: '14px', fontWeight: '700', color: '#1D9E75', marginTop: '6px' }}>Total: ${pedido.subtotal} MXN</p>
                {pedido.pago_status === 'efectivo' && (
                  <p style={{ fontSize: '11px', color: '#E8A030', fontWeight: '700', marginTop: '4px' }}>
                    💵 Efectivo — {pedido.tipo_entrega === 'domicilio' ? 'te lo paga el repartidor al recoger' : 'cóbraselo al cliente cuando pase por él'}
                  </p>
                )}

                {pedido.status === 'pendiente' && (
                  <button type="button" disabled={avanzandoPedido === pedido.id}
                    onClick={() => avanzarPedido(pedido, 'confirmado_negocio', '✅ Pedido aceptado', 'Tu pedido fue aceptado, en breve lo empezamos a preparar.')}
                    style={{ width: '100%', marginTop: '12px', padding: '12px', background: '#1D9E75', color: 'white', border: 'none', borderRadius: '10px', fontSize: '13px', fontWeight: '700', cursor: 'pointer', fontFamily: 'sans-serif' }}>
                    ✅ Aceptar pedido
                  </button>
                )}
                {pedido.status === 'confirmado_negocio' && (
                  <button type="button" disabled={avanzandoPedido === pedido.id}
                    onClick={() => avanzarPedido(pedido, 'preparando', '🔥 Preparando tu pedido', 'Ya nos pusimos a cocinar tu pedido.')}
                    style={{ width: '100%', marginTop: '12px', padding: '12px', background: '#E8A030', color: 'white', border: 'none', borderRadius: '10px', fontSize: '13px', fontWeight: '700', cursor: 'pointer', fontFamily: 'sans-serif' }}>
                    🔥 Empezar a preparar
                  </button>
                )}
                {pedido.status === 'preparando' && (
                  <button type="button" disabled={avanzandoPedido === pedido.id}
                    onClick={() => avanzarPedido(pedido, 'listo_recoger',
                      '📦 ¡Tu pedido está listo!',
                      pedido.tipo_entrega === 'domicilio' ? 'Tu pedido está listo, esperando repartidor.' : 'Tu pedido está listo, ya puedes pasar por él.')}
                    style={{ width: '100%', marginTop: '12px', padding: '12px', background: '#1D9E75', color: 'white', border: 'none', borderRadius: '10px', fontSize: '13px', fontWeight: '700', cursor: 'pointer', fontFamily: 'sans-serif' }}>
                    📦 Ya está listo
                  </button>
                )}
                {pedido.status === 'listo_recoger' && pedido.tipo_entrega === 'recoge_cliente' && (
                  <button type="button"
                    onClick={() => abrirModalEntrega(pedido)}
                    style={{ width: '100%', marginTop: '12px', padding: '12px', background: '#1D9E75', color: 'white', border: 'none', borderRadius: '10px', fontSize: '13px', fontWeight: '700', cursor: 'pointer', fontFamily: 'sans-serif' }}>
                    📦 Ya lo recogió el cliente
                  </button>
                )}
                {pedido.status === 'listo_recoger' && pedido.tipo_entrega === 'domicilio' && (
                  <div style={{ marginTop: '12px', padding: '10px 14px', background: 'rgba(55,138,221,0.08)', border: '0.5px solid rgba(55,138,221,0.25)', borderRadius: '10px', fontSize: '12px', color: '#378ADD', textAlign: 'center' }}>
                    🛵 Esperando que un repartidor lo recoja...
                  </div>
                )}
                {['pendiente', 'confirmado_negocio', 'preparando'].includes(pedido.status) && (
                  <button type="button" disabled={cancelandoPedido === pedido.id}
                    onClick={() => rechazarPedido(pedido)}
                    style={{ width: '100%', marginTop: '8px', padding: '10px', background: 'transparent', color: '#F09595', border: '0.5px solid rgba(240,149,149,0.3)', borderRadius: '10px', fontSize: '12px', fontWeight: '600', cursor: 'pointer', fontFamily: 'sans-serif' }}>
                    {cancelandoPedido === pedido.id ? 'Rechazando y reembolsando...' : '❌ Rechazar y reembolsar'}
                  </button>
                )}
              </div>
            )
          })}
        </div>
      )}

      {/* Pestaña: Menú */}
      {pestanaActiva === 'menu' && (
      <div style={{ padding: '20px', display: 'flex', flexDirection: 'column', gap: '12px' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <p style={{ fontSize: '11px', color: 'rgba(255,255,255,0.4)', fontWeight: '600', textTransform: 'uppercase', letterSpacing: '0.06em' }}>
            Tu menú ({productos.length})
          </p>
          <button type="button" onClick={() => setMostrarForm(true)} style={{ background: 'rgba(29,158,117,0.15)', color: '#1D9E75', border: '1px solid rgba(29,158,117,0.4)', borderRadius: '10px', padding: '8px 14px', fontSize: '12px', fontWeight: '700', cursor: 'pointer', fontFamily: 'sans-serif' }}>
            + Agregar producto
          </button>
        </div>

        {productos.length === 0 && (
          <div style={{ textAlign: 'center', padding: '40px 20px', color: 'rgba(255,255,255,0.3)' }}>
            <div style={{ fontSize: '40px', marginBottom: '12px' }}>🍽️</div>
            <p>Aún no tienes productos. Agrega el primero para que los clientes puedan verlo.</p>
          </div>
        )}

        {productos.map(p => (
          <div key={p.id} style={{ display: 'flex', alignItems: 'center', gap: '12px', background: 'rgba(255,255,255,0.04)', border: '0.5px solid rgba(255,255,255,0.08)', borderRadius: '14px', padding: '12px 14px', opacity: p.disponible ? 1 : 0.5 }}>
            <img src={p.foto_url} alt={p.nombre} style={{ width: '54px', height: '54px', borderRadius: '10px', objectFit: 'cover', flexShrink: 0 }} />
            <div style={{ flex: 1, minWidth: 0 }}>
              <p style={{ fontSize: '14px', fontWeight: '600', color: 'white' }}>{p.nombre}</p>
              <p style={{ fontSize: '13px', color: '#1D9E75', fontWeight: '700' }}>${p.precio} MXN</p>
              {p.categoria && <p style={{ fontSize: '10px', color: 'rgba(255,255,255,0.3)' }}>{p.categoria}</p>}
            </div>
            <button type="button" onClick={() => toggleDisponible(p)} style={{
              flexShrink: 0, background: p.disponible ? 'rgba(29,158,117,0.15)' : 'rgba(240,149,149,0.1)',
              color: p.disponible ? '#1D9E75' : '#F09595',
              border: `1px solid ${p.disponible ? 'rgba(29,158,117,0.3)' : 'rgba(240,149,149,0.3)'}`,
              borderRadius: '8px', padding: '6px 10px', fontSize: '11px', fontWeight: '600', cursor: 'pointer', fontFamily: 'sans-serif',
            }}>
              {p.disponible ? '✅ Hay' : '❌ Se acabó'}
            </button>
          </div>
        ))}
      </div>
      )}

      {/* Pestaña: Pagos */}
      {pestanaActiva === 'pagos' && (
        <div style={{ padding: '20px', display: 'flex', flexDirection: 'column', gap: '14px' }}>
          {mpConectado ? (
            <div style={{ background: 'rgba(29,158,117,0.08)', border: '0.5px solid rgba(29,158,117,0.3)', borderRadius: '14px', padding: '20px', textAlign: 'center' }}>
              <div style={{ fontSize: '40px', marginBottom: '10px' }}>✅</div>
              <p style={{ fontSize: '15px', fontWeight: '700', color: '#1D9E75', marginBottom: '6px' }}>Cuenta de Mercado Pago conectada</p>
              <p style={{ fontSize: '13px', color: 'rgba(255,255,255,0.5)', lineHeight: '1.5' }}>
                Los pagos de tus pedidos se depositarán automáticamente en tu cuenta de Mercado Pago.
              </p>
            </div>
          ) : (
            <div style={{ background: 'rgba(255,255,255,0.04)', border: '0.5px solid rgba(255,255,255,0.08)', borderRadius: '14px', padding: '20px', textAlign: 'center' }}>
              <div style={{ fontSize: '40px', marginBottom: '10px' }}>💳</div>
              <p style={{ fontSize: '15px', fontWeight: '700', color: 'white', marginBottom: '6px' }}>Conecta tu cuenta de Mercado Pago</p>
              <p style={{ fontSize: '13px', color: 'rgba(255,255,255,0.5)', lineHeight: '1.5', marginBottom: '18px' }}>
                Es necesario para poder recibir pagos de tus pedidos directamente en tu cuenta.
              </p>
              <button type="button" onClick={conectarMercadoPago} disabled={conectandoMP}
                style={{ width: '100%', padding: '16px', background: conectandoMP ? 'rgba(29,158,117,0.5)' : '#1D9E75', color: 'white', border: 'none', borderRadius: '14px', fontSize: '15px', fontWeight: '700', cursor: 'pointer', fontFamily: 'sans-serif' }}>
                {conectandoMP ? 'Conectando...' : '💳 Conectar cuenta de Mercado Pago'}
              </button>
            </div>
          )}
        </div>
      )}

      {/* Modal para agregar producto */}
      {mostrarForm && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.75)', zIndex: 3000, display: 'flex', alignItems: 'flex-end', justifyContent: 'center' }}>
          <div style={{ background: '#161616', borderRadius: '20px 20px 0 0', padding: '24px 20px', width: '100%', maxWidth: '480px', maxHeight: '85vh', overflowY: 'auto' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '18px' }}>
              <h3 style={{ fontSize: '17px', fontWeight: '800', color: 'white' }}>Nuevo producto</h3>
              <button type="button" onClick={() => { setMostrarForm(false); setErroresProd({}) }} style={{ background: 'transparent', color: 'rgba(255,255,255,0.4)', border: 'none', fontSize: '22px', cursor: 'pointer' }}>✕</button>
            </div>

            {erroresProd.general && (
              <div style={{ background: 'rgba(240,149,149,0.08)', border: '0.5px solid rgba(240,149,149,0.3)', borderRadius: '12px', padding: '10px 14px', fontSize: '12px', color: '#F09595', marginBottom: '14px' }}>
                {erroresProd.general}
              </div>
            )}

            <div style={{ marginBottom: '14px' }}>
              <p style={{ fontSize: '11px', color: 'rgba(255,255,255,0.4)', marginBottom: '8px', fontWeight: '500', textTransform: 'uppercase', letterSpacing: '0.06em' }}>Foto del producto *</p>
              <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                {fotoProdUrl ? (
                  <img src={fotoProdUrl} alt="producto" style={{ width: '70px', height: '70px', borderRadius: '12px', objectFit: 'cover', border: '2px solid rgba(29,158,117,0.4)' }} />
                ) : (
                  <div style={{ width: '70px', height: '70px', borderRadius: '12px', background: erroresProd.foto ? 'rgba(240,149,149,0.08)' : 'rgba(255,255,255,0.06)', border: `1px dashed ${erroresProd.foto ? '#F09595' : 'rgba(255,255,255,0.2)'}`, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '24px' }}>🍽️</div>
                )}
                <label style={{ background: 'rgba(29,158,117,0.15)', color: '#1D9E75', border: '1px solid rgba(29,158,117,0.4)', borderRadius: '10px', padding: '10px 16px', fontSize: '13px', fontWeight: '600', cursor: 'pointer', fontFamily: 'sans-serif' }}>
                  {subiendoFotoProd ? '⏳ Subiendo...' : fotoProdUrl ? '✅ Cambiar' : '📷 Subir foto'}
                  <input type="file" accept="image/*" capture="environment" onChange={subirFotoProducto} style={{ display: 'none' }} disabled={subiendoFotoProd} />
                </label>
              </div>
              {erroresProd.foto && <p style={{ color: '#F09595', fontSize: '12px', marginTop: '6px' }}>{erroresProd.foto}</p>}
            </div>

            <div style={{ marginBottom: '14px' }}>
              <p style={{ fontSize: '11px', color: 'rgba(255,255,255,0.4)', marginBottom: '8px', fontWeight: '500', textTransform: 'uppercase', letterSpacing: '0.06em' }}>Nombre *</p>
              <input type="text" placeholder="Ej: Torta de milanesa" value={nombreProd}
                onChange={e => { setNombreProd(e.target.value); setErroresProd(p => ({ ...p, nombre: null })) }}
                style={inputStyle(erroresProd.nombre)}
              />
              {erroresProd.nombre && <p style={{ color: '#F09595', fontSize: '12px', marginTop: '4px' }}>{erroresProd.nombre}</p>}
            </div>

            <div style={{ marginBottom: '14px' }}>
              <p style={{ fontSize: '11px', color: 'rgba(255,255,255,0.4)', marginBottom: '8px', fontWeight: '500', textTransform: 'uppercase', letterSpacing: '0.06em' }}>Precio (MXN) *</p>
              <input type="number" inputMode="decimal" placeholder="Ej: 45" value={precioProd}
                onChange={e => { setPrecioProd(e.target.value); setErroresProd(p => ({ ...p, precio: null })) }}
                style={inputStyle(erroresProd.precio)}
              />
              {erroresProd.precio && <p style={{ color: '#F09595', fontSize: '12px', marginTop: '4px' }}>{erroresProd.precio}</p>}
            </div>

            <div style={{ marginBottom: '20px' }}>
              <p style={{ fontSize: '11px', color: 'rgba(255,255,255,0.4)', marginBottom: '10px', fontWeight: '500', textTransform: 'uppercase', letterSpacing: '0.06em' }}>Categoría (opcional)</p>
              <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                {CATEGORIAS_PRODUCTO.map(cat => (
                  <button key={cat} type="button" onClick={() => setCategoriaProd(categoriaProd === cat ? '' : cat)} style={{
                    padding: '7px 12px', borderRadius: '100px', fontSize: '12px', cursor: 'pointer', fontFamily: 'sans-serif',
                    background: categoriaProd === cat ? 'rgba(29,158,117,0.2)' : 'rgba(255,255,255,0.05)',
                    border: categoriaProd === cat ? '1px solid #1D9E75' : '0.5px solid rgba(255,255,255,0.1)',
                    color: categoriaProd === cat ? '#1D9E75' : 'rgba(255,255,255,0.6)',
                  }}>{cat}</button>
                ))}
              </div>
            </div>

            <button type="button" onClick={agregarProducto} disabled={guardandoProd}
              style={{ width: '100%', padding: '16px', background: guardandoProd ? 'rgba(29,158,117,0.5)' : '#1D9E75', color: 'white', border: 'none', borderRadius: '14px', fontSize: '15px', fontWeight: '700', cursor: 'pointer', fontFamily: 'sans-serif' }}>
              {guardandoProd ? 'Guardando...' : '💾 Guardar producto'}
            </button>
          </div>
        </div>
      )}

      {/* Modal: confirmar entrega con foto (recoge el cliente) */}
      {pedidoEntregando && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.75)', zIndex: 3000, display: 'flex', alignItems: 'flex-end', justifyContent: 'center' }}>
          <div style={{ background: '#161616', borderRadius: '20px 20px 0 0', padding: '24px 20px', width: '100%', maxWidth: '480px', maxHeight: '85vh', overflowY: 'auto' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '18px' }}>
              <h3 style={{ fontSize: '17px', fontWeight: '800', color: 'white' }}>Confirmar entrega</h3>
              <button type="button" onClick={() => setPedidoEntregando(null)} style={{ background: 'transparent', color: 'rgba(255,255,255,0.4)', border: 'none', fontSize: '22px', cursor: 'pointer' }}>✕</button>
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
                  <input type="file" accept="image/*" capture="environment" onChange={subirFotoEntrega} style={{ display: 'none' }} disabled={subiendoFotoEntrega} />
                </label>
              </div>
              {erroresEntrega.foto && <p style={{ color: '#F09595', fontSize: '12px', marginTop: '6px' }}>{erroresEntrega.foto}</p>}
            </div>

            <div style={{ marginBottom: '20px' }}>
              <p style={{ fontSize: '11px', color: 'rgba(255,255,255,0.4)', marginBottom: '8px', fontWeight: '500', textTransform: 'uppercase', letterSpacing: '0.06em' }}>Nombre de quien recibe *</p>
              <input type="text" placeholder="Ej: Juan Pérez" value={nombreRecibe}
                onChange={e => { setNombreRecibe(e.target.value); setErroresEntrega(p => ({ ...p, nombre: null })) }}
                style={inputStyle(erroresEntrega.nombre)}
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

      {/* Modal para editar el negocio */}
      {mostrarEditar && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.75)', zIndex: 3000, display: 'flex', alignItems: 'flex-end', justifyContent: 'center' }}>
          <div style={{ background: '#161616', borderRadius: '20px 20px 0 0', padding: '24px 20px', width: '100%', maxWidth: '480px', maxHeight: '88vh', overflowY: 'auto' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '18px' }}>
              <h3 style={{ fontSize: '17px', fontWeight: '800', color: 'white' }}>Editar mi negocio</h3>
              <button type="button" onClick={() => { setMostrarEditar(false); setErroresEdit({}) }} style={{ background: 'transparent', color: 'rgba(255,255,255,0.4)', border: 'none', fontSize: '22px', cursor: 'pointer' }}>✕</button>
            </div>

            {erroresEdit.general && (
              <div style={{ background: 'rgba(240,149,149,0.08)', border: '0.5px solid rgba(240,149,149,0.3)', borderRadius: '12px', padding: '10px 14px', fontSize: '12px', color: '#F09595', marginBottom: '14px' }}>
                {erroresEdit.general}
              </div>
            )}

            <div style={{ marginBottom: '14px' }}>
              <p style={{ fontSize: '11px', color: 'rgba(255,255,255,0.4)', marginBottom: '8px', fontWeight: '500', textTransform: 'uppercase', letterSpacing: '0.06em' }}>Foto del negocio *</p>
              <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                {editFotoUrl ? (
                  <img src={editFotoUrl} alt="negocio" style={{ width: '70px', height: '70px', borderRadius: '12px', objectFit: 'cover', border: '2px solid rgba(29,158,117,0.4)' }} />
                ) : (
                  <div style={{ width: '70px', height: '70px', borderRadius: '12px', background: erroresEdit.foto ? 'rgba(240,149,149,0.08)' : 'rgba(255,255,255,0.06)', border: `1px dashed ${erroresEdit.foto ? '#F09595' : 'rgba(255,255,255,0.2)'}`, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '24px' }}>🏪</div>
                )}
                <label style={{ background: 'rgba(29,158,117,0.15)', color: '#1D9E75', border: '1px solid rgba(29,158,117,0.4)', borderRadius: '10px', padding: '10px 16px', fontSize: '13px', fontWeight: '600', cursor: 'pointer', fontFamily: 'sans-serif' }}>
                  {subiendoFotoEdit ? '⏳ Subiendo...' : '📷 Cambiar foto'}
                  <input type="file" accept="image/*" capture="environment" onChange={subirFotoNegocio} style={{ display: 'none' }} disabled={subiendoFotoEdit} />
                </label>
              </div>
              {erroresEdit.foto && <p style={{ color: '#F09595', fontSize: '12px', marginTop: '6px' }}>{erroresEdit.foto}</p>}
            </div>

            <div style={{ marginBottom: '14px' }}>
              <p style={{ fontSize: '11px', color: 'rgba(255,255,255,0.4)', marginBottom: '8px', fontWeight: '500', textTransform: 'uppercase', letterSpacing: '0.06em' }}>Nombre del negocio *</p>
              <input type="text" placeholder="Ej: Tortas doña Lupe" value={editNombre}
                onChange={e => { setEditNombre(e.target.value); setErroresEdit(p => ({ ...p, nombre: null })) }}
                style={inputStyle(erroresEdit.nombre)}
              />
              {erroresEdit.nombre && <p style={{ color: '#F09595', fontSize: '12px', marginTop: '4px' }}>{erroresEdit.nombre}</p>}
            </div>

            <div style={{ marginBottom: '14px' }}>
              <p style={{ fontSize: '11px', color: 'rgba(255,255,255,0.4)', marginBottom: '10px', fontWeight: '500', textTransform: 'uppercase', letterSpacing: '0.06em' }}>Categoría</p>
              <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                {CATEGORIAS_NEGOCIO.map(cat => (
                  <button key={cat.key} type="button" onClick={() => setEditCategoria(cat.key)} style={{
                    padding: '8px 12px', borderRadius: '100px', fontSize: '12px', cursor: 'pointer', fontFamily: 'sans-serif',
                    background: editCategoria === cat.key ? 'rgba(29,158,117,0.2)' : 'rgba(255,255,255,0.05)',
                    border: editCategoria === cat.key ? '1px solid #1D9E75' : '0.5px solid rgba(255,255,255,0.1)',
                    color: editCategoria === cat.key ? '#1D9E75' : 'rgba(255,255,255,0.6)',
                  }}>{cat.icono} {cat.label}</button>
                ))}
              </div>
            </div>

            <label style={{ display: 'flex', alignItems: 'center', gap: '10px', padding: '12px', background: 'rgba(255,255,255,0.04)', borderRadius: '10px', marginBottom: '14px', cursor: 'pointer' }}>
              <input type="checkbox" checked={editEsCasa} onChange={e => setEditEsCasa(e.target.checked)} style={{ width: '18px', height: '18px', accentColor: '#1D9E75', cursor: 'pointer' }} />
              <span style={{ fontSize: '13px', color: 'rgba(255,255,255,0.7)' }}>🏠 Vendo desde mi casa (sin local comercial)</span>
            </label>

            <div style={{ marginBottom: '14px' }}>
              <p style={{ fontSize: '11px', color: 'rgba(255,255,255,0.4)', marginBottom: '8px', fontWeight: '500', textTransform: 'uppercase', letterSpacing: '0.06em' }}>Descripción *</p>
              <textarea placeholder="¿Qué vendes? ¿Qué te hace especial?" value={editDescripcion}
                onChange={e => { setEditDescripcion(e.target.value); setErroresEdit(p => ({ ...p, descripcion: null })) }}
                rows={3} style={{ ...inputStyle(erroresEdit.descripcion), resize: 'vertical', fontFamily: 'sans-serif' }}
              />
              {erroresEdit.descripcion && <p style={{ color: '#F09595', fontSize: '12px', marginTop: '4px' }}>{erroresEdit.descripcion}</p>}
            </div>

            <div style={{ marginBottom: '14px' }}>
              <p style={{ fontSize: '11px', color: 'rgba(255,255,255,0.4)', marginBottom: '8px', fontWeight: '500', textTransform: 'uppercase', letterSpacing: '0.06em' }}>Dirección (referencia)</p>
              <input type="text" placeholder="Ej: Frente al parque, Col. Centro" value={editDireccion}
                onChange={e => setEditDireccion(e.target.value)}
                style={inputStyle()}
              />
            </div>

            <div style={{ marginBottom: '14px' }}>
              <p style={{ fontSize: '11px', color: 'rgba(255,255,255,0.4)', marginBottom: '8px', fontWeight: '500', textTransform: 'uppercase', letterSpacing: '0.06em' }}>Teléfono de contacto</p>
              <input type="tel" placeholder="Ej: 9711234567" value={editTelefono}
                onChange={e => setEditTelefono(e.target.value)}
                style={inputStyle()}
              />
            </div>

            <div style={{ marginBottom: '20px' }}>
              <p style={{ fontSize: '11px', color: 'rgba(255,255,255,0.4)', marginBottom: '10px', fontWeight: '500', textTransform: 'uppercase', letterSpacing: '0.06em' }}>Ubicación — toca el mapa para moverla</p>
              {editUbicacion && (
                <div style={{ height: '200px', borderRadius: '14px', overflow: 'hidden', border: `0.5px solid ${editFueraDeZona ? '#F09595' : 'rgba(29,158,117,0.3)'}` }}>
                  <MapContainer center={editUbicacion} zoom={15} style={{ height: '100%', width: '100%' }} zoomControl={false}>
                    <TileLayer attribution='&copy; OpenStreetMap' url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png" />
                    <MarcarEnMapa posicion={editUbicacion} onMover={moverPinEdit} />
                  </MapContainer>
                </div>
              )}
              {editFueraDeZona && <p style={{ color: '#F09595', fontSize: '12px', marginTop: '6px' }}>⚠️ Ese punto queda fuera del Istmo de Tehuantepec.</p>}
            </div>

            <div style={{ marginBottom: '20px', background: 'rgba(255,255,255,0.03)', border: '0.5px solid rgba(255,255,255,0.08)', borderRadius: '14px', padding: '16px' }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: '10px', cursor: 'pointer', marginBottom: editHorarioAutomatico ? '16px' : '0' }}>
                <input type="checkbox" checked={editHorarioAutomatico} onChange={e => setEditHorarioAutomatico(e.target.checked)} style={{ width: '18px', height: '18px', accentColor: '#1D9E75', cursor: 'pointer' }} />
                <span style={{ fontSize: '13px', color: 'white', fontWeight: '600' }}>🕐 Usar horario automático</span>
              </label>
              {!editHorarioAutomatico && (
                <p style={{ fontSize: '11px', color: 'rgba(255,255,255,0.4)', lineHeight: '1.5' }}>
                  Si no lo activas, tienes que abrir y cerrar tu negocio a mano cada día desde el botón de arriba.
                </p>
              )}
              {editHorarioAutomatico && (
                <>
                  <p style={{ fontSize: '11px', color: 'rgba(255,255,255,0.4)', lineHeight: '1.5', marginBottom: '12px' }}>
                    Pon tus horas por día y el negocio se va a abrir y cerrar solo — aunque se te olvide entrar a la app.
                  </p>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                    {DIAS_SEMANA.map(dia => {
                      const config = editHorario[dia] || { activo: false, abre: '09:00', cierra: '20:00' }
                      return (
                        <div key={dia} style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                          <label style={{ display: 'flex', alignItems: 'center', gap: '6px', width: '92px', flexShrink: 0, cursor: 'pointer' }}>
                            <input type="checkbox" checked={config.activo} onChange={e => cambiarDiaHorario(dia, 'activo', e.target.checked)} style={{ width: '15px', height: '15px', accentColor: '#1D9E75', cursor: 'pointer' }} />
                            <span style={{ fontSize: '12px', color: config.activo ? 'white' : 'rgba(255,255,255,0.35)' }}>{DIAS_LABEL[dia]}</span>
                          </label>
                          {config.activo ? (
                            <>
                              <input type="time" value={config.abre} onChange={e => cambiarDiaHorario(dia, 'abre', e.target.value)}
                                style={{ flex: 1, background: 'rgba(255,255,255,0.06)', border: '0.5px solid rgba(255,255,255,0.15)', borderRadius: '8px', padding: '6px 8px', color: 'white', fontSize: '12px', fontFamily: 'sans-serif' }} />
                              <span style={{ color: 'rgba(255,255,255,0.3)', fontSize: '12px' }}>a</span>
                              <input type="time" value={config.cierra} onChange={e => cambiarDiaHorario(dia, 'cierra', e.target.value)}
                                style={{ flex: 1, background: 'rgba(255,255,255,0.06)', border: '0.5px solid rgba(255,255,255,0.15)', borderRadius: '8px', padding: '6px 8px', color: 'white', fontSize: '12px', fontFamily: 'sans-serif' }} />
                            </>
                          ) : (
                            <span style={{ fontSize: '12px', color: 'rgba(255,255,255,0.3)', flex: 1 }}>Cerrado</span>
                          )}
                        </div>
                      )
                    })}
                  </div>
                  <button type="button" onClick={copiarLunesATodos} style={{ marginTop: '12px', background: 'transparent', border: 'none', color: '#1D9E75', fontSize: '12px', fontWeight: '600', cursor: 'pointer', fontFamily: 'sans-serif', padding: 0 }}>
                    📋 Copiar el horario del lunes a todos los días
                  </button>
                </>
              )}
            </div>

            <button type="button" onClick={guardarEdicion} disabled={guardandoEdit}
              style={{ width: '100%', padding: '16px', background: guardandoEdit ? 'rgba(29,158,117,0.5)' : '#1D9E75', color: 'white', border: 'none', borderRadius: '14px', fontSize: '15px', fontWeight: '700', cursor: 'pointer', fontFamily: 'sans-serif' }}>
              {guardandoEdit ? 'Guardando...' : '💾 Guardar cambios'}
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
