"use client";
import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Banknote, CircleDollarSign } from "lucide-react";
import { Button, Card, Field, Input, Select, Spinner } from "@/components/ui";
import { getJson, postJson } from "@/lib/http-client";
import { formatMinor, type Currency } from "@/lib/money";
/** "12,50" / "10000" typed by a human → minor units (USD ×100, CDF ×1). */
function toMinorInput(v:string,c:Currency){const n=Number(String(v).replace(/\s/g,"").replace(",","."));if(!Number.isFinite(n)||n<0)return 0;return Math.round(n*(c==="USD"?100:1));}
interface Branch { id:string; name:string }
interface Register { id:string; name:string; code:string; branchId:string }
interface Session { id:string; registerId:string; branchId:string; currency:"USD"|"CDF"; openedAt:string; openingFloatMinor:number|string; cashierMemberId:string }
interface CashState { registers:Register[]; sessions:Session[] }
export function CashPanel(){
 const qc=useQueryClient(); const branches=useQuery({queryKey:["branches"],queryFn:()=>getJson<Branch[]>("/api/branches")});
 const [pickedBranch,setBranchId]=useState(""); /* 0023 — single branch: pre-selected */ const branchId=pickedBranch||(branches.data?.length===1?branches.data[0]!.id:""); const [currency,setCurrency]=useState<"USD"|"CDF">("CDF"); const [float,setFloat]=useState("0"); const [counted,setCounted]=useState<Record<string,string>>({}); const [busy,setBusy]=useState(""); const [error,setError]=useState(""); const [notice,setNotice]=useState("");
 const state=useQuery({queryKey:["cash",branchId],queryFn:()=>getJson<CashState>(`/api/cash?branchId=${branchId}`),enabled:Boolean(branchId)});
 async function open(){setBusy("open");setError("");setNotice("");try{if(!branchId)throw new Error("Choisissez une succursale.");await postJson("/api/cash/open",{branchId,currency,openingFloatMinor:toMinorInput(float,currency)});setNotice("Session de caisse ouverte.");await qc.invalidateQueries({queryKey:["cash"]});}catch(e){setError(e instanceof Error?e.message:"Impossible d’ouvrir la caisse.");}finally{setBusy("")}}
 async function close(id:string){setBusy(id);setError("");setNotice("");try{const result=await postJson<{expectedMinor:number;varianceMinor:number}>(`/api/cash/sessions/${id}/close`,{countedMinor:toMinorInput(counted[id]??"0",sessionCurrency(id))});setNotice(result.varianceMinor===0?"Caisse fermée. Aucun écart.":`Caisse fermée. Écart : ${result.varianceMinor>0?"+":""}${formatMinor(result.varianceMinor,sessionCurrency(id))} ${sessionCurrency(id)}.`);await qc.invalidateQueries({queryKey:["cash"]});}catch(e){setError(e instanceof Error?e.message:"Impossible de fermer la caisse.");}finally{setBusy("")}}
 const fmt=(n:number|string,c:string)=>`${formatMinor(Number(n),c as Currency)} ${c}`;
 function sessionCurrency(id:string):Currency{const c=state.data?.sessions.find(x=>x.id===id)?.currency;return c==="USD"?"USD":"CDF";}
 return <Card title="Ouverture et clôture de caisse" subtitle="Une session par tiroir et devise. Le montant attendu est calculé à partir des ventes espèces liées à la session." icon={Banknote}>
  <div className="space-y-4">
   <div className="grid gap-3 sm:grid-cols-3"><Field label="Succursale"><Select value={branchId} onChange={e=>setBranchId(e.target.value)}><option value="">Choisir…</option>{branches.data?.map(b=><option value={b.id} key={b.id}>{b.name}</option>)}</Select></Field><Field label="Devise"><Select value={currency} onChange={e=>setCurrency(e.target.value as "USD"|"CDF")}><option value="CDF">CDF</option><option value="USD">USD</option></Select></Field><Field label={`Fond de caisse (${currency})`}><Input type="number" min="0" step={currency==="USD"?"0.01":"1"} inputMode="decimal" value={float} onChange={e=>setFloat(e.target.value)}/></Field></div>
   <Button loading={busy==="open"} disabled={!branchId||!!busy} onClick={open}><CircleDollarSign className="size-4"/> Ouvrir la caisse</Button>
   {!branchId?<p className="text-sm text-muted-foreground">Choisissez une succursale pour afficher les sessions ouvertes.</p>:state.isLoading?<div className="flex justify-center p-3"><Spinner/></div>:state.isError?<p className="text-sm text-danger">{String(state.error)}</p>:<div className="space-y-2">{(state.data?.sessions??[]).length===0?<p className="text-sm text-muted-foreground">Aucune session ouverte dans cette succursale.</p>:state.data?.sessions.map(s=><div key={s.id} className="grid gap-2 rounded-control border border-border p-3 sm:grid-cols-[1fr_auto_auto] sm:items-end"><div><p className="text-sm font-bold">{state.data?.registers.find(r=>r.id===s.registerId)?.name??"Caisse"} · {s.currency}</p><p className="text-xs text-muted-foreground">Ouverte le {new Date(s.openedAt).toLocaleString("fr-FR")} · fond {fmt(s.openingFloatMinor,s.currency)}</p></div><Field label={`Montant compté (${s.currency})`}><Input type="number" min="0" step={s.currency==="USD"?"0.01":"1"} inputMode="decimal" value={counted[s.id]??""} onChange={e=>setCounted(v=>({...v,[s.id]:e.target.value}))}/></Field><Button variant="outline" disabled={!!busy||counted[s.id]===undefined} loading={busy===s.id} onClick={()=>close(s.id)}>Clôturer</Button></div>)}</div>}
   {error&&<p className="text-sm text-danger">{error}</p>}{notice&&<p className="text-sm font-semibold text-success">{notice}</p>}
  </div>
 </Card>;
}
