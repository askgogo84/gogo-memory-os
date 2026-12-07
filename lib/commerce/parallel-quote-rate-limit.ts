// Review (7 Dec, PR #1672): the consent POST had no brake. It is already preview-only, same-origin, cookie-session and
// owner-allowlisted, so this is a second line: a small sliding window per owner.
// Scope, stated plainly: the window lives in this server instance's memory. Several instances each keep their own
// count, so the real ceiling is (limit x instances). A durable, shared limit needs a table, which is a migration that
// needs owner approval; it is listed as an open item in docs/commerce/parallel-quotes-dec07.md.
export const QUOTE_GRANT_POSTS_PER_WINDOW=10
export const QUOTE_GRANT_WINDOW_MS=60_000
const MAX_OWNERS=2000

export function createQuoteGrantLimiter(limit=QUOTE_GRANT_POSTS_PER_WINDOW,windowMs=QUOTE_GRANT_WINDOW_MS,now:()=>number=Date.now){
  const hits=new Map<string,number[]>()
  return {
    /** True when this call is allowed (and counted); false when the owner is over the limit. */
    allow(owner:string):boolean{
      const at=now()
      const recent=(hits.get(owner)||[]).filter(t=>at-t<windowMs)
      if(recent.length>=limit){hits.set(owner,recent);return false}
      recent.push(at)
      // Re-insert so the map stays ordered by last use; drop the least recently used owner when full.
      hits.delete(owner);hits.set(owner,recent)
      if(hits.size>MAX_OWNERS){const oldest=hits.keys().next().value;if(oldest!==undefined)hits.delete(oldest)}
      return true
    },
    size:()=>hits.size,
  }
}
export const quoteGrantLimiter=createQuoteGrantLimiter()
