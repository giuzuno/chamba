// Zona permitida: Istmo de Tehuantepec, Oaxaca
const CENTRO_ISTMO = { lat: 16.42, lng: -95.10 }
const RADIO_KM = 85
 
const CIUDADES_ISTMO = [
  'Salina Cruz', 'Santo Domingo Tehuantepec', 'Juchitán de Zaragoza',
  'Ciudad Ixtepec', 'Matías Romero', 'Unión Hidalgo', 'El Espinal',
  'San Blas Atempa', 'Asunción Ixtaltepec', 'Santa María Xadani',
  'Chahuites', 'Niltepec', 'Zanatepec', 'San Pedro Tapanatepec',
]
 
function distanciaKm(lat1, lng1, lat2, lng2) {
  const R = 6371
  const dLat = (lat2 - lat1) * Math.PI / 180
  const dLng = (lng2 - lng1) * Math.PI / 180
  const a = Math.sin(dLat/2) * Math.sin(dLat/2) +
    Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
    Math.sin(dLng/2) * Math.sin(dLng/2)
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a))
}
 
export function esZonaIstmo(lat, lng) {
  return distanciaKm(lat, lng, CENTRO_ISTMO.lat, CENTRO_ISTMO.lng) <= RADIO_KM
}
 
// Envío por zonas de distancia (chamba-food). Las primeras zonas son
// precios fijos redondos para entregas normales dentro de una ciudad;
// más allá de 10km sigue subiendo por kilómetro en vez de topar en $60,
// para que funcione solo cuando lleguemos a otras ciudades/el estado —
// no depende de zona geográfica, solo de la distancia real. El mismo
// criterio vive duplicado en supabase/functions/crear-pago-pedido/index.ts
// porque Deno no puede importar este archivo. Si cambias los números,
// cámbialos en los dos lugares.
export function calcularCostoEnvioPorZona(km) {
  if (km <= 3) return 25
  if (km <= 6) return 40
  if (km <= 10) return 60
  return Math.round(60 + (km - 10) * 6)
}
 
export { CIUDADES_ISTMO, distanciaKm }
 