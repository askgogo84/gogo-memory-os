export const knowledgeHeaders={'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'}
export const knowledgeJson=(data:unknown,status=200)=>Response.json(data,{status,headers:knowledgeHeaders})
export async function readKnowledgeJson(request:Request,maxBytes=4096):Promise<Record<string,unknown>|null>{
  if(request.headers.get('content-type')?.split(';')[0].trim().toLowerCase()!=='application/json')return null
  const reader=request.body?.getReader();if(!reader)return null
  const decoder=new TextDecoder('utf-8',{fatal:true});let raw='',bytes=0
  try{
    for(;;){const {done,value}=await reader.read();if(done)break;bytes+=value.byteLength;if(bytes>maxBytes){await reader.cancel();return null}raw+=decoder.decode(value,{stream:true})}
    const parsed=JSON.parse(raw+decoder.decode())
    return parsed&&typeof parsed==='object'&&!Array.isArray(parsed)?parsed:null
  }catch{return null}finally{reader.releaseLock()}
}
