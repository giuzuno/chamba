import { serve } from 'https://deno.land/std@0.168.0/http/server.ts'
 
const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}
 
serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })
 
  try {
    const { negocioId } = await req.json()
    if (!negocioId) return new Response(JSON.stringify({ error: 'negocioId requerido' }), { status: 400, headers: corsHeaders })
 
    const clientId = Deno.env.get('MP_CLIENT_ID')!
    const redirectUri = 'https://chamba-delta.vercel.app/mp-callback'
 
    // Prefijamos el state con "negocio:" para que mp-oauth-callback sepa
    // que este OAuth es de un negocio y no de un trabajador, sin tocar
    // el flujo existente de trabajador (que sigue mandando el id "pelón").
    const state = encodeURIComponent(`negocio:${negocioId}`)
    const url = `https://auth.mercadopago.com/authorization?client_id=${clientId}&response_type=code&platform_id=mp&state=${state}&redirect_uri=${encodeURIComponent(redirectUri)}`
 
    return new Response(JSON.stringify({ url }), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    })
 
  } catch (e) {
    const msg = e instanceof Error ? e.message : 'Error interno'
    return new Response(JSON.stringify({ error: msg }), { status: 500, headers: corsHeaders })
  }
})
 