import { NextResponse } from 'next/server'
import { getSession } from '@/lib/dashboard/session'
import { verifySameOrigin } from '@/lib/dashboard/guard'
import { exactDashboardOwnerId } from '@/lib/dashboard/exact-owner-id'
import { readPaymentLimits, savePaymentLimits, spentSoFar, SUGGESTED_LIMITS } from '@/lib/commerce/payment-limits'

export const dynamic='force-dynamic'
const quiet={'Cache-Control':'no-store'}

// Payment limits for the signed-in person only. Amounts and switches; never card or bank details.
export async function GET(){
  const session=await getSession()
  if(!session)return NextResponse.json({ok:false},{status:401,headers:quiet})
  const owner=exactDashboardOwnerId(session.telegramId)
  if(!owner)return NextResponse.json({ok:false,error:'invalid_session'},{status:403,headers:quiet})
  const [read,spent]=await Promise.all([readPaymentLimits(String(owner)),spentSoFar(String(owner))])
  return NextResponse.json({ok:true,state:read.state,limits:read.limits||SUGGESTED_LIMITS,spent},{headers:quiet})
}

export async function POST(request:Request){
  const blocked=verifySameOrigin(request)
  if(blocked)return blocked
  const session=await getSession()
  if(!session)return NextResponse.json({ok:false},{status:401,headers:quiet})
  const owner=exactDashboardOwnerId(session.telegramId)
  if(!owner)return NextResponse.json({ok:false,error:'invalid_session'},{status:403,headers:quiet})
  let body:any={}
  try{body=await request.json()}catch{return NextResponse.json({ok:false,error:'Could not read that. Nothing changed.'},{status:400,headers:quiet})}
  const saved=await savePaymentLimits(String(owner),body)
  if(saved.ok===false)return NextResponse.json({ok:false,error:saved.error,setup:saved.setup===true},{status:saved.setup?503:400,headers:quiet})
  return NextResponse.json({ok:true,limits:saved.limits},{headers:quiet})
}
