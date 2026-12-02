import { NextResponse } from 'next/server'
import { createClient as createServiceClient } from '@supabase/supabase-js'

const BASELINE_DATE = '2026-09-15'
const BASELINE_TIMESTAMP = new Date(`${BASELINE_DATE}T00:00:00-04:00`).getTime()

const INITIAL_STOCK_BY_NAME: Record<string, number> = {
  trayenta: 87,
  metoprolol: 225,
  amlodipino: 131,
  dapagliflozina: 95,
  aspirina: 131,
  hidroclorotiazida: 139,
}

function serviceClient() {
  return createServiceClient(
    process.env.SUPABASE_URL ?? process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    { auth: { autoRefreshToken: false, persistSession: false } }
  )
}

async function requireSuperAdmin(request: Request) {
  const token = request.headers.get('authorization')?.replace(/^Bearer\s+/i, '')
  if (!token) return null
  const anonClient = createServiceClient(
    process.env.SUPABASE_URL ?? process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_ANON_KEY ?? process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    { auth: { autoRefreshToken: false, persistSession: false }, global: { headers: { Authorization: `Bearer ${token}` } } }
  )
  const { data: { user } } = await anonClient.auth.getUser(token)
  if (!user) return null
  const { data: profile } = await serviceClient().from('profiles').select('role').eq('id', user.id).maybeSingle()
  if (profile?.role !== 'super_admin') return null
  return user
}

function getCurrentEstimatedStock(medicine: { stock: number; daily_doses: number; updated_at?: string | null }) {
  if (!medicine.updated_at) return Math.max(0, Number(medicine.stock))
  const msPassed = Date.now() - new Date(medicine.updated_at).getTime()
  const daysPassed = Math.floor(Math.max(0, msPassed) / 86400000)
  return Math.max(0, Number(medicine.stock) - daysPassed * Number(medicine.daily_doses))
}

export async function GET(request: Request) {
  const user = await requireSuperAdmin(request)
  if (!user) return NextResponse.json({ error: 'Solo super_admin puede acceder a la auditoría' }, { status: 403 })

  const admin = serviceClient()
  const [{ data: medicines, error: medError }, { data: compras, error: compError }] = await Promise.all([
    admin.from('medicines').select('id, patient_id, name, dose, stock, daily_doses, unit, updated_at').order('name'),
    admin.from('compras').select('id, medicine_id, medicine_name, quantity, purchased_at'),
  ])

  if (medError || compError) {
    return NextResponse.json({ error: medError?.message ?? compError?.message ?? 'Error al cargar auditoría' }, { status: 500 })
  }

  const daysSinceStart = Math.floor(Math.max(0, Date.now() - BASELINE_TIMESTAMP) / 86400000)

  const purchasesByMed = new Map<string, { total: number; count: number; lastDate: string | null }>()
  for (const c of compras ?? []) {
    if (!c.medicine_id) continue
    const prev = purchasesByMed.get(c.medicine_id) ?? { total: 0, count: 0, lastDate: null }
    const lastDate = !prev.lastDate || c.purchased_at > prev.lastDate ? c.purchased_at : prev.lastDate
    purchasesByMed.set(c.medicine_id, {
      total: prev.total + Number(c.quantity),
      count: prev.count + 1,
      lastDate,
    })
  }

  const rows = (medicines ?? []).map((m) => {
    const initialStock = INITIAL_STOCK_BY_NAME[m.name.trim().toLowerCase()] ?? null
    const purchaseSummary = purchasesByMed.get(m.id) ?? { total: 0, count: 0, lastDate: null }
    const dailyDoses = Number(m.daily_doses)
    const theoreticalConsumed = daysSinceStart * dailyDoses
    const theoreticalStockToday = initialStock !== null
      ? Math.max(0, initialStock + purchaseSummary.total - theoreticalConsumed)
      : null
    const estimatedToday = getCurrentEstimatedStock(m)
    const difference = theoreticalStockToday !== null ? estimatedToday - theoreticalStockToday : null

    return {
      id: m.id,
      patient_id: m.patient_id,
      name: m.name,
      dose: m.dose,
      unit: m.unit,
      stock_saved: Number(m.stock),
      updated_at: m.updated_at,
      daily_doses: dailyDoses,
      estimated_today: estimatedToday,
      initial_stock: initialStock,
      total_purchased: purchaseSummary.total,
      purchase_count: purchaseSummary.count,
      last_purchase_at: purchaseSummary.lastDate,
      theoretical_consumed: theoreticalConsumed,
      theoretical_stock_today: theoreticalStockToday,
      difference,
    }
  })

  return NextResponse.json({
    baselineDate: BASELINE_DATE,
    daysSinceStart,
    rows,
  })
}
