import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders })
  }

  try {
    const authHeader = req.headers.get('Authorization')
    if (!authHeader) {
      return new Response(JSON.stringify({ error: 'No autorizado' }), {
        status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }

    // Cliente con el token del usuario, solo para verificar quién es
    const supabaseUser = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_ANON_KEY') ?? '',
      { global: { headers: { Authorization: authHeader } } }
    )

    const { data: { user }, error: userError } = await supabaseUser.auth.getUser()
    if (userError || !user) {
      return new Response(JSON.stringify({ error: 'Usuario no válido' }), {
        status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }

    const userId = user.id

    // Cliente con permisos de administrador (service role) para poder borrar de verdad
    const supabaseAdmin = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''
    )

    // 1. Anonimizar el perfil (en vez de borrar la fila, por si hay trabajos/calificaciones
    //    ligados por llave foránea que necesitan seguir existiendo para la otra parte)
    await supabaseAdmin
      .from('usuarios')
      .update({
        nombre: 'Usuario eliminado',
        bio: null,
        foto_url: null,
        telefono: null,
        categorias_servicio: [],
      })
      .eq('id', userId)

    // 2. Borrar archivos del usuario en el bucket 'avatares' (verificado en el código real del proyecto)
    //    Cubre los 3 patrones de ruta usados: verificaciones/{userId}/, {userId}/perfil.jpg, y {userId}.ext suelto
    const bucket = supabaseAdmin.storage.from('avatares')

    try {
      // a) Documentos de verificación: verificaciones/{userId}/archivo.ext
      const { data: docs } = await bucket.list(`verificaciones/${userId}`)
      if (docs && docs.length > 0) {
        await bucket.remove(docs.map((a) => `verificaciones/${userId}/${a.name}`))
      }
    } catch (_e) { /* sin archivos, seguimos */ }

    try {
      // b) Foto de perfil en carpeta: {userId}/perfil.jpg
      const { data: fotos } = await bucket.list(userId)
      if (fotos && fotos.length > 0) {
        await bucket.remove(fotos.map((a) => `${userId}/${a.name}`))
      }
    } catch (_e) { /* sin archivos, seguimos */ }

    try {
      // c) Foto suelta en la raíz del bucket: {userId}.ext (patrón usado en App.jsx)
      const { data: raiz } = await bucket.list('')
      if (raiz && raiz.length > 0) {
        const propios = raiz.filter((a) => a.name.startsWith(`${userId}.`))
        if (propios.length > 0) {
          await bucket.remove(propios.map((a) => a.name))
        }
      }
    } catch (_e) { /* sin archivos, seguimos */ }

    // 3. Borrar la cuenta de autenticación (esto es lo que de verdad "elimina" la cuenta)
    const { error: deleteError } = await supabaseAdmin.auth.admin.deleteUser(userId)
    if (deleteError) {
      return new Response(JSON.stringify({ error: deleteError.message }), {
        status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }

    return new Response(JSON.stringify({ success: true }), {
      status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  } catch (error) {
    return new Response(JSON.stringify({ error: error.message }), {
      status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }
})