import { serve } from 'https://deno.land/std@0.168.0/http/server.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

// Se dispara cada 15 min desde un Cron Job de Supabase. Revisa todos los
// negocios que tienen horario_automatico=true y, según la hora de México
// ahorita, prende o apaga abierto_ahora — así el negocio abre y cierra
// solo aunque nadie entre a la app a hacerlo a mano.

const DIAS_SEMANA = ['domingo', 'lunes', 'martes', 'miercoles', 'jueves', 'viernes', 'sabado']

function horaYDiaActualMexico() {
  const ahora = new Date()
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Mexico_City', weekday: 'long', hour: '2-digit', minute: '2-digit', hour12: false,
  })
  const partes = fmt.formatToParts(ahora)
  const diaIngles = (partes.find(p => p.type === 'weekday')?.value || '').toLowerCase()
  const mapaDias: Record<string, string> = {
    sunday: 'domingo', monday: 'lunes', tuesday: 'martes', wednesday: 'miercoles',
    thursday: 'jueves', friday: 'viernes', saturday: 'sabado',
  }
  const hora = parseInt(partes.find(p => p.type === 'hour')?.value || '0')
  const minuto = parseInt(partes.find(p => p.type === 'minute')?.value || '0')
  return { dia: mapaDias[diaIngles] || DIAS_SEMANA[ahora.getDay()], horaMinutos: hora * 60 + minuto }
}

function estaAbiertoPorHorario(horario: Record<string, { activo: boolean; abre: string; cierra: string }> | null, dia: string, horaMinutos: number) {
  const config = horario?.[dia]
  if (!config || !config.activo) return false
  const [hA, mA] = (config.abre || '00:00').split(':').map(Number)
  const [hC, mC] = (config.cierra || '00:00').split(':').map(Number)
  const abre = hA * 60 + mA
  const cierra = hC * 60 + mC
  if (cierra <= abre) return false // horario que cruza medianoche no soportado todavía
  return horaMinutos >= abre && horaMinutos < cierra
}

serve(async (_req) => {
  try {
    const supabase = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
    )

    const { dia, horaMinutos } = horaYDiaActualMexico()

    const { data: negocios, error } = await supabase
      .from('negocios').select('id, horario, abierto_ahora').eq('horario_automatico', true)

    if (error) {
      return new Response(JSON.stringify({ error: error.message }), { status: 500 })
    }

    let actualizados = 0
    for (const n of negocios || []) {
      const debeEstarAbierto = estaAbiertoPorHorario(n.horario, dia, horaMinutos)
      if (debeEstarAbierto !== n.abierto_ahora) {
        await supabase.from('negocios').update({ abierto_ahora: debeEstarAbierto }).eq('id', n.id)
        actualizados++
      }
    }

    return new Response(JSON.stringify({
      ok: true, dia, horaMinutos, revisados: (negocios || []).length, actualizados,
    }), { headers: { 'Content-Type': 'application/json' } })

  } catch (e) {
    const msg = e instanceof Error ? e.message : 'Error interno'
    return new Response(JSON.stringify({ error: msg }), { status: 500 })
  }
})
